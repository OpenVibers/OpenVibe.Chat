'use strict';
/**
 * Rows of the history that not every reader gets: who gets a row, and with `held: { why }` or without. What is held is
 * decided by global-standard.js (heldFor and the run guard). What is said in Global itself always meets it. A streamer's room
 * holds nothing unless its streamer turned Anti-Slur Nudge on (channel_moderation_settings.slur_filter_enabled; the owner,
 * 2026-12-29: "make this the per streamer setting not applied everywhere"), and never the streamer's or their moderators' own
 * lines. A line of a room that holds nothing is not held where Global shows that room either: its row says so, held = 'ok'.
 * Only what no streamer can allow (moderation-utils neverAllowed) is held in every room.
 *
 * Such a row is saved with is_deleted = 1 and `held` set, so every reader of chat_messages leaves it out without knowing
 * about it. `release` puts it back: held = 'ok' (an admin: everywhere) or 'room' (a room's moderator: in that room;
 * 'room-sender' when it was held for who said it, which its words do not tell Global again).
 */
const db = require('../db/database');
const ctx = require('../live-context');
const permissions = require('../auth/permissions');
const standard = require('./global-standard');
const { hateful, hatefulExcept, neverAllowed } = require('./moderation-utils');

const WHY = Object.freeze({ word: 'racist or hateful words', name: 'the name it was said under', sender: 'they kept trying' });
// What people write; a service's own lines are not judged.
const WRITTEN = new Set(['chat', 'donation', 'command', 'tts', 'clip', 'channel-sound', 'soundboard']);
const HELD = db.heldSql('cm.');
const IN_GLOBAL = 'cm.is_global = 1 AND cm.stream_id IS NULL AND cm.channel_user_id IS NULL';
const HELD_NOW = (held) => !!held && !['ok', 'room', 'room-sender'].includes(held);
const MAX = 200;
const isAdmin = (user) => permissions.isAdmin(user) || permissions.isOwner(user);

/** Does this person moderate the room of this streamer (by the streamer's user id)? */
async function moderates(user, channelUserId) {
    if (!user || !user.id || !channelUserId) return false;
    if (isAdmin(user) || Number(user.id) === Number(channelUserId) || permissions.can(user, 'staff.moderation.chat')) return true;
    const channel = await ctx.getChannelByUserId(channelUserId);
    return !!channel && await permissions.isChannelMod(user, channel.id);
}
/**
 * This streamer's Anti-Slur Nudge: null when nothing is held in their room (off, or its built-in list is off), else the
 * built-in categories they switched off; undefined when that is not known (no such streamer here yet, a failed read): the room
 * then holds nothing, and nothing is let through for good either, so Global judges the words as ever.
 */
async function nudgeOf(channelUserId) {
    if (!channelUserId) return undefined;
    try {
        const channel = await ctx.getChannelByUserId(channelUserId);
        const s = channel ? await ctx.getChannelModerationSettings(channel.id) : null;
        if (!s) return undefined;
        if (!Number(s.slur_filter_enabled) || Number(s.slur_filter_use_builtin ?? 1) === 0 || Number(s.automod_off)) return null;
        let off = [];
        try { off = JSON.parse(s.slur_filter_disabled_categories || '[]') || []; } catch { /* none */ }
        return Array.isArray(off) ? off : [];
    } catch { return undefined; }
}
/** Does nothing hold these words, said in this streamer's room: there, or where Global shows the room? */
async function roomIsFree(channelUserId, text) {
    if (neverAllowed(text)) return false;
    const off = await nudgeOf(channelUserId);
    return off === null || (!!off && off.length > 0 && hateful(text) && !hatefulExcept(text, off));
}
/** Does this streamer's room hold a line with these words by this person? */
const roomHolds = async (channelUserId, user, text) => neverAllowed(text) || (!!await nudgeOf(channelUserId) && !await roomIsFree(channelUserId, text) && !await moderates(user, channelUserId));

