'use strict';
/**
 * Account export and deletion → Chat (roadmap WS-B task 7, ADR-033; Contracts 0.71.0). Both arrive at POST
 * /internal/events and are applied once per export or deletion (account_data_events); the delivery is answered after
 * Network took the part or the confirmation, so a failure is redelivered without erasing twice. Chat keys people by
 * subject and by Live user id (ctx_users maps the two).
 *
 *   network.account.export_requested  Chat's part (POST /internal/account-exports/:id/parts with a service token):
 *                                     their chat, room and direct messages, conversations and rooms, calls, blocks,
 *                                     emotes and sounds, the moderation actions taken on them, the chat assistant's
 *                                     profile of them, their archive opt-out and relayed-name claims, the chat log's
 *                                     lines of their linked Twitch, Kick or YouTube accounts that name them, and what
 *                                     they wrote in a service's ticket conversation.
 *   network.account.deleted           what the subject (and the accounts merged into it) wrote or set up goes:
 *                                     - chat, room and direct messages they sent, their DM memberships (a
 *                                       conversation left with nobody goes), room memberships and attachments;
 *                                     - rooms they own go when nobody else is in them, and otherwise stay without an
 *                                       owner (servers they own too, with their channels); their server memberships;
 *                                       calls they made or took, and blocks both ways;
 *                                     - their channel's emotes, sounds, moderators, first-chat stats, audio
 *                                       requests and help notices, their tags, and the AI summaries and timeline
 *                                       about them; help notices about a line of theirs (their name in it), and
 *                                       their id on the notices they marked Done;
 *                                     - the channel, stream and user mirrors of their Live account (the user mirror
 *                                       stays as a tombstone);
 *                                     - ticket conversations they wrote in as the ticket's person; their replies
 *                                       in others' tickets stay without their subject;
 *                                     - the chat log's links from their linked accounts' lines to them (the lines stay
 *                                       the platform's, as every platform line is logged).
 *                                     Moderation actions stay as recorded, and so do their archive opt-out and
 *                                     relayed-name claims (they keep them out of the archive and AI training).
 *                                     Chat owns the six chat tables (channel_moderators, channel_moderation_settings,
 *                                     emotes, user_tags, chat_ai_summaries, chat_timeline_events, C-04 done) and
 *                                     erases them all here.
 *                                     Chat then confirms with counts.
 */
const db = require('../db/database');
const { publicMetadataString } = require('./public-rows');

const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const EXPORT_RE = /^exp_[0-9A-HJKMNP-TV-Z]{26}$/;
const DELETION_RE = /^del_[0-9A-HJKMNP-TV-Z]{26}$/;
const TOPICS = ['network.account.export_requested', 'network.account.deleted'];
const ROW_LIMIT = 5000;

// Static statements per table (plan T3 decision 7: no interpolated identifiers). @s is the person's subjects,
// @ids their Live user ids (either can be empty: `= ANY('{}')` matches nothing).

/** The Live user ids of these subjects (Chat's ctx_users mirror). */
const LIVE_IDS = 'SELECT id FROM ctx_users WHERE subject_id = ANY(@s)';
async function liveIds(d, subjects) {
    return (await d.prepare(LIVE_IDS).all({ s: subjects })).map((r) => r.id);
}

// ── Export ─────────────────────────────────────────────────────

