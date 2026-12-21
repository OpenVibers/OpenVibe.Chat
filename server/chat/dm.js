/**
 * OpenVibe.Chat — Direct Message System (moved from OpenVibe.Live server/chat/dm.js, W6)
 *
 * Facebook Messenger-style DMs: 1-on-1 and group conversations,
 * persisted to SQLite, real-time delivery via WebSocket, with
 * read receipts and unread counts.
 *
 * Tables:
 *   dm_conversations  — conversation metadata
 *   dm_participants   — who's in each conversation
 *   dm_messages       — individual messages
 *
 * People are still Live user ids; names and pictures come from the ctx_users projection
 * (server/live-context.js). New participants, messages and blocks also record the Network
 * subject, and every message adds a chat.dm.created event (visibility subject) to the outbox in
 * the same transaction. Platform blocks (./network-blocks.js) count like dm_blocks everywhere
 * isBlockedEither is asked: new conversations, group invites, 1:1 messages, calls.
 */
const db = require('../db/database');
const outbox = require('../events/service-outbox');
const networkBlocks = require('./network-blocks');
const linkCards = require('./link-cards');
const linkPreviews = require('./link-previews');
const previewSettings = require('./dm-preview-settings');
const messageAttachments = require('../rooms/attachments');
const mediaAttachments = require('../media/attachments');
const dmFiles = messageAttachments.tableHelpers('dm_message_attachments');

// ── Schema & Migrations ──────────────────────────────────────

function ensureTables() {
    // The DM tables are created with the rest of Chat's schema (migrations/0001_initial.sql).
    db.getDb();
}

// ── Conversation helpers ─────────────────────────────────────

/**
 * Find an existing 1-on-1 conversation between two users.
 * Returns conversation row or null.
 */
async function findDirectConversation(userIdA, userIdB) {
    return await db.get(`
        SELECT c.* FROM dm_conversations c
        JOIN dm_participants p1 ON p1.conversation_id = c.id AND p1.user_id = ?
        JOIN dm_participants p2 ON p2.conversation_id = c.id AND p2.user_id = ?
        WHERE c.is_group = 0
    `, [userIdA, userIdB]) || null;
}

/**
 * Create a new conversation. Returns the new conversation id.
 * participantIds should include the creator.
 */
async function createConversation(createdBy, participantIds, name = null) {
    const isGroup = participantIds.length > 2 ? 1 : 0;
    const result = await db.run(
        `INSERT INTO dm_conversations (name, is_group, created_by) VALUES (?, ?, ?)`,
        [isGroup ? (name || null) : null, isGroup, createdBy]
    );
    const convId = result.lastInsertRowid;
    const insert = db.getDb().prepare(
        `INSERT INTO dm_participants (conversation_id, user_id, subject_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`
    );
    for (const uid of participantIds) {
        await insert.run(convId, uid, await db.subjectFor(uid));
    }
    return convId;
}

/**
 * Get or create a 1-on-1 conversation between two users.
 */
async function getOrCreateDirect(userIdA, userIdB) {
    const existing = await findDirectConversation(userIdA, userIdB);
    if (existing) return existing.id;
    return await createConversation(userIdA, [userIdA, userIdB]);
}

/**
 * Add a participant to an existing group conversation.
 */
async function addParticipant(conversationId, userId) {
    await db.run(
        `INSERT INTO dm_participants (conversation_id, user_id, subject_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`,
        [conversationId, userId, await db.subjectFor(userId)]
    );
    // Mark as group if > 2 participants
    const count = (await db.get(
        `SELECT COUNT(*) as c FROM dm_participants WHERE conversation_id = ?`,
        [conversationId]
    ))?.c || 0;
    if (count > 2) {
        await db.run(`UPDATE dm_conversations SET is_group = 1 WHERE id = ?`, [conversationId]);
    }
}

/**
 * Remove a participant from a group conversation.
 */
async function removeParticipant(conversationId, userId) {
    await db.run(
        `DELETE FROM dm_participants WHERE conversation_id = ? AND user_id = ?`,
        [conversationId, userId]
    );
}

/**
 * Check if a user is a participant in a conversation.
 */
async function isParticipant(conversationId, userId) {
    return !!await db.get(
        `SELECT 1 FROM dm_participants WHERE conversation_id = ? AND user_id = ?`,
        [conversationId, userId]
    );
}

/**
 * Rename a group conversation.
 */
async function renameConversation(conversationId, name) {
    await db.run(`UPDATE dm_conversations SET name = ?, updated_at = ov_now() WHERE id = ?`, [name, conversationId]);
}

/**
 * Get all conversations for a user with last message preview and unread count.
 */