/** For a save nobody judged on the way (a relayed line, a sound, a tip's words): { why, hide } or null. */
async function judge({ message, message_type, username, user_id, stream_id, channelUserId }) {
    if (!WRITTEN.has(message_type || 'chat')) return null;
    const why = standard.heldFor({ message, username }), inRoom = !!(stream_id || channelUserId);
    if (inRoom && await roomIsFree(channelUserId, message)) return standard.wantsMark({ message, username }) ? { why: 'ok', hide: false } : null;
    if (!why) return null;
    if (!inRoom) return { why, hide: true };
    const user = user_id ? await ctx.getUserById(user_id).catch(() => null) : null;
    return { why, hide: await roomHolds(channelUserId, user, message) };
}

/** Whose request this is: { user, admin, user_id, anon_id }. A guest is the number their address has already (never a new one). */
function readerOf(user, ip) {
    if (user && user.id) return { user, admin: isAdmin(user), user_id: Number(user.id), anon_id: null };
    let anon = null;
    try { anon = ip ? ctx.peekAnon(require('./chat-server').normalizeIp(ip)) : null; } catch { anon = null; }
    return { user: null, admin: false, user_id: null, anon_id: anon && anon.num ? `anon${anon.num}` : null };
}
const known = (reader) => !!reader && !!(reader.admin || reader.user_id || reader.anon_id);
const wrote = (reader, line) => (reader.user_id ? Number(line.user_id) === reader.user_id
    : !!reader.anon_id && !line.user_id && require('./history-store').guestOf(line) === reader.anon_id);

/** The held rows of a room this reader may see, in the stretch of ids an answer covers; and none of them called deleted. */
async function heldRows(out, reader, all, { room, args: roomArgs = [], before = null, afterId = null }) {
    const store = require('./history-store'), who = [], whoArgs = [];
    if (!all) { who.push(reader.user_id ? 'cm.user_id = ?' : 'cm.user_id IS NULL AND cm.anon_id = ?'); whoArgs.push(reader.user_id || reader.anon_id); }
    const base = [HELD, room, ...who], baseArgs = [...roomArgs, ...whoArgs];
    const where = [...base], args = [...baseArgs], ids = out.messages.map((m) => Number(m.id));
    if (afterId != null) {
        where.push('cm.id > ?'); args.push(Number(afterId) || 0);
        if (out.complete === false && ids.length) { where.push('cm.id <= ?'); args.push(Math.max(...ids)); }
    } else {
        if (before) { where.push('cm.id < ?'); args.push(Number(before)); }
        if (out.more && ids.length) { where.push('cm.id >= ?'); args.push(Math.min(...ids)); }
    }
    const rows = await store.heldTyped(where.join(' AND '), args, MAX);
    if (Array.isArray(out.deleted_ids) && out.deleted_ids.length) {
        const mine = new Set((await store.heldTyped([...base, 'cm.id = ANY(?)'].join(' AND '), [...baseArgs, out.deleted_ids.map(Number)], out.deleted_ids.length)).map((r) => Number(r.id)));
        if (mine.size) out.deleted_ids = out.deleted_ids.filter((x) => !mine.has(Number(x)));
    }
    return rows.map((r) => ({ ...r, is_deleted: 0 }));   // there, for this reader
}
const merge = (rows, more, up) => (more.length ? rows.concat(more).sort((a, b) => (up ? a.id - b.id : b.id - a.id)) : rows);

/**
 * An answer of Global's history ({ messages, more | complete, deleted_ids? }) for this reader → { messages, marks, own }:
 * marks = id → why, for an admin; own = some line is there for this reader only.
 */
