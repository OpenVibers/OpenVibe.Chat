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
const attachmentDeletes = require('../media/attachment-deletes');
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
 * Get all conversations for a user with last message preview and unread count. While the person hides what messages
 * say (server/chat/dm-cover.js: live, or always) the last line is not read at all: last_message is null and every row
 * has covered: true, so no list made from it can carry the words. `peek`: the person pressed the eye at the head of
 * their list, which shows the last lines for 15 seconds (public/web/chat.js startEye).
 */
async function getConversations(userId, { peek = false } = {}) {
    const covered = !peek && (await require('./dm-cover').stateOf(userId)).on;
    const rows = await db.all(`
        SELECT
            c.id,
            c.name,
            c.is_group,
            c.updated_at,
            ${covered ? 'NULL' : '(SELECT dm.message FROM dm_messages dm WHERE dm.conversation_id = c.id ORDER BY dm.created_at DESC LIMIT 1)'} AS last_message,
            (SELECT dm.sender_id FROM dm_messages dm WHERE dm.conversation_id = c.id ORDER BY dm.created_at DESC LIMIT 1) AS last_sender_id,
            (SELECT dm.created_at FROM dm_messages dm WHERE dm.conversation_id = c.id ORDER BY dm.created_at DESC LIMIT 1) AS last_message_at,
            (SELECT COUNT(*) FROM dm_messages dm WHERE dm.conversation_id = c.id AND ${unreadFor('dm', 'p')}) AS unread_count
        FROM dm_conversations c
        JOIN dm_participants p ON p.conversation_id = c.id AND p.user_id = ?
        ORDER BY
            COALESCE((SELECT dm.created_at FROM dm_messages dm WHERE dm.conversation_id = c.id ORDER BY dm.created_at DESC LIMIT 1), c.created_at) DESC
    `, [userId]);
    if (covered) for (const r of rows) r.covered = true;
    return rows;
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
 * Participants of many conversations in one query → Map(conversation id → participants, as getParticipants
 * returns them). A conversation with nobody left maps to [].
 */
async function getParticipantsOf(conversationIds) {
    const ids = [...new Set((conversationIds || []).map(Number).filter(Number.isFinite))];
    const out = new Map(ids.map((id) => [id, []]));
    if (!ids.length) return out;
    const rows = await db.all(`
        SELECT p.conversation_id, u.id, COALESCE(p.subject_id, u.subject_id) AS subject_id, u.username, u.display_name, u.avatar_url, u.profile_color
        FROM dm_participants p
        JOIN ctx_users u ON u.id = p.user_id
        WHERE p.conversation_id = ANY(?)
        ORDER BY p.conversation_id, p.id
    `, [ids]);
    for (const { conversation_id: conv, ...person } of rows) out.get(Number(conv)).push(person);
    return out;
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
        // Sending reads nothing for the sender (Chat#984): their own message never counts for them (unreadFor), and
        // someone else's message that arrived just before, or commits after this one with a lower id, stays unread
        // until it is shown and acknowledged. (The previous release marked everything read here, which also hid a
        // reply landing in the same second.)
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
            // Taken back with its files owed to Media (the ones it kept already, and this one), then asked.
            const owed = await db.tx(async () => {
                const rows = await dmFiles.rowsOf(row.id);
                await db.run('DELETE FROM dm_messages WHERE id = ?', [row.id]);
                return await attachmentDeletes.owe(rows);
            });
            await attachmentDeletes.settle(owed);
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
    // A one-to-one conversation where either person blocked the other takes no edits, as it takes no new messages.
    const conv = await getConversation(conversationId);
    if (conv && !conv.is_group) {
        const others = (await db.all('SELECT user_id FROM dm_participants WHERE conversation_id = ? AND user_id <> ?', [conversationId, senderId]));
        for (const o of others) if (await isBlockedEither(senderId, o.user_id)) { const e = new Error('Cannot edit messages in this conversation'); e.status = 403; throw e; }
    }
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
 * Unread for a reader, as SQL over a dm_messages alias `m` and the reader's dm_participants alias `p` (Chat#984,
 * migration 0109): someone else's message above the reader's baseline that this reader has no read row for. Read
 * rows are per reader and only ever added, so the count is exact whatever order acknowledgements arrive in, and a
 * message that commits late (a lower id, the same second) is unread until this reader is shown it.
 */
function unreadFor(m, p) {
    return `${m}.sender_id <> ${p}.user_id AND ${m}.id > ${p}.last_read_message_id
        AND NOT EXISTS (SELECT 1 FROM dm_message_reads r WHERE r.participant_id = ${p}.id AND r.message_id = ${m}.id)`;
}

/** The delivered ids of an acknowledgement: positive safe integers, once each, at most 500 (the route's limit). */
function deliveredIdList(deliveredIds) {
    return Array.isArray(deliveredIds)
        ? [...new Set(deliveredIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))].slice(0, 500)
        : [];
}