async function getConversations(userId) {
    return await db.all(`
        SELECT
            c.id,
            c.name,
            c.is_group,
            c.updated_at,
            (SELECT dm.message FROM dm_messages dm WHERE dm.conversation_id = c.id ORDER BY dm.created_at DESC LIMIT 1) AS last_message,
            (SELECT dm.sender_id FROM dm_messages dm WHERE dm.conversation_id = c.id ORDER BY dm.created_at DESC LIMIT 1) AS last_sender_id,
            (SELECT dm.created_at FROM dm_messages dm WHERE dm.conversation_id = c.id ORDER BY dm.created_at DESC LIMIT 1) AS last_message_at,
            (SELECT COUNT(*) FROM dm_messages dm WHERE dm.conversation_id = c.id AND dm.sender_id != ? AND dm.id > ${effectiveCursorSql('p', 'c.id')}) AS unread_count
        FROM dm_conversations c
        JOIN dm_participants p ON p.conversation_id = c.id AND p.user_id = ?
        ORDER BY
            COALESCE((SELECT dm.created_at FROM dm_messages dm WHERE dm.conversation_id = c.id ORDER BY dm.created_at DESC LIMIT 1), c.created_at) DESC
    `, [userId, userId]);
}

/**
 * Get participants of a conversation (with user profile info).
 */
async function getParticipants(conversationId) {
    return await db.all(`
        SELECT u.id, COALESCE(p.subject_id, u.subject_id) AS subject_id, u.username, u.display_name, u.avatar_url, u.profile_color
        FROM dm_participants p
        JOIN ctx_users u ON u.id = p.user_id
        WHERE p.conversation_id = ?
    `, [conversationId]);
}

/**
 * Get a single conversation by id (with participant info for the requesting user).
 */
async function getConversation(conversationId) {
    return await db.get(`SELECT * FROM dm_conversations WHERE id = ?`, [conversationId]) || null;
}

// ── Message helpers ──────────────────────────────────────────

/**
 * Send a message in a conversation. Returns the message row.
 */
/** The files a direct message names, checked with Media as the sender (11-15): each one there, the sender's, a kind
 *  Media keeps (anything but a program). Another person's file is a 404, exactly like one that is not there. */
async function checkedFiles(attachments, subject) {
    const list = Array.isArray(attachments) ? attachments : [];
    if (!list.length) return [];
    const fail = (status, code, message) => { throw Object.assign(new Error(message), { status, code }); };
    if (list.length > messageAttachments.MAX_ATTACHMENTS) fail(400, 'dm.attachments_too_many', `At most ${messageAttachments.MAX_ATTACHMENTS} files can go with a message`);
    if (!subject) fail(400, 'dm.attachment_invalid', 'A file can only be attached by the person who uploaded it');
    const out = [];
    for (const raw of list) {
        let ref;
        try { ref = messageAttachments.composerReference(raw); } catch (err) { fail(400, 'dm.attachment_invalid', err.message); }
        let att;
        try { att = await mediaAttachments.attachment(ref.media_attachment_id, subject); }
        catch (err) { if (err && err.status === 404) fail(404, 'dm.attachment_not_found', 'One of the attached files is not there'); fail(502, 'dm.attachment_unavailable', 'One of the attached files could not be checked'); }
        const kind = messageAttachments.anyKind(att && att.kind);
        if (!kind) fail(415, 'dm.attachment_type', 'That kind of file cannot be sent');
        out.push({ ...att, id: ref.media_attachment_id, kind, owner_subject: subject });
    }
    return out;
}
/** Each message's files, as a reader draws them (attachments: [] when it has none). */
async function withFiles(rows) {
    const list = (Array.isArray(rows) ? rows : [rows]).filter(Boolean);
    if (!list.length) return rows;
    const map = await dmFiles.rowsFor(list.map((r) => r.id));
    for (const r of list) r.attachments = (map.get(Number(r.id)) || []).map(messageAttachments.publicReference).filter(Boolean);
    return rows;
}