// [file, rows]: at most ROW_LIMIT + 1 of the most recent (highest key first; SQLite read these by rowid).
const LIMIT = ROW_LIMIT + 1;
const EXPORTS = [
    ['speech_allowance.json', `SELECT retry_at FROM chat_speech_allowance WHERE subject = ANY(@s) LIMIT ${LIMIT}`],
    ['chat_messages.json', `SELECT * FROM chat_messages WHERE subject_id = ANY(@s) OR user_id = ANY(@ids) ORDER BY id DESC LIMIT ${LIMIT}`],
    // The private retry UUID is protocol state, not exported. Only the sender receives their receipt metadata.
    ['channel_send_receipts.json', `SELECT channel_user_id, message_id FROM channel_send_receipts WHERE user_id = ANY(@ids) ORDER BY message_id DESC LIMIT ${LIMIT}`],
    ['person_chat_memory.json', `SELECT * FROM person_chat_memory WHERE user_id = ANY(@ids) ORDER BY period_start DESC LIMIT ${LIMIT}`],
    ['person_chat_memory_settings.json', `SELECT * FROM person_chat_memory_settings WHERE user_id = ANY(@ids) LIMIT ${LIMIT}`],
    ['chat_ai_profile_checks.json', `SELECT checked_upto_id, checked_at FROM chat_ai_user_checks WHERE user_id = ANY(@ids) LIMIT ${LIMIT}`],
    ['room_messages.json', `SELECT * FROM room_messages WHERE subject_id = ANY(@s) OR user_id = ANY(@ids) ORDER BY id DESC LIMIT ${LIMIT}`],
    ['vibe_canvases.json', `SELECT c.* FROM vibe_canvases c JOIN rooms r ON r.id = c.room_id WHERE r.owner_subject = ANY(@s) OR r.owner_id = ANY(@ids) ORDER BY c.updated_at DESC LIMIT ${LIMIT}`],
    ['vibe_canvas_versions.json', `SELECT v.* FROM vibe_canvas_versions v JOIN vibe_canvases c ON c.id = v.canvas_id JOIN rooms r ON r.id = c.room_id WHERE r.owner_subject = ANY(@s) OR r.owner_id = ANY(@ids) ORDER BY v.created_at DESC LIMIT ${LIMIT}`],
    ['direct_messages.json', `SELECT * FROM dm_messages WHERE sender_subject_id = ANY(@s) OR sender_id = ANY(@ids) ORDER BY id DESC LIMIT ${LIMIT}`],
    ['direct_message_files.json', `SELECT message_id, attachment_id, name, mime, size_bytes, kind, url, created_at FROM dm_message_attachments WHERE owner_subject = ANY(@s) ORDER BY message_id DESC LIMIT ${LIMIT}`],
    ['conversations.json', `SELECT * FROM dm_participants WHERE subject_id = ANY(@s) OR user_id = ANY(@ids) ORDER BY id DESC LIMIT ${LIMIT}`],
    ['rooms_owned.json', `SELECT * FROM rooms WHERE (owner_subject = ANY(@s) OR owner_id = ANY(@ids)) AND server_id IS NULL ORDER BY id DESC LIMIT ${LIMIT}`],
    ['servers_owned.json', `SELECT * FROM chat_servers WHERE owner_subject = ANY(@s) OR owner_id = ANY(@ids) ORDER BY id DESC LIMIT ${LIMIT}`],
    ['server_memberships.json', `SELECT m.server_id, s.slug, s.name, m.role, m.roles, m.nickname, m.joined_at FROM chat_server_members m JOIN chat_servers s ON s.id = m.server_id WHERE m.user_id = ANY(@ids) ORDER BY m.joined_at DESC LIMIT ${LIMIT}`],
    ['command_polls.json', `SELECT id, room_id, question, options, created_at, closes_at FROM chat_command_polls WHERE author_user_id = ANY(@ids) ORDER BY id DESC LIMIT ${LIMIT}`],
    ['command_poll_votes.json', `SELECT poll_id, option_index FROM chat_command_poll_votes WHERE user_id = ANY(@ids) LIMIT ${LIMIT}`],
    ['command_reminders.json', `SELECT room_id, due_at, text, delivered_at FROM chat_command_reminders WHERE user_id = ANY(@ids) ORDER BY id DESC LIMIT ${LIMIT}`],
    ['server_timeouts.json', `SELECT server_id, expires_at FROM chat_server_timeouts WHERE user_id = ANY(@ids) LIMIT ${LIMIT}`],
    ['stage_speaker_actions.json', `SELECT room_id, user_id, hand_raised, invited_by, updated_at FROM chat_stage_speakers WHERE user_id = ANY(@ids) OR invited_by = ANY(@ids) ORDER BY updated_at DESC LIMIT ${LIMIT}`],
    ['server_invites_made.json', `SELECT code, server_id, uses, max_uses, expires_at, revoked_at, created_at FROM chat_server_invites WHERE created_by_subject = ANY(@s) OR created_by = ANY(@ids) ORDER BY created_at DESC LIMIT ${LIMIT}`],
    ['calls.json', `SELECT * FROM calls WHERE created_by_subject = ANY(@s) OR target_subject = ANY(@s) OR created_by = ANY(@ids) OR target_user_id = ANY(@ids) ORDER BY id DESC LIMIT ${LIMIT}`],
    ['blocks.json', `SELECT * FROM network_blocks WHERE blocker_subject = ANY(@s) ORDER BY updated_at DESC, blocked_subject DESC LIMIT ${LIMIT}`],
    ['dm_blocks.json', `SELECT * FROM dm_blocks WHERE blocker_subject_id = ANY(@s) OR blocker_id = ANY(@ids) ORDER BY id DESC LIMIT ${LIMIT}`],
    ['emotes.json', `SELECT * FROM emotes WHERE user_id = ANY(@ids) ORDER BY id DESC LIMIT ${LIMIT}`],
    ['sounds.json', `SELECT * FROM channel_sounds WHERE created_by_subject_id = ANY(@s) OR created_by = ANY(@ids) ORDER BY id DESC LIMIT ${LIMIT}`],
    ['moderation_on_you.json', `SELECT * FROM moderation_actions WHERE target_user_id = ANY(@ids) ORDER BY id DESC LIMIT ${LIMIT}`],
    // Help notices (server/chat/help-notice.js, a week at most): those about a line of theirs, without who closed it, and
    // those they closed as a room's owner or moderator, without the other person's line.
    ['help_notices_about_you.json', `SELECT id, channel_user_id, stream_id, line, before_lines, more, created_at, done_at FROM chat_help_notices WHERE writer_user_id = ANY(@ids) ORDER BY created_at DESC LIMIT ${LIMIT}`],
    ['help_notices_you_closed.json', `SELECT id, channel_user_id, created_at, done_at FROM chat_help_notices WHERE done_by = ANY(@ids) ORDER BY done_at DESC LIMIT ${LIMIT}`],
    ['ai_members_added.json', `SELECT * FROM room_ai_members WHERE created_by_subject = ANY(@s) ORDER BY id DESC LIMIT ${LIMIT}`],
    // Work they put on a workspace room's queue (server/rooms/workspace.js), with its results.
    ['room_tasks.json', `SELECT t.id, r.slug AS room, t.title, t.details, t.kind, t.status, t.via, t.result, t.result_url, t.sources, t.error, t.created_at, t.finished_at FROM room_tasks t JOIN rooms r ON r.id = t.room_id WHERE t.requested_subject = ANY(@s) OR t.requested_by = ANY(@ids) ORDER BY t.id DESC LIMIT ${LIMIT}`],
    // What rooms remember from their messages, and what they wrote themselves (server/rooms/memory.js).
    ['room_memory.json', `SELECT rm.id, r.slug AS room, rm.kind, rm.text, rm.confidence, rm.learned_at, rm.learned_by FROM room_memory rm JOIN rooms r ON r.id = rm.room_id WHERE rm.learned_by = ANY(@s) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(rm.source_subjects) x WHERE x = ANY(@s)) ORDER BY rm.id DESC LIMIT ${LIMIT}`],
    // Hooks they made into a workspace room (server/rooms/hooks.js), without their secrets.
    ['room_hooks.json', `SELECT h.id, r.slug AS room, h.label, h.queue_kind, h.deliveries, h.last_at, h.created_at FROM room_hooks h JOIN rooms r ON r.id = h.room_id WHERE h.created_by = ANY(@ids) ORDER BY h.created_at DESC LIMIT ${LIMIT}`],
    ['vibe_usage.json', `SELECT * FROM vibe_usage WHERE user_id = ANY(@ids) ORDER BY day DESC LIMIT ${LIMIT}`],
    // What Vibe remembers about them (server/rooms/vibe-memory.js), and whether they switched it off.
    ['vibe_memory.json', `SELECT id, text, source, created_at FROM vibe_memory WHERE user_id = ANY(@ids) ORDER BY id DESC LIMIT ${LIMIT}`],
    ['vibe_memory_off.json', `SELECT since FROM vibe_memory_off WHERE user_id = ANY(@ids) LIMIT ${LIMIT}`],
    ['vibe_own_engine.json', `SELECT since FROM vibe_own_engine WHERE user_id = ANY(@ids) LIMIT ${LIMIT}`],
    ['vibe_model_preferences.json', `SELECT message_id, winner, bench_round_id, created_at FROM vibe_model_preferences WHERE user_id = ANY(@ids) LIMIT ${LIMIT}`],
    ['vibe_import_notices.json', `SELECT dismissed_at, imported_at FROM vibe_import_notices WHERE user_id = ANY(@ids) LIMIT ${LIMIT}`],
    // What they asked Vibe by voice on their machines, the last 7 days (server/chat/internal-vibe.js).
    // Which of their agents' runs were posted into their Vibe chats (server/chat/internal-vibe.js).
    ['vibe_deliveries.json', `SELECT room_id, message_id, created_at FROM vibe_deliveries WHERE user_id = ANY(@ids) ORDER BY created_at DESC LIMIT ${LIMIT}`],
    ['vibe_asks.json', `SELECT idempotency_key, room_id, state, answer, code, created_at FROM vibe_asks WHERE user_id = ANY(@ids) ORDER BY created_at DESC LIMIT ${LIMIT}`],
    // Friends and conversation view preferences from the Chat app shell (migrations 0051, 0052, 0049).
    ['dm_contacts.json', `SELECT user_id, contact_id, status, created_at FROM dm_contacts WHERE user_id = ANY(@ids) OR contact_id = ANY(@ids) ORDER BY created_at DESC LIMIT ${LIMIT}`],
    ['dm_view_defaults.json', `SELECT kind, view FROM dm_view_defaults WHERE user_id = ANY(@ids) LIMIT ${LIMIT}`],
    ['dm_view_preferences.json', `SELECT conversation_id, view, updated_at FROM dm_view_preferences WHERE user_id = ANY(@ids) ORDER BY updated_at DESC LIMIT ${LIMIT}`],
    ['dm_link_preview_settings.json', `SELECT enabled, updated_at FROM dm_link_preview_settings WHERE user_id = ANY(@ids) LIMIT ${LIMIT}`],
    ['dm_cover_settings.json', `SELECT mode, updated_at FROM dm_cover_settings WHERE user_id = ANY(@ids) LIMIT ${LIMIT}`],
    // One chat everywhere (migration 0182): their streams' switch, and "Keep mine on OpenVibe".
    ['one_chat_settings.json', `SELECT enabled, anons, ban_once, updated_at FROM one_chat_settings WHERE channel_user_id = ANY(@ids) LIMIT ${LIMIT}`],
    ['one_chat_keep_mine.json', `SELECT since FROM one_chat_keep_home WHERE user_id = ANY(@ids) LIMIT ${LIMIT}`],
    ['inboxes_owned.json', `SELECT * FROM inboxes WHERE owner_subject = ANY(@s) OR owner_id = ANY(@ids) ORDER BY created_at DESC LIMIT ${LIMIT}`],
    ['inbox_memberships.json', `SELECT * FROM inbox_members WHERE user_id = ANY(@ids) LIMIT ${LIMIT}`],
    ['inbox_replies.json', `SELECT * FROM inbox_messages WHERE author = 'agent' AND author_user_id = ANY(@ids) ORDER BY id DESC LIMIT ${LIMIT}`],
    // Their own conversations with sites' chats (signed in to OpenVibe in the panel) and what was said in them.
    ['support_conversations.json', `SELECT c.id, c.inbox_id, i.name AS inbox_name, c.status, c.page_url, c.created_at, c.last_message_at FROM inbox_conversations c JOIN inboxes i ON i.id = c.inbox_id WHERE c.visitor_user_id = ANY(@ids) ORDER BY c.created_at DESC LIMIT ${LIMIT}`],
    ['support_messages.json', `SELECT m.conversation_id, m.author, m.author_name, m.body, m.created_at FROM inbox_messages m JOIN inbox_conversations c ON c.id = m.conversation_id WHERE c.visitor_user_id = ANY(@ids) ORDER BY m.id DESC LIMIT ${LIMIT}`],
    // Feeds (server/feeds/feeds.js): the feeds, without their key's hash, and what was published to them.
    ['feeds.json', `SELECT id, kind, title, room_id, managed_stream_id, settings, key_hint, legacy_source, created_at, last_event_at FROM feeds WHERE owner_subject = ANY(@s) OR owner_id = ANY(@ids) ORDER BY created_at DESC LIMIT ${LIMIT}`],
    ['feed_events.json', `SELECT e.feed_id, e.session_key, e.event_id, e.type, e.summary, e.payload, e.created_at FROM feed_events e JOIN feeds f ON f.id = e.feed_id WHERE f.owner_subject = ANY(@s) OR f.owner_id = ANY(@ids) ORDER BY e.id DESC LIMIT ${LIMIT}`],
    // Their chat-app accounts (migrations/0037_chat_apps.sql): the one-time links they made and the
    // buttons their agent's approvals put in a chat. The group settings are the group's, not theirs.
    ['chat_app_links.json', `SELECT app, service_user_id, service_username, state, created_at, expires_at, used_at FROM chat_app_link_tokens WHERE subject = ANY(@s) ORDER BY created_at DESC LIMIT ${LIMIT}`],
    ['chat_app_approvals.json', `SELECT app, chat_id, action, approval_id, state, created_at, expires_at, used_at FROM chat_app_callbacks WHERE subject = ANY(@s) ORDER BY created_at DESC LIMIT ${LIMIT}`],
    // Co-pilot rooms (S5): the polls they voted in, and their reactions to room messages.
    ['agent_room_votes.json', `SELECT poll_id, option_id, voted_at FROM agent_room_poll_votes WHERE user_id = ANY(@ids) LIMIT ${LIMIT}`],
    ['room_reactions.json', `SELECT message_id, reaction, created_at FROM room_message_reactions WHERE user_id = ANY(@ids) LIMIT ${LIMIT}`],
    // What happened to them in Chat, and what their own actions caused (server/chat/activity.js).
    ['activity.json', `SELECT id, kind, actor_user_id, actor_username, room_id, server_id, conversation_id, message_id, parent_id, scope, excerpt, reaction, role, created_at, read_at FROM chat_activity WHERE user_id = ANY(@ids) OR actor_user_id = ANY(@ids) ORDER BY id DESC LIMIT ${LIMIT}`],
    // Which of that activity the Network was told about (server/chat/activity-notify.js).
    ['activity_notifications.json', `SELECT activity_id, kind, type, url, status, created_at FROM chat_activity_notifications WHERE user_id = ANY(@ids) ORDER BY activity_id DESC LIMIT ${LIMIT}`],
    // Which rooms they opened and on what day (views plan step 5). Room and day only; the anonymous hashed rows
    // (person starting with 'a:') are day-salted and cannot be tied to a person, so they are not exported or erased.
    ['room_opens.json', `SELECT room_key AS room, day FROM room_audience_opens WHERE person = ANY(@persons) ORDER BY day DESC, room_key ASC LIMIT ${LIMIT}`],
    // The chat assistant's profile and timeline of them (server/ai/chat-ai.js, scope 'user', keyed by their Live id).
    ['ai_profile.json', `SELECT "window", overview, memory_json, timeline_json, message_count, window_message_count, window_label, window_start, window_end, updated_at FROM chat_ai_summaries WHERE scope = 'user' AND subject_id = ANY(@ids) ORDER BY id DESC LIMIT ${LIMIT}`],
    ['ai_timeline.json', `SELECT ts, label, detail, created_at FROM chat_timeline_events WHERE scope = 'user' AND subject_id = ANY(@ids) ORDER BY id DESC LIMIT ${LIMIT}`],
    // The public archive: their opt-out, and the relayed names they claimed (never the code's hash).
    ['archive_opt_out.json', `SELECT opted_out_at FROM archive_opt_outs WHERE subject_id = ANY(@s) LIMIT ${LIMIT}`],
    ['relay_name_claims.json', `SELECT platform, name_key, created_at, expires_at, verified_at, notes, notes_since FROM relay_name_claims WHERE subject_id = ANY(@s) ORDER BY id DESC LIMIT ${LIMIT}`],
    // The channels they proved with a room code (migration 0172), never the code's hash.
    ['relay_room_claims.json', `SELECT platform, name_key, channel, channel_name, created_at, expires_at, proven_at, replaced_at FROM relay_room_claims WHERE subject_id = ANY(@s) ORDER BY id DESC LIMIT ${LIMIT}`],
    // The chat log's lines of their linked Twitch, Kick or YouTube accounts that name them (linked-acts.js, migration 0185),
    // with the platform's id of the account: what the log shows as theirs.
    ['linked_log_lines.json', `SELECT lp.platform, lp.account_id, rl.username, rl.external_channel_name AS channel, rl.message, rl.sent_at, lp.linked_at FROM relay_log_people lp JOIN relay_log rl ON rl.id = lp.log_id WHERE lp.subject_id = ANY(@s) ORDER BY lp.log_id DESC LIMIT ${LIMIT}`],
    // What they wrote in a service's ticket conversation (server/chat/internal-tickets.js; author 'user:<subject>').
    ['ticket_messages.json', `SELECT c.ticket_id, c.service, m.author_kind, m.body, m.created_at FROM ticket_messages m JOIN ticket_conversations c ON c.id = m.conversation_id WHERE m.author = ANY(@authors) ORDER BY m.id DESC LIMIT ${LIMIT}`],
];

