'use strict';
const db = require('../db/database');
const linkCards = require('./link-cards');
const linkPreviews = require('./link-previews');
const wordFilter = require('./word-filter');
const outbox = require('../events/service-outbox');
const history = require('./history-store');
const globalStandard = require('./global-standard');
const { containsCoreSlur } = require('./moderation-utils');
const permissions = require('../auth/permissions');
const WINDOW_MS = 24 * 60 * 60 * 1000;
// pg_advisory_xact_lock(EDIT_LOCK, author): one author's edits one at a time, so two edits of one run of short lines
// cannot each pass on the other's old words.
const EDIT_LOCK = 71_440_217;
// The author's lines read on each side of the edited one: far more than any run that spells a slur needs.
const RUN_REACH = 48;
const RUN_COLUMNS = 'id, user_id, anon_id, username, message, message_type, is_global, stream_id, channel_user_id, timestamp';
/**
 * What the edit does to Global's feed, as the feed's own filter (global-standard filterFeed) decides it for the author's
 * lines around this one: shown = Global may show the edited line; retract = the author's other lines Global showed until
 * now and no longer does (a slur spelled across short lines that this edit completes, as the run guard retracts them).
 */
async function globalEffect(id, userId, message) {
    const before = await db.all(`SELECT ${RUN_COLUMNS} FROM chat_messages WHERE user_id = ? AND id < ? AND is_deleted = 0 AND message_type = 'chat' ORDER BY id DESC LIMIT ${RUN_REACH}`, [userId, id]);
    const after = await db.all(`SELECT ${RUN_COLUMNS} FROM chat_messages WHERE user_id = ? AND id >= ? AND is_deleted = 0 AND message_type = 'chat' ORDER BY id ASC LIMIT ${RUN_REACH + 1}`, [userId, id]);
    if (!after.length || Number(after[0].id) !== id) return null;   // deleted while the edit waited
    const rows = [...before.reverse(), ...after];
    const kept = (list) => new Set(globalStandard.filterFeed(list).map((r) => Number(r.id)));
    const was = kept(rows);
    const now = kept(rows.map((r) => (Number(r.id) === id ? { ...r, message } : r)));
    return { shown: now.has(id), retract: [...was].filter((x) => x !== id && !now.has(x)) };
}
const millis = (value) => Date.parse(String(value || '').includes('T') ? value : `${String(value || '').replace(' ', 'T')}Z`);
function error(status, message) { const e = new Error(message); e.status = status; return e; }
async function edit(id, user, text, { now = Date.now() } = {}) {
    const row = await db.get('SELECT * FROM chat_messages WHERE id = ?', [id]);
    if (!row || row.is_deleted || row.message_type !== 'chat' || require('./expiry').expired(row.auto_delete_at, now)) throw error(404, 'No such message');
    if (!user || Number(row.user_id) !== Number(user.id)) throw error(403, 'Only the author can edit this');
    if (!Number.isFinite(millis(row.timestamp)) || now - millis(row.timestamp) > WINDOW_MS) throw error(403, 'Messages can be edited for 24 hours');
    const body = String(text || '').replace(/\r\n/g, '\n').trim();
    if (!body || body.length > 6000) throw error(422, 'Write a message of at most 6000 characters');
    const filtered = wordFilter.check(body);
    const message = filtered.safe ? body : filtered.filtered;
    const isFiltered = filtered.safe ? 0 : 1;
    if (wordFilter.isSpam(message)) throw error(422, 'Message blocked: detected as spam');
    // An edit meets the same Global standard a new line does (global-standard.js). A line said in Global itself is
    // refused as chat-server _chatRulesBlock refuses it at send (staff bypass alike). A line mirrored from a stream or
    // channel room keeps its room's own rules and is saved; `global_shown` says whether Global may still show it, as
    // the live mirror's run guard and the history's filterFeed decide for the same words.
    const mirrored = !!(row.stream_id || row.channel_user_id) && !row.is_global;
    const bypass = permissions.can(user, 'staff.moderation.bypass');
    if (!mirrored && !bypass) {
        if (globalStandard.isWall(message)) throw error(422, 'That edit was not saved: global chat does not allow walls of symbols or one thing repeated. Say it in words.');
        if (containsCoreSlur(message, [])) throw error(422, 'That edit was not saved: global chat does not allow slurs. Try different words.');
    }
    let globalShown = false, globalRetract = [];
    const { card, pending } = await linkCards.forSend(message);
    const editedAt = new Date(now).toISOString();
    const mentions = require('./references').keep(row.mentions, message);
    await db.tx(async () => {
        // Checked again inside the write, under the author's lock: the lines around this one are as they are now.
        await db.get('SELECT pg_advisory_xact_lock(?, hashtext(?)) AS locked', [EDIT_LOCK, String(row.user_id)]);
        const effect = await globalEffect(Number(id), Number(row.user_id), message);
        if (!effect) throw error(404, 'No such message');
        ({ shown: globalShown, retract: globalRetract } = effect);
        if (!mirrored && !bypass && (!globalShown || globalRetract.length)) throw error(422, 'That edit was not saved: global chat does not allow slurs. Try different words.');
        const changed = await db.run(`UPDATE chat_messages SET edit_history = edit_history || jsonb_build_array(jsonb_build_object('message', message, 'mentions', mentions, 'edited_at', COALESCE(edited_at, timestamp))), message = ?, card = ?, edited_at = ?, mentions = ?::jsonb, is_filtered = ? WHERE id = ? AND is_deleted = 0`, [message, linkCards.toJson(card), editedAt, mentions.length ? JSON.stringify(mentions) : null, isFiltered, id]);
        if (!changed.changes) throw error(404, 'No such message');
        await linkPreviews.replaceForEdit('chat', id);
        await outbox.emit({ event_type: 'chat.message.edited', visibility: 'public', actorSubject: row.subject_id || await db.subjectFor(user.id), subject: { type: 'chat_message', id: String(id) }, payload: { message_id: Number(id), room: row.stream_id || row.channel_user_id ? { type: 'channel', channel_user_id: row.channel_user_id || null, stream_id: row.stream_id || null } : { type: 'global' }, user_subject: row.subject_id || await db.subjectFor(user.id), text: message.slice(0, 2000), edited_at: editedAt, card: card || null } });
    });
    history.invalidate();
    if (pending) linkCards.fillLater('chat_messages', Number(id), pending, message);
    linkPreviews.schedule({ scope: 'chat', messageId: Number(id), text: message, onReady: async (embeds) => {
        const server = require('./chat-server');
        const frame = { type: 'chat_embeds', id: Number(id), embeds };
        if (row.stream_id || row.channel_user_id) await server.broadcastToChannelRoom(row.channel_user_id, row.stream_id, frame);
        if (globalShown) await server.broadcastGlobal(frame);
    } });
    const ref = require('./reply-ref').display(row.reply_ref);
    return { id: Number(id), message, mentions, ...(ref ? { reply_to: ref } : {}), ...(row.channel_user_id && isFiltered ? { filtered: true } : {}), edited_at: editedAt, card, stream_id: row.stream_id || null, channel_user_id: row.channel_user_id || null, is_global: !!row.is_global, timestamp: row.timestamp, user_id: row.user_id, global_shown: globalShown, global_retract: globalRetract };
}
module.exports = { edit, WINDOW_MS };
