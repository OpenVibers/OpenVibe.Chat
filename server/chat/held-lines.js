'use strict';
/**
 * Lines that are held back (the owner, 2026-12-26: "automod: clean up racism and bad stuff, shadow hide the messages"), as
 * each reader may see them:
 *   its writer      the line as they said it, there again after a reload, with nothing that says it is held;
 *   who moderates   in a streamer's room the streamer, their moderators and our staff, in the global room admins: every
 *                   held line, with `held: { why }` (word, name, sender), drawn in red with "Show to everyone" and "Delete";
 *   anybody else    nothing: not live, not in a history, a replay or a search, not read aloud, not told to other services.
 *
 * What is held is decided by global-standard.js (heldFor and the run guard). The global room holds always. A streamer's
 * room holds unless its streamer turned automod off (channel_moderation_settings.automod_off), and never what the streamer
 * or their moderators say there themselves; the global room still holds that, for its own readers.
 *
 * A held line is saved with is_deleted = 1 and `held` set, so every reader of chat_messages leaves it out without knowing
 * about it. `release` puts it back: held = 'ok' (an admin: everywhere) or 'room' (a room's
 * moderator: in that room; 'room-sender' when it was held for who said it, which its words do not tell Global again).
 */
const db = require('../db/database');
const ctx = require('../live-context');
const permissions = require('../auth/permissions');
const standard = require('./global-standard');

const WHY = Object.freeze({ word: 'racist or hateful words', name: 'the name it was said under', sender: 'they kept trying' });
// What people write; a service's own lines are not judged.
const WRITTEN = new Set(['chat', 'donation', 'command', 'tts', 'clip', 'channel-sound', 'soundboard']);
const HELD = "cm.is_deleted = 1 AND cm.held IS NOT NULL AND cm.held NOT IN ('ok', 'room', 'room-sender')";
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
/** Is automod on in this streamer's room? On unless they turned it off; a failed read counts as on. */
async function automodOn(channelUserId) {
    try {
        const channel = await ctx.getChannelByUserId(channelUserId);
        return !channel || !Number((await ctx.getChannelModerationSettings(channel.id)).automod_off);
    } catch { return true; }
}
/** Does this streamer's room hold a line by this person? */
const roomHolds = async (channelUserId, user) => !!channelUserId && await automodOn(channelUserId) && !await moderates(user, channelUserId);

/** For a save nobody judged on the way (a relayed line, a sound, a tip's words): { why, hide } or null. */
async function judge({ message, message_type, username, user_id, stream_id, channelUserId }) {
    if (!WRITTEN.has(message_type || 'chat')) return null;
    const why = standard.heldFor({ message, username });
    if (!why) return null;
    if (!stream_id && !channelUserId) return { why, hide: true };
    const user = user_id ? await ctx.getUserById(user_id).catch(() => null) : null;
    return { why, hide: await roomHolds(channelUserId, user) };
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
    for (const r of rows) if (r && r.reply_to && standard.heldFor({ message: r.reply_to.message, username: r.reply_to.username })) delete r.reply_to;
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
    if (row.is_deleted && !HELD_NOW(was)) return null;
    if (!row.is_deleted && (!everywhere || was === 'ok' || !standard.heldFor(row))) return null;   // a room's own line that only Global holds
    await db.releaseHeldLine(row.id, everywhere ? 'ok' : was === 'sender' ? 'room-sender' : 'room');
    require('./history-store').invalidate();
    try {
        await db.logModerationAction({ scope_type: row.stream_id ? 'stream' : 'site', scope_id: row.stream_id || undefined, actor_user_id: by && by.id, target_user_id: row.user_id || undefined,
            action_type: 'held_line_shown', details: { message_id: Number(row.id) } });
    } catch { /* the log is not the release */ }
    return { row: await require('./history-store').globalRow(row.id), everywhere, wasGone: !!Number(row.is_deleted) };
}

module.exports = { WHY, WRITTEN, HELD_NOW, withoutHeldQuotes, moderates, automodOn, roomHolds, judge, readerOf, forReader, forRoom, stamp, hold, mayDecide, release };