/** The newest page Chat's conversation page and the Dock show and acknowledge (getMessagesPage, getMessages). */
const NEWEST_PAGE = 50;

/**
 * Acknowledge the messages delivered to (shown to) a reader: these become read for this reader and seen
 * (dm_messages.seen_at, the aggregate the stats show); never one that arrived after the page, never another
 * reader's. Only messages of this conversation sent by someone else count. An acknowledgement that names the
 * conversation's newest message means the reader is at the bottom of it: the others' messages older than the newest
 * page (NEWEST_PAGE) become read too (not seen), as a messenger reads a conversation you opened. Chat's page and the
 * Dock show only the newest 50, and the Dock has no older page, so a longer unread run never cleared there. Inside
 * the newest page only what was named is read: those are the messages the page shows, and one it did not show
 * (it committed late, with a lower id, after the page was fetched; the Dock's next poll starts above it) stays unread.
 * A shown message deleted before the acknowledgement still counts as one of the page's.
 * Returns { accepted, covered }: the ids taken (the client marks only these as sent) and how many messages of
 * someone else in this conversation the call read (named, or older than the newest page).
 */
async function readDelivered(conversationId, userId, deliveredIds) {
    const ids = deliveredIdList(deliveredIds);
    if (!ids.length) return { accepted: [], covered: 0 };
    const marks = ids.map(() => '?').join(',');
    await db.run(
        `INSERT INTO dm_message_reads (participant_id, message_id)
         SELECT p.id, m.id FROM dm_participants p JOIN dm_messages m ON m.conversation_id = p.conversation_id
         WHERE p.conversation_id = ? AND p.user_id = ? AND m.sender_id <> p.user_id AND m.id > p.last_read_message_id
           AND m.id IN (${marks})
         ON CONFLICT DO NOTHING`,
        [conversationId, userId, ...ids]
    );
    // At the bottom: the newest message is one of those named. Then what no page shows is read too: the messages older
    // than the newest page. The page is the newest NEWEST_PAGE of the messages there now and the ids named, so a shown
    // message deleted before this ack (or its retry) still holds its place and the one above the page is not left
    // unread. One statement, so the newest message and the page come from one snapshot; a message committing after
    // it, even with a lower id, has no row and stays unread.
    const named = ids.map(() => '(CAST(? AS BIGINT))').join(',');
    const swept = await db.run(
        `INSERT INTO dm_message_reads (participant_id, message_id)
         SELECT p.id, m.id FROM dm_participants p JOIN dm_messages m ON m.conversation_id = p.conversation_id
         WHERE p.conversation_id = ? AND p.user_id = ? AND m.sender_id <> p.user_id AND m.id > p.last_read_message_id
           AND (SELECT MAX(n.id) FROM dm_messages n WHERE n.conversation_id = p.conversation_id) IN (${marks})
           AND m.id < (SELECT u.id FROM (
                   (SELECT n.id FROM dm_messages n WHERE n.conversation_id = p.conversation_id ORDER BY n.id DESC LIMIT ${NEWEST_PAGE})
                   UNION SELECT v.id FROM (VALUES ${named}) AS v(id)
               ) u ORDER BY u.id DESC LIMIT 1 OFFSET ${NEWEST_PAGE - 1})
         ON CONFLICT DO NOTHING`,
        [conversationId, userId, ...ids, ...ids]
    );
    const earlier = Number(swept && swept.changes) || 0;
    // A message becomes seen when someone other than its sender is actually delivered it; no actor is stored.
    await db.run(
        `UPDATE dm_messages SET seen_at = ov_now()
         WHERE conversation_id = ? AND sender_id != ? AND seen_at IS NULL AND id IN (${marks})`,
        [conversationId, userId, ...ids]
    );
    const row = await db.get(
        `SELECT COUNT(*) AS c FROM dm_messages WHERE conversation_id = ? AND sender_id <> ? AND id IN (${marks})`,
        [conversationId, userId, ...ids]
    );
    return { accepted: ids, covered: (Number(row && row.c) || 0) + earlier };
}