// Own historical room messages remain exportable after leaving a room, but another person's
// current quoted card is not part of that entitlement. Recheck read access without joining.
async function hydrateRoomExport(rows, subject, ids) {
    const ref = require('./reply-ref'), rooms = require('../rooms/rooms');
    const readable = new Map(), allowed = [];
    for (const row of rows) {
        if (!ref.stored(row.reply_ref)) { ref.project(row); continue; }
        const key = JSON.stringify([row.room_id, row.user_id]);
        if (!readable.has(key)) readable.set(key, (async () => {
            if (!ids.some(id => String(id) === String(row.user_id))) return false;
            try {
                const viewer = await db.get('SELECT id, role, is_owner, is_banned, subject_id FROM ctx_users WHERE id = ? AND subject_id = ?', [row.user_id, subject]);
                const room = await db.get('SELECT * FROM rooms WHERE id = ? AND archived_at IS NULL', [row.room_id]);
                // The staff workspace automatically enrolls a staff visitor. An export must not enroll anyone.
                return !!viewer && !!room && !rooms.isStaffRoom(room) && (await rooms.access(room, viewer)).read;
            } catch { return false; }
        })());
        if (await readable.get(key)) allowed.push(row);
        else ref.project(row);
    }
    await ref.hydrateRows(allowed);
    return rows;
}