async function sendMessage(conversationId, senderId, text, { reply_to_id = null, attachments = [] } = {}) {
    // A message may be a file with no words (a picture alone is a message, as on any social app).
    const hasFiles = Array.isArray(attachments) && attachments.length > 0;
    if ((!text || !text.trim()) && !hasFiles) return null;
    const trimmed = String(text || '').trim().slice(0, 2000); // max 2000 chars
    const senderSubject = await db.subjectFor(senderId);
    const files = await checkedFiles(attachments, senderSubject);
    // What this answers: it must be a message of this same conversation.
    const replyToId = Number(reply_to_id) || null;
    const replyTo = replyToId
        ? await db.get('SELECT id, sender_id, message FROM dm_messages WHERE id = ? AND conversation_id = ?', [replyToId, conversationId])
        : null;
    if (replyToId && !replyTo) return null;
    // A known OpenVibe link's card is resolved when the message is sent, with a second's budget (link-cards.js).
    const refs = require('./references');
    const [{ card, pending }, recipients] = await Promise.all([
        linkCards.forSend(trimmed), refs.bind(trimmed, senderId, { conversationId }),
    ]);
    const row = await db.tx(async () => {
        const result = await db.run(
            `INSERT INTO dm_messages (conversation_id, sender_id, message, sender_subject_id, card, reply_to_id, mentions) VALUES (?, ?, ?, ?, ?, ?, ?::jsonb)`,
            [conversationId, senderId, trimmed, senderSubject, linkCards.toJson(card), replyToId, recipients.length ? JSON.stringify(refs.publicRefs(recipients)) : null]
        );
        // What Media answered about the files, kept beside the message (the bytes live in Media).
        if (files.length) await dmFiles.createRows(Number(result.lastInsertRowid), files);
        // Touch conversation updated_at
        await db.run(`UPDATE dm_conversations SET updated_at = ov_now() WHERE id = ?`, [conversationId]);
        // Bounded automatic read for the sender (review #984 round 3): fold any old-version read into
        // the id cursor first, then advance to this new message only when nothing unseen sits between
        // the cursor and it — an overlapping arrival in between stays unread instead of being cleared
        // unrendered by our own send.
        await db.run(
            `UPDATE dm_participants p SET last_read_message_id = ${effectiveCursorSql('p', '?')}, read_cursor_at = ov_now_iso() WHERE p.conversation_id = ? AND p.user_id = ?`,
            [conversationId, conversationId, senderId]
        );
        await db.run(
            `UPDATE dm_participants p SET last_read_message_id = ?, read_cursor_at = ov_now_iso(), last_read_at = GREATEST(p.last_read_at, COALESCE((SELECT created_at || '.000001' FROM dm_messages WHERE id = ?), p.last_read_at)) WHERE p.conversation_id = ? AND p.user_id = ? AND p.last_read_message_id >= ?`,
            [Number(result.lastInsertRowid), Number(result.lastInsertRowid), conversationId, senderId, Number(result.lastInsertRowid) - 1]
        );
        // The event names who is in the conversation, never what was said.
        const participants = await db.all('SELECT user_id, subject_id FROM dm_participants WHERE conversation_id = ?', [conversationId]);
        await outbox.emit({
            event_type: 'chat.dm.created',
            visibility: 'subject',
            actorSubject: senderSubject,
            subject: { type: 'dm_message', id: String(result.lastInsertRowid) },
            payload: {
                message_id: Number(result.lastInsertRowid),
                conversation_id: Number(conversationId),
                sender_user_id: senderId,
                sender_subject: senderSubject,
                participants: (await Promise.all(participants.map(async (p) => ({ user_id: p.user_id, subject: p.subject_id || await db.subjectFor(p.user_id) })))),
            },
        });
        return await db.get(`SELECT * FROM dm_messages WHERE id = ?`, [result.lastInsertRowid]);
    });
    // The files live as long as the message: Media keeps them with it. One that cannot be kept takes the message with
    // it, so a conversation never shows a file that is already gone.
    if (row) {
        for (const att of files) {
            let kept = false;
            try { kept = await mediaAttachments.keepAttachment(att.id, senderSubject, `dm:${row.id}`); }
            catch (err) { console.warn(`[Chat] could not keep the DM attachment ${att.id}: ${err.message}`); }
            if (kept) continue;
            await db.run('DELETE FROM dm_messages WHERE id = ?', [row.id]);
            throw Object.assign(new Error('One of the attached files could not be kept with the message'), { status: 502, code: 'dm.attachment_keep_failed' });
        }
        await withFiles(row);
    }
    if (row) {
        row.card = card;
        row.embeds = [];                 // the job fills them; the send answer starts empty, as a room's does
        if (pending && trimmed) linkCards.fillLater('dm_messages', row.id, pending, trimmed);
        // Address previews run after the line is out (server/chat/link-previews.js), and only when every person in
        // the conversation left link previews on (part 4 privacy: one side off fetches nothing).
        if (await previewSettings.allowedIn(conversationId)) {
            linkPreviews.schedule({ scope: 'dm', messageId: row.id, text: trimmed });
        }
        // Activity: @mentions in the conversation, and the person whose message this answers (server/chat/activity.js).
        const activity = require('./activity');
        const sender = senderId ? await require('../live-context').getUserById(senderId) : null;
        if (sender) {
            await activity.mentionsInDm({ conversationId, message: row, actor: sender, recipients });
            if (replyTo) await activity.replyInDm({ conversationId, message: row, parent: replyTo, actor: sender });
        }
    }
    return row;
}

/**
 * Vibe's answer in a conversation (dm-vibe.js, 2026-11-29): a row named by ai_name, sent on behalf of the participant who
 * asked (sender_id: the row needs one). No outbox event and no push: the asker is there, and the others see it with the
 * conversation.
 */