async function forReader(out, reader, { before = null, afterId = null, channelUsername = '' } = {}) {
    const { shown, held } = standard.sift(out.messages), marks = new Map();
    let own = false;
    if (!known(reader)) return { messages: shown, marks, own };
    const keep = new Set(shown);
    for (const [row, why] of held) {
        if (reader.admin) { keep.add(row); marks.set(Number(row.id), why); } else if (wrote(reader, row)) { keep.add(row); own = true; }
    }
    let messages = out.messages.filter((r) => keep.has(r));
    if (!channelUsername) {
        // Said in Global itself, and in a streamer's room that holds it too: Global shows every room's lines.
        const rows = await heldRows(out, reader, reader.admin, { room: `(${IN_GLOBAL} OR cm.channel_user_id IS NOT NULL)`, before, afterId });
        for (const r of rows) if (reader.admin) marks.set(Number(r.id), r.held);
        if (rows.length) own = true;
        messages = merge(messages, rows, afterId != null);
    }
    return { messages, marks, own };
}

/** The same for a streamer's room, whose own history holds nothing back by itself. `up`: the answer is oldest first. */
async function forRoom(out, reader, channelUserId, { before = null, afterId = null, up = afterId != null } = {}) {
    const marks = new Map();
    if (!known(reader) || !channelUserId) return { messages: out.messages, marks, own: false };
    const all = await moderates(reader.user, channelUserId);
    const rows = await heldRows(out, reader, all, { room: 'cm.channel_user_id = ?', args: [Number(channelUserId)], before, afterId });
    if (all) for (const r of rows) marks.set(Number(r.id), r.held);
    return { messages: merge(out.messages, rows, up), marks, own: rows.length > 0 };
}

/** Global's rows without a quote that Global would hold back itself: a reply said in a room that shows the line it answers. */
function withoutHeldQuotes(rows) {
    for (const r of rows) if (r && r.reply_to && standard.heldFor({ message: r.reply_to.message, username: r.reply_to.username, held: r.reply_to.held })) delete r.reply_to;
    return rows;
}

/** After publicRows (which takes the raw column away): what who moderates is told about a held line. */
function stamp(rows, marks) {
    for (const r of rows) { if (marks && marks.has(Number(r.id))) r.held = { why: marks.get(Number(r.id)) }; else delete r.held; }
    return rows;
}

/** Lines that a later one turned into a slur, or that were edited into one: held from now on. */
async function hold(ids, why) {
    const list = (ids || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0);
    if (!list.length) return;
    await db.holdLines(list, why);
    require('./history-store').invalidate();
}

/** May this person let this held line through or take it away? A room's line: who moderates the room. Global's: an admin. */
const mayDecide = async (user, row) => isAdmin(user) || (!!row.channel_user_id && await moderates(user, row.channel_user_id));

/** Somebody who may lets a held line through → { row (as history gives it), everywhere }, or null when it is not held. */
async function release(row, by) {
    const everywhere = isAdmin(by), was = row.held;
    if (row.is_deleted && !db.isHeldRow(row)) return null;   // deleted by somebody
    if (!row.is_deleted && (!everywhere || was === 'ok' || !standard.heldFor(row))) return null;   // a room's own line that only Global holds
    if (!await db.releaseHeldLine(row.id, everywhere ? 'ok' : was === 'sender' ? 'room-sender' : 'room', row)) return null;   // deleted, edited or let through meanwhile
    require('./history-store').invalidate();
    try {
        await db.logModerationAction({ scope_type: row.stream_id ? 'stream' : 'site', scope_id: row.stream_id || undefined, actor_user_id: by && by.id, target_user_id: row.user_id || undefined,
            action_type: 'held_line_shown', details: { message_id: Number(row.id) } });
    } catch { /* the log is not the release */ }
    return { row: await require('./history-store').globalRow(row.id), everywhere, wasGone: !!Number(row.is_deleted) };
}

module.exports = { WHY, WRITTEN, HELD_NOW, withoutHeldQuotes, moderates, roomHolds, roomIsFree, judge, readerOf, forReader, forRoom, stamp, hold, mayDecide, release };