async function exportPart(d, subject) {
    const ids = await liveIds(d, [subject]);
    const persons = [...new Set([`u:${subject}`, ...ids.map((id) => `u:${id}`)])];
    const files = []; const truncated = [];
    for (const [name, text] of EXPORTS) {
        let rows = await d.prepare(text).all({ s: [subject], ids, persons, authors: [`user:${subject}`] });
        if (name === 'chat_messages.json') {
            rows = await require('./reply-ref').hydrateRows(rows.map(db.chatMessageRow));
            rows = rows.map((out) => {
                if (!Object.prototype.hasOwnProperty.call(out, 'metadata')) return out;
                const clean = publicMetadataString(out.metadata);
                if (clean === null) { delete out.metadata; return out; }
                return { ...out, metadata: clean };
            });
        }
        if (name === 'room_messages.json') rows = await hydrateRoomExport(rows, subject, ids);
        if (name === 'moderation_on_you.json') rows = rows.map(({ actor_user_id, actor_subject_id, ...r }) => db.moderationRow(r));   // who acted is staff's, not theirs
        if (!rows.length) continue;
        if (rows.length > ROW_LIMIT) truncated.push(name);
        files.push({ name, content: rows.slice(0, ROW_LIMIT) });
    }
    return { files, truncated };
}

// ── Deletion ───────────────────────────────────────────────────