async function sendAiMessage(conversationId, askerId, text, { name = 'Vibe' } = {}) {
    const words = String(text || '').trim().slice(0, 4000);
    if (!words) return null;
    const subject = await db.subjectFor(askerId);
    return await db.tx(async () => {
        const result = await db.run(`INSERT INTO dm_messages (conversation_id, sender_id, message, sender_subject_id, ai_name) VALUES (?, ?, ?, ?, ?)`,
            [conversationId, askerId, words, subject, String(name || 'Vibe').slice(0, 40)]);
        await db.run(`UPDATE dm_conversations SET updated_at = ov_now() WHERE id = ?`, [conversationId]);
        return await db.get(`SELECT * FROM dm_messages WHERE id = ?`, [result.lastInsertRowid]);
    });
}

async function editMessage(conversationId, messageId, senderId, text, { now = Date.now() } = {}) {
    if (!await isParticipant(conversationId, senderId)) return null;
    const msg = await db.get('SELECT * FROM dm_messages WHERE id = ? AND conversation_id = ?', [messageId, conversationId]);
    if (!msg) return null;
    if (Number(msg.sender_id) !== Number(senderId)) { const e = new Error('Only the author can edit this'); e.status = 403; throw e; }
    const sentAt = Date.parse(String(msg.created_at).includes('T') ? msg.created_at : `${String(msg.created_at).replace(' ', 'T')}Z`);
    if (!Number.isFinite(sentAt) || now - sentAt > 24 * 60 * 60 * 1000) { const e = new Error('Messages can be edited for 24 hours'); e.status = 403; throw e; }
    const body = String(text || '').trim().slice(0, 2000);
    if (!body) return null;
    const { card, pending } = await linkCards.forSend(body);
    const editedAt = new Date(now).toISOString();
    const updated = await db.tx(async () => {
        const mentions = require('../chat/references').keep(msg.mentions, body);
        const changed = await db.run(`UPDATE dm_messages SET edit_history = edit_history || jsonb_build_array(jsonb_build_object('message', message, 'mentions', mentions, 'edited_at', COALESCE(edited_at, created_at))), message = ?, card = ?, edited_at = ?, mentions = ?::jsonb WHERE id = ?`, [body, linkCards.toJson(card), editedAt, mentions.length ? JSON.stringify(mentions) : null, messageId]);
        if (!changed.changes) { const e = new Error('No such message'); e.status = 404; throw e; }
        await linkPreviews.replaceForEdit('dm', Number(messageId));
        const participants = await db.all('SELECT user_id, subject_id FROM dm_participants WHERE conversation_id = ?', [conversationId]);
        const senderSubject = await db.subjectFor(senderId);
        for (const participant of participants) {
            const subject = participant.subject_id || await db.subjectFor(participant.user_id);
            if (!subject) continue;
            await outbox.emit({ event_type: 'chat.dm.edited', visibility: 'subject', subject: { type: 'user', id: subject }, payload: { message_id: Number(messageId), conversation_id: Number(conversationId), text: body, edited_at: editedAt, sender_subject: senderSubject, card: card || null } });
        }
        return db.get('SELECT * FROM dm_messages WHERE id = ?', [messageId]);
    });
    updated.card = card; updated.edited_at = editedAt;
    delete updated.edit_history;
    if (pending) linkCards.fillLater('dm_messages', Number(messageId), pending, body);
    if (await previewSettings.allowedIn(conversationId)) linkPreviews.schedule({ scope: 'dm', messageId: Number(messageId), text: body, onReady: async (embeds) => {
        const participants = await getParticipants(conversationId);
        for (const participant of participants) await require('./chat-server').sendDm(participant.id, { type: 'dm_embeds', conversation_id: Number(conversationId), id: Number(messageId), embeds });
    } });
    return updated;
}

/**
 * Get messages in a conversation (paginated, newest first).
 */
async function getMessages(conversationId, limit = 50, before = null, after = null) {
    let rows;
    if (after) {
        // Fetch messages newer than `after` id (for live polling)
        rows = await db.all(`
            SELECT m.*, COALESCE(m.sender_subject_id, u.subject_id) AS subject, u.username, u.display_name, u.avatar_url, u.profile_color
            FROM dm_messages m
            JOIN ctx_users u ON u.id = m.sender_id
            WHERE m.conversation_id = ? AND m.id > ?
            ORDER BY m.created_at ASC
            LIMIT ?
        `, [conversationId, after, limit]);
    } else if (before) {
        rows = await db.all(`
            SELECT m.*, COALESCE(m.sender_subject_id, u.subject_id) AS subject, u.username, u.display_name, u.avatar_url, u.profile_color
            FROM dm_messages m
            JOIN ctx_users u ON u.id = m.sender_id
            WHERE m.conversation_id = ? AND m.id < ?
            ORDER BY m.created_at DESC
            LIMIT ?
        `, [conversationId, before, limit]);
    } else {
        rows = await db.all(`
            SELECT m.*, COALESCE(m.sender_subject_id, u.subject_id) AS subject, u.username, u.display_name, u.avatar_url, u.profile_color
            FROM dm_messages m
            JOIN ctx_users u ON u.id = m.sender_id
            WHERE m.conversation_id = ?
            ORDER BY m.created_at DESC
            LIMIT ?
        `, [conversationId, limit]);
    }
    const messages = await linkCards.hydrate(rows, 'dm_messages');
    // A preview is shown only while everyone in the conversation has the switch on: turning it off hides what an
    // earlier message already had (server/chat/dm-preview-settings.js).
    await linkPreviews.attach(messages, 'dm', { enabled: await previewSettings.allowedIn(conversationId) });
    for (const message of messages) delete message.edit_history;
    await withFiles(messages);
    return messages;
}