/**
 * Mark a conversation read for a user.
 *   - deliveredIds an array: acknowledge exactly those messages (readDelivered); returns the accepted ids.
 *   - deliveredIds null: an explicit mark-all (opening the conversation in Live's messenger, or { all: true }).
 *     It writes last_read_at, and the dm_participants_read_visible trigger (migration 0109) records a read row
 *     for every message of the others visible at that moment; one committed afterwards stays unread. The
 *     previous release's mark-read writes last_read_at too, so it reads the same way during a rollout or after
 *     a rollback. last_read_at is set one second back: the previous release reads "created_at > last_read_at",
 *     and a message arriving later in the same second must not look read to it. Marks nothing seen.
 */
async function markRead(conversationId, userId, deliveredIds = null) {
    if (Array.isArray(deliveredIds)) return (await readDelivered(conversationId, userId, deliveredIds)).accepted;
    await db.run(
        `UPDATE dm_participants SET last_read_at = GREATEST(last_read_at, datetime('now', '-1 second')) WHERE conversation_id = ? AND user_id = ?`,
        [conversationId, userId]
    );
    return [];
}

/** How many messages of one conversation are unread for one participant (0 when they are not one). */
async function unreadInConversation(conversationId, userId) {
    const row = await db.get(
        `SELECT COUNT(*) AS c FROM dm_messages m JOIN dm_participants p ON p.conversation_id = m.conversation_id AND p.user_id = ?
         WHERE m.conversation_id = ? AND ${unreadFor('m', 'p')}`,
        [userId, conversationId]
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
 */
async function getTotalUnread(userId) {
    const row = await db.get(`
        SELECT CAST(COALESCE(SUM(unread), 0) AS BIGINT) as total FROM (
            SELECT COUNT(*) as unread
            FROM dm_messages m
            JOIN dm_participants p ON p.conversation_id = m.conversation_id AND p.user_id = ?
            WHERE ${unreadFor('m', 'p')}
        ) AS per_conversation
    `, [userId]);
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
 * Delete a message (only the sender can delete their own message). The files it carried go with it: they are written as
 * owed to Media in the delete's own transaction (server/media/attachment-deletes.js), so a delete that fails takes
 * nothing and one that commits leaves nothing unasked; then Media is asked for each (its uploader named), and one Media
 * did not confirm gone is asked again later until it is. Of two deletes of one message, only the one that removed it
 * owes the files.
 */
async function deleteMessage(messageId, userId) {
    const msg = await db.get(`SELECT * FROM dm_messages WHERE id = ?`, [messageId]);
    if (!msg || msg.sender_id !== userId) return false;
    const files = await db.tx(async () => {
        const rows = await dmFiles.rowsOf(messageId);
        const gone = await db.run(`DELETE FROM dm_messages WHERE id = ?`, [messageId]);
        if (!gone.changes) return [];
        await attachmentDeletes.owe(rows);
        return rows;
    });
    await attachmentDeletes.settle(files);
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
    getParticipantsOf,
    getConversation,
    sendMessage,
    editMessage,
    getMessages, getMessagesPage,
    markRead, readDelivered, unreadInConversation,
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