// [erased key, DELETE]: in this order, in one transaction.
const ERASE_FIRST = [
    // Their room codes and proven channels go. A channel they took out of the public log stays out (archive_room_offs
    // holds no person); whoever owns it can prove it again and put it back.
    ['relay_room_claims', 'DELETE FROM relay_room_claims WHERE subject_id = ANY(@s)'],
    // The log stops naming them: its lines of their linked accounts stay the platform's, as every platform line is logged.
    ['linked_log_lines', 'DELETE FROM relay_log_people WHERE subject_id = ANY(@s)'],
    [null, 'DELETE FROM chat_speech_allowance WHERE subject = ANY(@s)'],
    [null, 'DELETE FROM channel_send_receipts WHERE user_id = ANY(@ids) OR channel_user_id = ANY(@ids)'],
    // Their lines One chat everywhere put on Twitch, Kick or YouTube are taken back there (one-chat-out.js flush tells
    // OpenRestream; the rows hold no words). Locked first, so an offer of one of them in flight is seen, or sees them gone.
    [null, 'SELECT id FROM chat_messages WHERE subject_id = ANY(@s) OR user_id = ANY(@ids) FOR UPDATE'],
    [null, 'UPDATE one_chat_out SET deleted_at = @now WHERE deleted_at IS NULL AND message_id IN (SELECT id FROM chat_messages WHERE subject_id = ANY(@s) OR user_id = ANY(@ids))'],
    ['messages', 'DELETE FROM chat_messages WHERE subject_id = ANY(@s) OR user_id = ANY(@ids)'],
    ['room_messages', 'DELETE FROM room_messages WHERE subject_id = ANY(@s) OR user_id = ANY(@ids)'],
    ['direct_messages', 'DELETE FROM dm_messages WHERE sender_subject_id = ANY(@s) OR sender_id = ANY(@ids)'],
    ['conversations_left', 'DELETE FROM dm_participants WHERE subject_id = ANY(@s) OR user_id = ANY(@ids)'],
    ['conversations', 'DELETE FROM dm_conversations WHERE id NOT IN (SELECT conversation_id FROM dm_participants)'],
    ['room_memberships', 'DELETE FROM room_members WHERE user_id = ANY(@ids)'],
    // Signed-in room opens are keyed by the person's subject (u:<subject>); the day-salted anonymous 'a:' hashes
    // cannot be tied to anyone and stay as anonymous counters.
    ['room_opens', 'DELETE FROM room_audience_opens WHERE person = ANY(@persons)'],
    ['global_read', 'DELETE FROM global_reads WHERE user_id = ANY(@ids)'],
    ['room_attachments', 'DELETE FROM room_attachments WHERE attached_by_subject = ANY(@s)'],
    // Files of deleted messages still owed to Media: Media erases the person's files itself.
    [null, 'DELETE FROM media_attachment_deletes WHERE owner_subject = ANY(@s)'],
    ['command_poll_votes', 'DELETE FROM chat_command_poll_votes WHERE user_id = ANY(@ids)'],
    ['command_reminders', 'DELETE FROM chat_command_reminders WHERE user_id = ANY(@ids)'],
    ['server_timeouts', 'DELETE FROM chat_server_timeouts WHERE user_id = ANY(@ids) OR actor_user_id = ANY(@ids)'],
    [null, 'UPDATE chat_command_polls SET author_user_id = 0 WHERE author_user_id = ANY(@ids)'],
];
const ERASE_AFTER_ROOMS = [
    ['stage_speaker_roles', 'DELETE FROM chat_stage_speakers WHERE user_id = ANY(@ids)'],
    [null, 'UPDATE chat_stage_speakers SET invited_by = NULL WHERE invited_by = ANY(@ids)'],
    ['calls', 'DELETE FROM calls WHERE created_by_subject = ANY(@s) OR target_subject = ANY(@s) OR created_by = ANY(@ids) OR target_user_id = ANY(@ids)'],
    ['blocks', 'DELETE FROM network_blocks WHERE blocker_subject = ANY(@s) OR blocked_subject = ANY(@s)'],
    ['blocks', 'DELETE FROM dm_blocks WHERE blocker_subject_id = ANY(@s) OR blocker_id = ANY(@ids) OR blocked_id = ANY(@ids)'],
    // A person's own summaries and timeline are keyed by their Live id (scope 'user').
    ['ai_summaries', "DELETE FROM chat_ai_summaries WHERE scope = 'user' AND subject_id = ANY(@ids)"],
    ['timeline', "DELETE FROM chat_timeline_events WHERE scope = 'user' AND subject_id = ANY(@ids)"],
    ['person_chat_memory', 'DELETE FROM person_chat_memory WHERE user_id = ANY(@ids)'],
    ['person_chat_memory_settings', 'DELETE FROM person_chat_memory_settings WHERE user_id = ANY(@ids)'],
    ['ai_profile_checks', 'DELETE FROM chat_ai_user_checks WHERE user_id = ANY(@ids)'],
    ['tags', 'DELETE FROM user_tags WHERE user_id = ANY(@ids)'],
    ['moderator_roles', 'DELETE FROM channel_moderators WHERE user_id = ANY(@ids)'],
    // Help notices about a line of theirs go with their name; on those they closed only their id leaves.
    ['help_notices', 'DELETE FROM chat_help_notices WHERE writer_user_id = ANY(@ids)'],
    [null, 'UPDATE chat_help_notices SET done_by = NULL WHERE done_by = ANY(@ids)'],
    ['pending_messages', 'DELETE FROM pending_ip_messages WHERE user_id = ANY(@ids)'],
    ['vibe_usage', 'DELETE FROM vibe_usage WHERE user_id = ANY(@ids)'],
    ['vibe_memory', 'DELETE FROM vibe_memory WHERE user_id = ANY(@ids)'],
    ['vibe_memory_off', 'DELETE FROM vibe_memory_off WHERE user_id = ANY(@ids)'],
    ['vibe_own_engine', 'DELETE FROM vibe_own_engine WHERE user_id = ANY(@ids)'],
    ['vibe_model_preferences', 'DELETE FROM vibe_model_preferences WHERE user_id = ANY(@ids)'],
    ['vibe_import_notices', 'DELETE FROM vibe_import_notices WHERE user_id = ANY(@ids)'],
    ['vibe_asks', 'DELETE FROM vibe_asks WHERE user_id = ANY(@ids)'],
    ['agent_room_votes', 'DELETE FROM agent_room_poll_votes WHERE user_id = ANY(@ids)'],
    ['room_reactions', 'DELETE FROM room_message_reactions WHERE user_id = ANY(@ids)'],
    ['activity', 'DELETE FROM chat_activity WHERE user_id = ANY(@ids) OR actor_user_id = ANY(@ids)'],
    ['activity_notifications', 'DELETE FROM chat_activity_notifications WHERE user_id = ANY(@ids)'],
    ['room_memory', "DELETE FROM room_memory WHERE learned_by = ANY(@s) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(room_memory.source_subjects) x WHERE x = ANY(@s))"],
    ['vibe_deliveries', 'DELETE FROM vibe_deliveries WHERE user_id = ANY(@ids)'],
    // Friends and conversation view preferences from the Chat app shell.
    ['dm_contacts', 'DELETE FROM dm_contacts WHERE user_id = ANY(@ids) OR contact_id = ANY(@ids)'],
    ['dm_view_defaults', 'DELETE FROM dm_view_defaults WHERE user_id = ANY(@ids)'],
    ['dm_view_preferences', 'DELETE FROM dm_view_preferences WHERE user_id = ANY(@ids)'],
    ['dm_link_preview_settings', 'DELETE FROM dm_link_preview_settings WHERE user_id = ANY(@ids)'],
    ['dm_cover_settings', 'DELETE FROM dm_cover_settings WHERE user_id = ANY(@ids)'],
    ['one_chat_keep_mine', 'DELETE FROM one_chat_keep_home WHERE user_id = ANY(@ids)'],
    // Support inboxes (server/inbox/inbox.js): the inboxes they own go with every conversation in them; in others,
    // their replies stay for the visitor without their name, and their place on the team goes.
    [null, 'DELETE FROM inbox_translations WHERE message_id IN (SELECT m.id FROM inbox_messages m JOIN inbox_conversations c ON c.id = m.conversation_id JOIN inboxes i ON i.id = c.inbox_id WHERE i.owner_subject = ANY(@s) OR i.owner_id = ANY(@ids))'],
    ['inbox_messages', 'DELETE FROM inbox_messages WHERE conversation_id IN (SELECT c.id FROM inbox_conversations c JOIN inboxes i ON i.id = c.inbox_id WHERE i.owner_subject = ANY(@s) OR i.owner_id = ANY(@ids))'],
    ['inbox_conversations', 'DELETE FROM inbox_conversations WHERE inbox_id IN (SELECT id FROM inboxes WHERE owner_subject = ANY(@s) OR owner_id = ANY(@ids))'],
    ['inbox_members', 'DELETE FROM inbox_members WHERE user_id = ANY(@ids) OR inbox_id IN (SELECT id FROM inboxes WHERE owner_subject = ANY(@s) OR owner_id = ANY(@ids))'],
    [null, 'DELETE FROM inbox_ai_usage WHERE inbox_id IN (SELECT id FROM inboxes WHERE owner_subject = ANY(@s) OR owner_id = ANY(@ids))'],
    [null, 'DELETE FROM inbox_saved_replies WHERE inbox_id IN (SELECT id FROM inboxes WHERE owner_subject = ANY(@s) OR owner_id = ANY(@ids))'],
    [null, 'DELETE FROM inbox_webhooks WHERE inbox_id IN (SELECT id FROM inboxes WHERE owner_subject = ANY(@s) OR owner_id = ANY(@ids))'],
    [null, 'DELETE FROM inbox_actions WHERE inbox_id IN (SELECT id FROM inboxes WHERE owner_subject = ANY(@s) OR owner_id = ANY(@ids))'],
    ['inboxes', 'DELETE FROM inboxes WHERE owner_subject = ANY(@s) OR owner_id = ANY(@ids)'],
    [null, "UPDATE inbox_messages SET author_user_id = NULL, author_name = 'A former agent' WHERE author = 'agent' AND author_user_id = ANY(@ids)"],
    // As a visitor of others' inboxes: their conversations stay with those teams, without them.
    [null, "UPDATE inbox_messages SET author_name = NULL, author_user_id = NULL WHERE author = 'visitor' AND (author_user_id = ANY(@ids) OR conversation_id IN (SELECT id FROM inbox_conversations WHERE visitor_user_id = ANY(@ids)))"],
    [null, "UPDATE inbox_conversations SET visitor_user_id = NULL, visitor_subject = NULL, visitor_name = 'A former visitor', visitor_email = NULL, external_id = NULL WHERE visitor_user_id = ANY(@ids)"],
    // Feeds (server/feeds/feeds.js): a person's feeds go with everything published to them.
    ['feed_events', 'DELETE FROM feed_events WHERE feed_id IN (SELECT id FROM feeds WHERE owner_subject = ANY(@s) OR owner_id = ANY(@ids))'],
    [null, 'DELETE FROM feed_sessions WHERE feed_id IN (SELECT id FROM feeds WHERE owner_subject = ANY(@s) OR owner_id = ANY(@ids))'],
    ['feeds', 'DELETE FROM feeds WHERE owner_subject = ANY(@s) OR owner_id = ANY(@ids)'],
    // An attached Actor agent belongs to its owner; an ordinary room AI member belongs to the room.
    ['actor_ai_members', "DELETE FROM room_ai_members WHERE link_service = 'actor' AND created_by_subject = ANY(@s)"],
    [null, 'UPDATE room_ai_members SET created_by_subject = NULL WHERE created_by_subject = ANY(@s)'],
    // A hook queues work as the person who made it: it goes with them.
    ['room_hooks', 'DELETE FROM room_hooks WHERE created_by = ANY(@ids)'],
    // A workspace room's queue keeps the work the team relies on, without who asked or who took it.
    [null, "UPDATE room_tasks SET requested_by = CASE WHEN requested_by = ANY(@ids) THEN 0 ELSE requested_by END, requested_subject = CASE WHEN requested_subject = ANY(@s) THEN NULL ELSE requested_subject END WHERE requested_subject = ANY(@s) OR requested_by = ANY(@ids)"],
    [null, "UPDATE room_tasks SET runner = 'a former member' WHERE runner ~ '^user:[0-9]+$' AND substr(runner, 6)::bigint = ANY(@ids)"],
    // Their own AI key is gone with them (OpenVibe.AI erases it): members that thought with it go back to OpenVibe's model.
    [null, "UPDATE room_ai_members SET engine = 'openvibe', engine_subject = NULL, engine_label = NULL WHERE engine_subject = ANY(@s)"],
    // Their chat-app deliveries, links and approval buttons go. A delivery's text is kept only until it
    // is answered or pruned (24 h); these are the ones the linked account still had queued.
    [null, "DELETE FROM chat_app_deliveries WHERE EXISTS (SELECT 1 FROM chat_app_link_tokens t WHERE t.subject = ANY(@s) AND t.app = chat_app_deliveries.app AND t.service_user_id = chat_app_deliveries.message->>'userId')"],
    ['chat_app_links', 'DELETE FROM chat_app_link_tokens WHERE subject = ANY(@s)'],
    ['chat_app_approvals', 'DELETE FROM chat_app_callbacks WHERE subject = ANY(@s)'],
    // A service's ticket conversation (server/chat/internal-tickets.js), as OpenVibe.Help erases its own tickets: a
    // conversation they wrote in as the ticket's person goes with every message in it; a reply they wrote in someone
    // else's ticket stays for that person, without their subject.
    ['ticket_conversations', "DELETE FROM ticket_conversations WHERE id IN (SELECT conversation_id FROM ticket_messages WHERE author_kind = 'person' AND author = ANY(@authors))"],
    [null, "UPDATE ticket_messages SET author = 'user:deleted' WHERE author = ANY(@authors)"],
];
// Their channel (only when they have Live ids): emotes, sounds, moderators, stats, audio requests, the Live mirrors.
const ERASE_CHANNEL = [
    ['moderator_roles', 'DELETE FROM channel_moderators WHERE channel_id IN (SELECT id FROM ctx_channels WHERE user_id = ANY(@ids))'],
    [null, 'DELETE FROM channel_moderation_settings WHERE channel_id IN (SELECT id FROM ctx_channels WHERE user_id = ANY(@ids))'],
    ['emotes', 'DELETE FROM emotes WHERE user_id = ANY(@ids)'],
    ['sounds', 'DELETE FROM channel_sounds WHERE created_by_subject_id = ANY(@s) OR created_by = ANY(@ids)'],
    ['channel_stats', 'DELETE FROM stream_first_chats WHERE channel_user_id = ANY(@ids)'],
    ['help_notices', 'DELETE FROM chat_help_notices WHERE channel_user_id = ANY(@ids)'],
    ['one_chat_settings', 'DELETE FROM one_chat_settings WHERE channel_user_id = ANY(@ids)'],
    ['audio_requests', 'DELETE FROM audio_requests WHERE channel_user_id = ANY(@ids)'],
    ['live_mirror', 'DELETE FROM ctx_channels WHERE user_id = ANY(@ids)'],
    ['live_mirror', 'DELETE FROM ctx_streams WHERE user_id = ANY(@ids)'],
    ['live_mirror', 'DELETE FROM ctx_managed_streams WHERE user_id = ANY(@ids)'],
];