async function getMessagesPage(conversationId, { before = null, limit = 50 } = {}) {
    const lim = Math.min(100, Math.max(1, Number(limit) || 50));
    const params = [conversationId];
    let where = 'm.conversation_id = ?';
    if (before != null) { where += ' AND m.id < ?'; params.push(Number(before) || 0); }
    params.push(lim + 1);
    const rows = await db.all(`SELECT m.*, COALESCE(m.sender_subject_id, u.subject_id) AS subject, u.username, u.display_name, u.avatar_url, u.profile_color
        FROM dm_messages m JOIN ctx_users u ON u.id = m.sender_id
        WHERE ${where} ORDER BY m.id DESC LIMIT ?`, params);
    const more = rows.length > lim;
    rows.length = Math.min(rows.length, lim);
    await linkCards.hydrate(rows, 'dm_messages');
    await linkPreviews.attach(rows, 'dm', { enabled: await previewSettings.allowedIn(conversationId) });
    for (const row of rows) delete row.edit_history;
    await withFiles(rows);
    return { messages: rows, more };
}

/**
 * The effective read cursor for a participant row, as SQL over alias `alias` bound to conversation
 * expression `convExpr` (a `?` placeholder or a correlated column):
 *   - normally the id cursor alone;
 *   - when last_read_at is in the old second-precision format (19 chars, no fraction — only an
 *     old-version writer stores that; new writers store fractional timestamps) and is at-or-after
 *     the id cursor's write stamp (compared at second granularity — an old write in the same second
 *     as the last new-code advance still counts), the timestamp was moved by an old-version writer
 *     during rollout/rollback, so the cursor also credits every message at-or-before it.
 * A same-second reply after the reader's own send is safe: new-code mark-all writes a fractional
 * timestamp, which never takes the legacy branch. Residual ambiguity: an old-version read in the
 * same second as a new-code partial ack's timestamp bump — the bump is fractional, so unread
 * delivery to old readers can lag by that one second until the next advance.
 */
function effectiveCursorSql(alias, convExpr) {
    return `CASE WHEN length(${alias}.last_read_at) = 19 AND ${alias}.last_read_at >= (substr(${alias}.read_cursor_at, 1, 10) || ' ' || substr(${alias}.read_cursor_at, 12, 8)) THEN GREATEST(${alias}.last_read_message_id, COALESCE((SELECT MAX(m2.id) FROM dm_messages m2 WHERE m2.conversation_id = ${convExpr} AND m2.created_at <= ${alias}.last_read_at), 0)) ELSE ${alias}.last_read_message_id END`;
}

/**
 * Advance a participant's cursor to a bounded target (a scalar SQL expression `boundSql` over
 * boundParams): fold any old-version timestamp read into the id cursor first (so a delayed ack
 * landing after an old-version full read never resurrects what that read cleared), advance to the
 * bound, stamp the write, and bump the timestamp cursor to just past the bounded message
 * (fractional suffix) so timestamp-only readers in a rollback agree — without widening the bound
 * to same-second undelivered messages. Returns the bounded target id (0 when nothing matched).
 */
async function advanceBounded(conversationId, userId, boundSql, boundParams) {
    const hit = await db.get(`SELECT ${boundSql} AS v`, boundParams);
    const targetId = Number(hit && hit.v) || 0;
    if (!targetId) return 0;
    await db.run(
        `UPDATE dm_participants p SET
           last_read_message_id = GREATEST(${effectiveCursorSql('p', '?')}, ${boundSql}),
           read_cursor_at = ov_now_iso(),
           last_read_at = GREATEST(p.last_read_at, COALESCE((SELECT m.created_at || '.000001' FROM dm_messages m WHERE m.id = ${boundSql}), p.last_read_at))
         WHERE p.conversation_id = ? AND p.user_id = ?`,
        [conversationId, ...boundParams, ...boundParams, conversationId, userId]
    );
    return targetId;
}