// The mirror of their Live account stays as a tombstone, without their name, picture or ban reason.
const TOMBSTONE = "UPDATE ctx_users SET username = 'deleted-' || id, display_name = NULL, avatar_url = NULL, profile_color = NULL, ban_reason = NULL WHERE id = ANY(@ids)";

// What test/account-data.test.js tells openvibe-sdk's uncovered() (plan W3-RIGHTS-01), beside the statements it is
// about. `tables` are the tables this module exports or erases itself, each as { table, handles }: `handles` are the
// columns a statement above finds the person's rows by (@s, @ids, @persons or @authors), directly or through the owner
// of its inbox, room or canvas (openvibe-sdk 0.252.0 refuses a bare name). A person column of such a table that no
// statement goes by is exempted below as 'table.column' with the reason. `taskKeyed` names a task child only where the
// schema proves it: `key` is a foreign key to `parent` declared ON DELETE CASCADE, and the parent is in `tables` or is
// itself a proven child; no bare name, which would prove nothing. `exempt` is table (or table.column) → why.
const by = (cols, ...names) => names.map((table) => Object.freeze({ table, handles: Object.freeze(cols) }));
const COVERAGE = Object.freeze({
    tables: Object.freeze([
        ...by(['created_by_subject', 'target_subject', 'created_by', 'target_user_id'], 'calls'),
        ...by(['user_id', 'channel_id'], 'channel_moderators'),
        ...by(['created_by_subject_id', 'created_by'], 'channel_sounds'),
        ...by(['subject'], 'chat_app_callbacks', 'chat_app_link_tokens'),
        // The speech allowance pause (migration 0154): when their spent AI allowance lets paid voices speak again.
        ...by(['subject'], 'chat_speech_allowance'),
        ...by(['subject_id', 'user_id'], 'chat_messages', 'dm_participants', 'room_messages'),
        ...by(['created_by_subject', 'created_by'], 'chat_server_invites'),
        ...by(['user_id', 'invited_by'], 'chat_stage_speakers'),
        ...by(['user_id', 'actor_user_id'], 'chat_server_timeouts', 'chat_activity'),
        ...by(['user_id', 'contact_id'], 'dm_contacts'),
        ...by(['user_id'], 'chat_server_members', 'chat_command_poll_votes', 'chat_command_reminders',
            'ctx_channels', 'ctx_managed_streams', 'ctx_streams',
            'dm_view_defaults', 'dm_view_preferences', 'dm_link_preview_settings', 'dm_cover_settings', 'emotes',
            'person_chat_memory', 'person_chat_memory_settings', 'inbox_members', 'pending_ip_messages', 'room_members',
            'global_reads', 'agent_room_poll_votes', 'room_message_reactions', 'chat_activity_notifications'),
        ...by(['created_by'], 'room_hooks'),
        // Signed-in rows are keyed u:<subject> and are exported (room and day only) and erased; the day-salted
        // anonymous 'a:' hashes cannot be tied to anyone and stay as anonymous counters.
        ...by(['person'], 'room_audience_opens'),
        ...by(['user_id'], 'user_tags', 'vibe_asks', 'vibe_deliveries', 'vibe_memory', 'vibe_memory_off', 'vibe_own_engine', 'vibe_usage',
            'vibe_model_preferences', 'vibe_import_notices'),
        // A team's actions, saved replies and webhooks go with the inbox its owner erases; created_by is the team
        // member who made one, kept on another person's inbox for that team (exempt below).
        ...by(['inbox_id'], 'inbox_actions', 'inbox_saved_replies', 'inbox_webhooks'),
        // The rooms they own: exported, and erased or left without an owner (erase() below). The parent of the canvases.
        ...by(['owner_subject', 'owner_id'], 'rooms'),
        // A canvas's versions are exported to the room's owner and go with the room (through vibe_canvases). They
        // are here, not a task child: created_by is who wrote a version, a person column a link does not cover.
        ...by(['canvas_id'], 'vibe_canvas_versions'),
        // The chat assistant's profile and timeline of them: exported and erased.
        ...by(['subject_id'], 'chat_ai_summaries', 'chat_timeline_events'),
        // Where the profile job last found nothing of theirs it may use (migration 0155): exported and erased.
        ...by(['user_id'], 'chat_ai_user_checks'),
        // One chat everywhere (migration 0182): a streamer's switch, and a person's "Keep mine on OpenVibe".
        ...by(['channel_user_id'], 'one_chat_settings'),
        ...by(['user_id'], 'one_chat_keep_home'),
        // The servers, room memory, feeds and support inboxes they own or wrote: exported and erased.
        ...by(['owner_subject', 'owner_id'], 'chat_servers', 'feeds', 'inboxes'),
        ...by(['learned_by', 'source_subjects'], 'room_memory'),
        ...by(['author_user_id', 'conversation_id'], 'inbox_messages'),
        // The mirror of their Live account: it maps subject to Live id and stays as a tombstone (TOMBSTONE below).
        ...by(['subject_id', 'id'], 'ctx_users'),
        // Their archive opt-out and relayed-name claims: exported, and kept on deletion (erase() reports them as
        // retained), because erasing them would put what is left of them back in the archive and into AI training.
        ...by(['subject_id'], 'archive_opt_outs', 'relay_name_claims'),
        // Their room codes and proven channels (migration 0172): exported and erased.
        ...by(['subject_id'], 'relay_room_claims'),
        // The log's lines of their linked accounts that name them (migration 0185): exported, and the link erased.
        ...by(['subject_id'], 'relay_log_people'),
        // What they wrote in a service's ticket conversation (author 'user:<subject>'): exported and erased.
        ...by(['author'], 'ticket_messages'),
        // The channel room's send receipts: the sender's are exported (without the retry id) and erased, and so are
        // those on the deleted person's channel.
        ...by(['user_id', 'channel_user_id'], 'channel_send_receipts'),
        // Help notices (migration 0168): about a line of theirs (exported, erased), closed by them (exported, their id
        // cleared), or of their room (erased with the channel).
        ...by(['writer_user_id', 'done_by', 'channel_user_id'], 'chat_help_notices'),
    ]),
    taskKeyed: Object.freeze([
        // A Vibe chat's canvases are the room's: they go with it (ON DELETE CASCADE) and are exported to its owner.
        Object.freeze({ table: 'vibe_canvases', key: 'room_id', parent: 'rooms' }),
    ]),
    exempt: Object.freeze({
        account_data_events: 'the ledger of requests itself: which export and deletion Chat applied',
        config_snapshots: 'D11 owner settings: created_by/activated_by is the acting administrator (usr_...) for the config audit trail; the values are network configuration, not the person\'s account data, and are kept for rollback/history',
        hidden_relay_users: 'a moderation record of a relay account hidden from a channel, kept for accountability',
        room_member_timeouts: 'a moderation record of a room timeout, kept for accountability like moderation_actions',
        agent_play_requests: "a chat plays request of a room: it belongs to the person who asked and to the room's queue, and the room's messages are exported",
        agent_play_votes: 'a vote in a chat plays queue: it belongs to the person who voted and to the room',
        dm_conversations: 'a conversation is its participants\': dm_participants is exported and erased per person, and the conversation goes when nobody is left in it; created_by (who opened it) stays while others remain',
        token_revocations: "Network's cutoff for a subject's tokens (network.user.token_valid_after): kept so a token issued before it stays refused, after the account is gone too",
        'party_pool_settings.updated_by': 'the one owner switch of the party pool: updated_by is the acting administrator, for the audit of who turned it on or off',
        'chat_app_callbacks.user_id': "the chat app's own id of the linked account (a Telegram user id), not an OpenVibe id: the button is found and erased by its subject",
        'relay_log_people.account_id': "the platform's own id of the linked Twitch, Kick or YouTube account, not an OpenVibe id: the log's link is found, exported and erased by its subject",
        'inbox_actions.created_by': "the team member who made the inbox's action: it belongs to the inbox, and goes with it when its owner is erased",
        'inbox_saved_replies.created_by': "the team member who saved the inbox's reply: it belongs to the inbox, and goes with it when its owner is erased",
        'inbox_webhooks.created_by': "the team member who added the inbox's webhook: it belongs to the inbox, and goes with it when its owner is erased",
        'inbox_messages.author': "the kind of author ('visitor', 'agent', 'ai' or 'system', a CHECK), never a person: the person is author_user_id",
        'room_memory.updated_by': "the room moderator who corrected an entry of the room's memory: a moderation record, kept for accountability like moderation_actions",
        'vibe_canvas_versions.created_by': "who wrote a version: canvases are written only in a person's own Vibe chat (vibe.ownChat), so it is the room's owner, whose versions are found through canvas_id",
    }),
});

// The statement texts above, for the test that checks each `tables` entry is one this module really handles.
const STATEMENTS = Object.freeze([...EXPORTS, ...ERASE_FIRST, ...ERASE_AFTER_ROOMS, ...ERASE_CHANNEL].map(([, text]) => text).concat(TOMBSTONE, LIVE_IDS));

async function erase(d, subjects) {
    const ids = await liveIds(d, subjects);
    const p = { s: subjects, ids, persons: [...new Set([...subjects.map((s) => `u:${s}`), ...ids.map((id) => `u:${id}`)])], authors: subjects.map((s) => `user:${s}`), now: Date.now() };
    const erased = {}; const retained = {};
    const clearOwners = [];   // the refs Media's bindings of which end here: queued in the transaction (migration 0164)
    const add = (o, k, n) => { if (k && n) o[k] = (o[k] || 0) + n; };
    const del = async ([key, text]) => { const st = d.prepare(text); add(erased, key, (await (text.includes('@') ? st.run(p) : st.run())).changes); };
    await d.tx(async () => {
        for (const e of ERASE_FIRST) await del(e);
        // Servers (migration 0013): their memberships go; a server they own stays, without an owner, while anyone else
        // is in it, and goes with its channels when nobody is; invites they made stay, without their name.
        add(erased, 'server_memberships', (await d.prepare("DELETE FROM chat_server_members WHERE user_id = ANY(@ids) AND role != 'owner'").run(p)).changes);
        for (const sv of await d.prepare('SELECT id, slug FROM chat_servers WHERE owner_subject = ANY(@s) OR owner_id = ANY(@ids)').all(p)) {
            const rooms = await d.prepare('SELECT id, channel_slug FROM rooms WHERE server_id = ?').all(sv.id);
            clearOwners.push({ kind: 'server', id: String(sv.slug), owner: null });
            for (const r of rooms) {
                clearOwners.push({ kind: 'room', id: String(r.id), owner: null });
                if (r.channel_slug) clearOwners.push({ kind: 'channel', id: `${sv.slug}/${r.channel_slug}`, owner: null });
            }
            const others = await d.prepare("SELECT 1 FROM chat_server_members WHERE server_id = ? AND role != 'owner' AND role != 'blocked' LIMIT 1").get(sv.id);
            await d.prepare("DELETE FROM chat_server_members WHERE server_id = ? AND role = 'owner'").run(sv.id);
            if (others) { await d.prepare('UPDATE chat_servers SET owner_subject = NULL WHERE id = ?').run(sv.id); add(retained, 'servers_without_owner', 1); }
            else {
                await d.prepare('DELETE FROM room_messages WHERE room_id IN (SELECT id FROM rooms WHERE server_id = ?)').run(sv.id);
                await d.prepare('DELETE FROM rooms WHERE server_id = ?').run(sv.id);
                await d.prepare('DELETE FROM chat_servers WHERE id = ?').run(sv.id);
                add(erased, 'servers', 1);
            }
        }
        await d.prepare('UPDATE chat_server_invites SET created_by_subject = NULL WHERE created_by_subject = ANY(@s)').run(p);
        for (const r of await d.prepare('SELECT id, assistant FROM rooms WHERE (owner_subject = ANY(@s) OR owner_id = ANY(@ids)) AND server_id IS NULL').all(p)) {
            clearOwners.push({ kind: 'room', id: String(r.id), owner: null });
            // A chat with Vibe is the person's alone (server/rooms/vibe.js): it goes with them even when someone else
            // has a row in it (staff may join any private room), and its canvases go with it (ON DELETE CASCADE).
            const others = Number(r.assistant) === 1 ? null : await d.prepare('SELECT 1 FROM room_members WHERE room_id = ? LIMIT 1').get(r.id);
            if (others) { await d.prepare('UPDATE rooms SET owner_subject = NULL WHERE id = ?').run(r.id); add(retained, 'rooms_without_owner', 1); }
            else {
                await d.prepare('DELETE FROM room_members WHERE room_id = ?').run(r.id);
                await d.prepare('DELETE FROM room_messages WHERE room_id = ?').run(r.id);
                // Its AI members go with it: their notes are the room's (a Vibe chat's Vibe, server/rooms/vibe.js).
                await d.prepare('DELETE FROM room_ai_members WHERE room_id = ?').run(r.id);
                await d.prepare('DELETE FROM room_ai_usage WHERE room_id = ?').run(r.id);
                await d.prepare('DELETE FROM rooms WHERE id = ?').run(r.id);
                add(erased, 'rooms', 1);
            }
        }
        for (const e of ERASE_AFTER_ROOMS) await del(e);
        if (ids.length) {
            for (const e of ERASE_CHANNEL) await del(e);
            await d.prepare(TOMBSTONE).run(p);
        }
        const n = await d.prepare('SELECT COUNT(*) AS n FROM moderation_actions WHERE actor_subject_id = ANY(@s) OR target_user_id = ANY(@ids) OR actor_user_id = ANY(@ids)').get(p);
        add(retained, 'moderation_actions', n.n);
        // Their archive opt-out and their verified relayed names stay: they keep what is left of them out of the public
        // archive, and their relayed lines read as their account (AI training off, AI notes as they set them). Erasing
        // either would put that back on show or into training.
        add(retained, 'archive_opt_out', Number((await d.prepare('SELECT COUNT(*) AS n FROM archive_opt_outs WHERE subject_id = ANY(@s)').get(p)).n));
        add(retained, 'relay_name_claims', Number((await d.prepare('SELECT COUNT(*) AS n FROM relay_name_claims WHERE subject_id = ANY(@s)').get(p)).n));
        // The servers and rooms that went or lost their owner: Media's binding to that owner ends with the erasure, so the
        // refs are queued in this transaction, and a Media that is down for it is sent them again until it takes them.
        await require('../web/server-views').queueOwnership(clearOwners, (sql, params) => d.prepare(sql).run(...params));
    });
    require('./help-notice').forget(ids);   // the lines and the open notice memory holds of them
    // Send them now (the retry timer and the next startup send what Media does not take).
    if (clearOwners.length) await require('../web/server-views').flushOwnershipOutbox().catch(() => false);
    return { erased, retained, ids };
}