/**
 * Mark a conversation as read for a user, in one of two shapes:
 *   - explicit mark-all (deliveredIds null: opening the conversation, or the sender auto-mark on send):
 *     both cursors advance to the newest message. The timestamp keeps pre-id-cursor readers honest
 *     through a rollback; the id cursor keeps same-second replies counting after the rollout.
 *   - partial acknowledgement (deliveredIds array: seen receipts for handed-over messages): the id
 *     cursor advances only over the contiguous run of covered messages from the current cursor
 *     (covered = in this ack, the reader's own, or an earlier ack's receipt) — never past an
 *     undelivered older message a latest-page ack skipped, and never past a message that arrived
 *     after the ack was composed. The timestamp cursor stays put: a partial ack is not a read of the room.
 * Receipts (seen_at) are scoped to the delivered ids either way: an undelivered older page, a poll and
 * a bare mark-read call never mark unseen messages seen.
 */
async function markRead(conversationId, userId, deliveredIds = null) {
    const ids = Array.isArray(deliveredIds)
        ? [...new Set(deliveredIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))].slice(0, 500)
        : null;
    if (ids) {
        if (ids.length) {
            // Advance only over the contiguous run from the current effective cursor: acking
            // the newest page must not jump an older message this client was never handed
            // (a latest-50 poll acking ids above an unseen older message). A run member is
            // covered when it is in this ack, is the reader's own message, or carries an
            // earlier ack's seen receipt — so acking the gap later completes the run.
            const wanted = new Set(ids);
            const curRow = await db.get(
                `SELECT ${effectiveCursorSql('p', '?')} AS cur FROM dm_participants p WHERE p.conversation_id = ? AND p.user_id = ?`,
                [conversationId, conversationId, userId]);
            const cur = Number(curRow && curRow.cur) || 0;
            const maxAcked = Math.max(...ids);
            // The run may extend past this ack over messages an earlier ack already receipted.
            const seenRow = await db.get(
                'SELECT MAX(id) AS m FROM dm_messages WHERE conversation_id = ? AND id > ? AND seen_at IS NOT NULL',
                [conversationId, cur]);
            const upper = Math.max(maxAcked, Number(seenRow && seenRow.m) || 0);
            if (upper > cur) {
                const rows = await db.all(
                    'SELECT id, sender_id, seen_at FROM dm_messages WHERE conversation_id = ? AND id > ? AND id <= ? ORDER BY id ASC',
                    [conversationId, cur, upper]);
                let bound = cur;
                for (const row of rows) {
                    const rid = Number(row.id);
                    if (!wanted.has(rid) && Number(row.sender_id) !== Number(userId) && row.seen_at == null) break;
                    bound = rid;
                }
                if (bound > cur) await advanceBounded(conversationId, userId, '?', [bound]);
            }
        }
    } else {
        // Fractional timestamp: new-code writes are distinguishable from old-version second-precision
        // writes (see effectiveCursorSql), which is what makes the rollout credit above safe.
        await db.run(
            `UPDATE dm_participants SET last_read_at = ov_now() || '.000000', read_cursor_at = ov_now_iso(), last_read_message_id = COALESCE((SELECT MAX(id) FROM dm_messages WHERE conversation_id = ?), 0) WHERE conversation_id = ? AND user_id = ?`,
            [conversationId, conversationId, userId]
        );
    }
    if (!ids || !ids.length) return [];
    // A message becomes seen when someone other than its sender is actually delivered it; no actor is stored.
    await db.run(
        `UPDATE dm_messages SET seen_at = ov_now()
         WHERE conversation_id = ? AND sender_id != ? AND seen_at IS NULL AND id IN (${ids.map(() => '?').join(',')})`,
        [conversationId, userId, ...ids]
    );
    // The ids this call accepted (the route's server limit is 500): the client marks only these as sent.
    return ids;
}

/**
 * Bounded acknowledgement up to a message id (the web client's last-rendered-id ack): advance the
 * cursor to the newest delivered message at-or-before upToId, never past it. Returns the ids this
 * call accepted (the bound itself, when it matched a message in this conversation).
 */
async function markReadUpTo(conversationId, userId, upToId) {
    const upTo = Number(upToId);
    if (!Number.isSafeInteger(upTo) || upTo <= 0) return [];
    const target = await advanceBounded(conversationId, userId,
        `COALESCE((SELECT MAX(m.id) FROM dm_messages m WHERE m.conversation_id = ? AND m.id <= ?), 0)`,
        [conversationId, upTo]);
    return target ? [target] : [];
}

/** Unread count for one participant in one conversation, under the effective cursor (see above). */
async function unreadInConversation(conversationId, userId) {
    const row = await db.get(
        `SELECT COUNT(*) AS c FROM dm_messages m JOIN dm_participants p ON p.conversation_id = m.conversation_id AND p.user_id = ? WHERE m.conversation_id = ? AND m.sender_id != ? AND m.id > ${effectiveCursorSql('p', 'm.conversation_id')}`,
        [userId, conversationId, userId]
    );
    return Number(row && row.c) || 0;
}

/**
 * One open of a conversation by a participant (views plan step 5, DMs for participants only): one row per
 * conversation, no actor stored, never sent to Media or listed in Report.
 */
async function noteConversationOpen(conversationId) {
    await db.run(
        `INSERT INTO dm_view_counts (conversation_id, opens, updated_at) VALUES (?, 1, ov_now())
         ON CONFLICT (conversation_id) DO UPDATE SET opens = dm_view_counts.opens + 1, updated_at = ov_now()`,
        [conversationId]
    );
}

/**
 * A conversation's numbers for its participants only: opens and messages another participant has seen. No people
 * counts and no actor identifiers are kept or returned.
 */
async function conversationStats(conversationId) {
    const row = await db.get('SELECT opens FROM dm_view_counts WHERE conversation_id = ?', [conversationId]);
    const seen = await db.get('SELECT COUNT(*) AS c FROM dm_messages WHERE conversation_id = ? AND seen_at IS NOT NULL', [conversationId]);
    return { conversation_id: Number(conversationId), opens: Number(row && row.opens) || 0, seen: Number(seen && seen.c) || 0 };
}

/**
 * Get total unread message count across all conversations for a user.
 *
 * The effective cursor (effectiveCursorSql) credits an old-version timestamp-only read during
 * rollout/rollback, while new-code fractional writes keep the id cursor authoritative — a
 * same-second reply after the reader's own send still counts unread. Bounded acks fold any such
 * credit into the id cursor before advancing, so they never resurrect what an old-version read
 * cleared, and never clear past their bound.

 * Only an explicit mark-all clears the unread tail: automatic reads (send auto-advance, poll acks)
 * are bounded to what was actually rendered or sent, never to the newest message in the room.
 */
async function getTotalUnread(userId) {
    const row = await db.get(`
        SELECT CAST(COALESCE(SUM(unread), 0) AS BIGINT) as total FROM (
            SELECT COUNT(*) as unread
            FROM dm_messages m
            JOIN dm_participants p ON p.conversation_id = m.conversation_id AND p.user_id = ?
            WHERE m.sender_id != ? AND m.id > ${effectiveCursorSql('p', 'm.conversation_id')}
        ) AS per_conversation
    `, [userId, userId]);
    return row?.total || 0;
}

/**
 * Search users by username/display_name for the "new message" user picker.
 * Excludes the requesting user.
 */
async function searchUsers(query, excludeUserId, limit = 10) {
    if (!query || query.length < 2) return [];
    networkBlocks.ensureSchema();
    const me = await db.subjectFor(excludeUserId) || '';
    return await db.all(`
        SELECT id, username, display_name, avatar_url, profile_color, subject_id
        FROM ctx_users
        WHERE id != ? AND is_banned = 0
          AND id NOT IN (SELECT blocked_id FROM dm_blocks WHERE blocker_id = ?)
          AND id NOT IN (SELECT blocker_id FROM dm_blocks WHERE blocked_id = ?)
          AND COALESCE(subject_id, '') NOT IN (SELECT blocked_subject FROM network_blocks WHERE blocker_subject = ? AND active = 1)
          AND COALESCE(subject_id, '') NOT IN (SELECT blocker_subject FROM network_blocks WHERE blocked_subject = ? AND active = 1)
          AND (username ILIKE ? OR display_name ILIKE ?)
        LIMIT ?
    `, [excludeUserId, excludeUserId, excludeUserId, me, me, `%${query}%`, `%${query}%`, limit]);
}

// ── Block helpers ────────────────────────────────────────────

/**
 * Check if either user has blocked the other (bidirectional): in Chat's dm_blocks, or on the network
 * (platform blocks, ./network-blocks.js, by Network subject).
 */
async function isBlockedEither(userIdA, userIdB) {
    return !!await db.get(
        `SELECT 1 FROM dm_blocks
         WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)`,
        [userIdA, userIdB, userIdB, userIdA]
    ) || await networkBlocks.eitherBlockedUsers(userIdA, userIdB);
}

/**
 * Check if blocker has blocked blocked (one-directional).
 */
async function hasBlocked(blockerId, blockedId) {
    return !!await db.get(
        `SELECT 1 FROM dm_blocks WHERE blocker_id = ? AND blocked_id = ?`,
        [blockerId, blockedId]
    );
}

/**
 * Block a user.
 */
async function blockUser(blockerId, blockedId) {
    await db.run(
        `INSERT INTO dm_blocks (blocker_id, blocked_id, blocker_subject_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`,
        [blockerId, blockedId, await db.subjectFor(blockerId)]
    );
}

/**
 * Unblock a user.
 */
async function unblockUser(blockerId, blockedId) {
    await db.run(
        `DELETE FROM dm_blocks WHERE blocker_id = ? AND blocked_id = ?`,
        [blockerId, blockedId]
    );
}

/**
 * Get all users blocked by blockerId.
 */