// ── Events ─────────────────────────────────────────────────────

async function networkCall(path, body) {
    const auth = require('../net/service-auth');
    const config = require('../config');
    for (let attempt = 0; attempt < 2; attempt++) {
        const res = await fetch(`${config.networkInternalUrl}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(await auth.headers('openvibe.network')) }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
        if (res.status === 401 && attempt === 0) { auth.invalidate('openvibe.network'); continue; }
        return res;
    }
    return null;
}

/** One envelope → 'exported' | 'erased' | 'confirmed' | 'closed' | 'unchanged' | 'ignored:<why>'; throws to be redelivered. */
async function apply(ev, { send = networkCall, log = console, onErased = null } = {}) {
    if (!ev || !TOPICS.includes(ev.event_type)) return 'ignored:type';
    if (ev.source !== 'network') return 'ignored:source';
    const p = ev.payload && typeof ev.payload === 'object' ? ev.payload : {};
    const d = db.getDb();
    if (ev.event_type === 'network.account.export_requested') {
        if (!EXPORT_RE.test(String(p.export_id || '')) || !SUBJECT_RE.test(String(p.subject || ''))) return 'ignored:payload';
        const seen = await d.prepare('SELECT sent_at FROM account_data_events WHERE id = ?').get(p.export_id);
        if (seen && seen.sent_at) return 'unchanged';
        const part = await exportPart(d, p.subject);
        const res = await send(`/internal/account-exports/${p.export_id}/parts`, { subject: p.subject, ...part });
        if (!res) throw new Error('Network unreachable');
        const outcome = res.ok ? 'exported' : (res.status === 409 || res.status === 404 ? 'closed' : null);
        if (!outcome) throw new Error(`export part refused: ${res.status}`);
        await d.prepare(`INSERT INTO account_data_events (id, kind, subject, outcome, sent_at) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, subject = excluded.subject, outcome = excluded.outcome, sent_at = excluded.sent_at, applied_at = ov_now_iso()`)
            .run(p.export_id, 'export', p.subject, JSON.stringify({ result: outcome, files: part.files.length }), new Date().toISOString());
        return outcome;
    }
    if (!DELETION_RE.test(String(p.deletion_id || '')) || !SUBJECT_RE.test(String(p.subject || ''))) return 'ignored:payload';
    let rec = await d.prepare('SELECT * FROM account_data_events WHERE id = ?').get(p.deletion_id);
    let result = 'confirmed';
    if (!rec) {
        const subjects = [p.subject, ...(Array.isArray(p.aliases) ? p.aliases.filter((s) => SUBJECT_RE.test(String(s))) : [])];
        const { ids, ...counts } = await erase(d, subjects);
        await d.prepare('INSERT INTO account_data_events (id, kind, subject, outcome) VALUES (?, ?, ?, ?)').run(p.deletion_id, 'deletion', p.subject, JSON.stringify(counts));
        log.log(`[AccountData] deletion ${p.deletion_id}: ${JSON.stringify(counts)}`);
        // The element-state frames Chat keeps for a deck's reconnect name the channel: an erased channel's go now.
        for (const id of ids) require('./element-states').forgetChannel(id, { revisions: true });
        if (onErased) { try { onErased(subjects, ids); } catch { /* caches refill anyway */ } }
        rec = await d.prepare('SELECT * FROM account_data_events WHERE id = ?').get(p.deletion_id);
        result = 'erased';
    }
    if (rec.sent_at) return 'unchanged';
    const o = JSON.parse(rec.outcome || '{}');
    const res = await send(`/internal/account-deletions/${p.deletion_id}/confirmations`, { subject: p.subject, completed_at: rec.applied_at, erased: o.erased || {}, retained: o.retained || {} });
    if (!res) throw new Error('Network unreachable');
    if (!res.ok && res.status !== 404) throw new Error(`confirmation refused: ${res.status}`);
    await d.prepare('UPDATE account_data_events SET sent_at = ? WHERE id = ?').run(new Date().toISOString(), p.deletion_id);
    return result;
}

// The table is in migrations/0001_initial.sql; kept for callers.
function ensureSchema() {}

module.exports = { apply, exportPart, erase, ensureSchema, TOPICS, COVERAGE, STATEMENTS };