async function getBlockedUsers(blockerId) {
    return await db.all(`
        SELECT u.id, u.username, u.display_name, u.avatar_url, u.profile_color, b.created_at as blocked_at
        FROM dm_blocks b
        JOIN ctx_users u ON u.id = b.blocked_id
        WHERE b.blocker_id = ?
        ORDER BY b.created_at DESC
    `, [blockerId]);
}

/**
 * Delete a message (only the sender can delete their own message).
 */
async function deleteMessage(messageId, userId) {
    const msg = await db.get(`SELECT * FROM dm_messages WHERE id = ?`, [messageId]);
    if (!msg || msg.sender_id !== userId) return false;
    await db.run(`DELETE FROM dm_messages WHERE id = ?`, [messageId]);
    return true;
}

/**
 * Get the number of participants in a conversation.
 */
async function getParticipantCount(conversationId) {
    const row = await db.get(
        `SELECT COUNT(*) as c FROM dm_participants WHERE conversation_id = ?`,
        [conversationId]
    );
    return row?.c || 0;
}

// ── Anti-spam helpers ────────────────────────────────────────

/**
 * Detect spam patterns in DM message content.
 * Returns { isSpam: boolean, reason: string|null }
 */
function checkMessageSpam(text) {
    if (!text) return { isSpam: false, reason: null };
    const trimmed = text.trim();

    // Excessive caps (>70% caps in messages over 10 chars)
    if (trimmed.length > 10) {
        const alphaChars = trimmed.replace(/[^a-zA-Z]/g, '');
        if (alphaChars.length > 5) {
            const capsRatio = (alphaChars.replace(/[^A-Z]/g, '').length) / alphaChars.length;
            if (capsRatio > 0.7) return { isSpam: true, reason: 'Excessive caps' };
        }
    }

    // Repeated characters (e.g., "aaaaaaa" or "!!!!!!")
    if (/(.)\1{9,}/i.test(trimmed)) {
        return { isSpam: true, reason: 'Repeated characters' };
    }

    // Repeated words (same word 5+ times)
    const words = trimmed.toLowerCase().split(/\s+/);
    if (words.length >= 5) {
        const freq = {};
        for (const w of words) freq[w] = (freq[w] || 0) + 1;
        for (const w of Object.keys(freq)) {
            if (freq[w] >= 5 && freq[w] / words.length > 0.6) {
                return { isSpam: true, reason: 'Repetitive content' };
            }
        }
    }

    // Common spam patterns (URLs in bulk, typical scam patterns)
    const urlCount = (trimmed.match(/https?:\/\//gi) || []).length;
    if (urlCount >= 3) return { isSpam: true, reason: 'Too many URLs' };

    return { isSpam: false, reason: null };
}

/**
 * Check if this message is a duplicate of the user's recent messages.
 * Returns true if the exact same text was sent within the last N seconds.
 */
async function isDuplicateMessage(conversationId, senderId, text, windowSeconds = 30) {
    const row = await db.get(`
        SELECT 1 FROM dm_messages
        WHERE conversation_id = ? AND sender_id = ? AND message = ?
          AND created_at > datetime('now', '-' || ? || ' seconds')
        LIMIT 1
    `, [conversationId, senderId, text.trim().slice(0, 2000), windowSeconds]);
    return !!row;
}

/**
 * Check if a user account is too new to send DMs (minimum account age).
 * Returns { tooNew: boolean, minutesRemaining: number }
 */
async function isAccountTooNew(userId, minMinutes = 5) {
    const user = await db.get(`SELECT created_at FROM ctx_users WHERE id = ?`, [userId]);
    if (!user || !user.created_at) return { tooNew: false, minutesRemaining: 0 };
    const created = new Date(user.created_at.endsWith('Z') ? user.created_at : user.created_at + 'Z');
    const ageMs = Date.now() - created.getTime();
    const ageMinutes = ageMs / 60000;
    if (ageMinutes < minMinutes) {
        return { tooNew: true, minutesRemaining: Math.ceil(minMinutes - ageMinutes) };
    }
    return { tooNew: false, minutesRemaining: 0 };
}

module.exports = {
    ensureTables,
    sendAiMessage,
    findDirectConversation,
    createConversation,
    getOrCreateDirect,
    addParticipant,
    removeParticipant,
    isParticipant,
    renameConversation,
    getConversations,
    getParticipants,
    getConversation,
    sendMessage,
    editMessage,
    getMessages, getMessagesPage,
    markRead, markReadUpTo, unreadInConversation,
    noteConversationOpen,
    conversationStats,
    getTotalUnread,
    searchUsers,
    isBlockedEither,
    hasBlocked,
    blockUser,
    unblockUser,
    getBlockedUsers,
    deleteMessage,
    getParticipantCount,
    checkMessageSpam,
    isDuplicateMessage,
    isAccountTooNew,
};
