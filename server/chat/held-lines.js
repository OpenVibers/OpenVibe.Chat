'use strict';
/**
 * Lines a room holds back: who gets such a row, and with `held: { why }` or without.
 *
 * A streamer who turned Anti-Slur Nudge on (channel_moderation_settings.slur_filter_enabled) has lines with such words held in
 * their room (the owner, 2026-12-29: "make this the per streamer setting", "thats how slur nudge should work instead of having
 * the pop up"): the built-in words without the categories they switched off, their own words and patterns. The streamer and
 * whoever moderates there have the line in red, with Show and Delete; nobody is told anything; their own lines are not judged.
 * A line held in its room is held where Global shows the room. No other room holds anything, Global neither: only what nobody
 * may say anywhere (moderation-utils neverAllowed) is held in every one.
 *
 * What a streamer's room keeps back is the streamer's (the owner, 12-31: "the show button type shit should be per streamer not
 * admin level shit"): only they and their channel's moderators have such a line in red, in the room and where Global shows it,
 * and only they may let it through. OpenVibe's admins decide the lines said in Global itself, and keep their bans and deletes
 * everywhere. What nobody may say anywhere stays out of a room whoever moderates it: nobody there has it in red or may show it.
 *
 * Such a row is saved with is_deleted = 1 and `held` set, so every reader of chat_messages leaves it out without knowing
 * about it. `release` puts it back (held = 'ok').
 */
const db = require('../db/database');
const ctx = require('../live-context');
const permissions = require('../auth/permissions');
const standard = require('./global-standard');
const words = require('./moderation-utils');

const WHY = Object.freeze({ word: 'Anti-Slur Nudge', name: 'Anti-Slur Nudge, for the name it was said under', sender: 'Anti-Slur Nudge, they kept trying',
    // A linked person banned or timed out in this room, writing from Twitch, Kick or YouTube (linked-acts.js).
    banned: 'banned or timed out here' });
// What people write; a service's own lines are not judged.
const WRITTEN = new Set(['chat', 'donation', 'command', 'tts', 'clip', 'channel-sound', 'soundboard']);
const HELD = db.heldSql('cm.');
const IN_GLOBAL = 'cm.is_global = 1 AND cm.stream_id IS NULL AND cm.channel_user_id IS NULL';
const MAX = 200;
const isAdmin = (user) => permissions.isAdmin(user) || permissions.isOwner(user);
const saidInGlobal = (m) => !m.stream_id && !m.channel_user_id;

/** Is this person the streamer of this room (by the streamer's user id) or a moderator of their channel? Not by being staff. */
async function moderates(user, channelUserId) {
    if (!user || !user.id || !channelUserId) return false;
    if (Number(user.id) === Number(channelUserId)) return true;
    const channel = await ctx.getChannelByUserId(channelUserId);
    return !!channel && await permissions.isChannelMod(user, channel.id);
}
/**
 * The words this streamer's room holds: a check (text) → boolean, or null when it holds none (Anti-Slur Nudge off, a room whose
 * streamer is not known here yet, a failed read).
 */
async function roomWords(channelUserId) {
    if (!channelUserId) return null;
    try {
        const channel = await ctx.getChannelByUserId(channelUserId);
        const s = channel ? await ctx.getChannelModerationSettings(channel.id) : null;
        if (!s || !Number(s.slur_filter_enabled) || Number(s.automod_off)) return null;
        const builtin = Number(s.slur_filter_use_builtin ?? 1) !== 0, terms = words.parseSlurFilterTerms(s.slur_filter_terms), patterns = words.parseRegexLines(s.slur_filter_regexes);
        let off = [];
        try { off = JSON.parse(s.slur_filter_disabled_categories || '[]'); } catch { /* none */ }
        if (!Array.isArray(off)) off = [];
        return (text) => !!text && ((builtin && words.hatefulExcept(text, off)) || (terms.length > 0 && words.containsConfiguredSlur(text, terms)) || (patterns.length > 0 && words.containsRegexSlur(text, patterns)));
    } catch { return null; }
}
/** Words nobody may say anywhere, in this line or the name it was said under: a legal removal, not a room's choice. */
const never = (m) => !!m && !!standard.heldFor({ message: m.message, username: m.username, display_name: m.display_name });
/** The same for this person: null for the streamer and whoever moderates there. */
async function wordsOf(channelUserId, user) {
    const hits = await roomWords(channelUserId);
    return hits && !await moderates(user, channelUserId) ? hits : null;
}
/** Why this line by this person is held in this room, or null. `channelUserId`: the room's streamer; none in Global itself. */
async function whyHeld(channelUserId, { message, username = null, display_name = null }, user = null) {
    const never = standard.heldFor({ message, username, display_name });
    if (never) return never;
    const hits = await wordsOf(channelUserId, user);
    return !hits ? null : hits(message) ? 'word' : hits(username) || hits(display_name) ? 'name' : null;
}

/** For a save nobody judged on the way (a relayed line, a sound, a tip's words): { why, hide } or null. */
async function judge({ message, message_type, username, user_id, channelUserId }) {
    if (!WRITTEN.has(message_type || 'chat')) return null;
    const why = await whyHeld(channelUserId, { message, username }, user_id ? await ctx.getUserById(user_id).catch(() => null) : null);
    return why ? { why, hide: true } : null;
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
        if (reader.admin && saidInGlobal(row)) { keep.add(row); marks.set(Number(row.id), why); } else if (wrote(reader, row)) { keep.add(row); own = true; }
    }
    let messages = out.messages.filter((r) => keep.has(r));
    if (!channelUsername) {
        // Global shows every room's lines, so what a room holds is held here as well: an admin has Global's own in red, and
        // of a streamer's room only what they wrote themselves, as anybody has.
        const rows = reader.admin ? await heldRows(out, reader, true, { room: IN_GLOBAL, before, afterId }) : [];
        for (const r of rows) marks.set(Number(r.id), r.held);
        const mine = await heldRows(out, reader, false, { room: reader.admin ? 'cm.channel_user_id IS NOT NULL' : `(${IN_GLOBAL} OR cm.channel_user_id IS NOT NULL)`, before, afterId });
        if (rows.length || mine.length) own = true;
        messages = merge(messages, rows.concat(mine), afterId != null);
    }
    return { messages, marks, own };
}

/** The same for a streamer's room, whose own history holds nothing back by itself. `up`: the answer is oldest first. */
async function forRoom(out, reader, channelUserId, { before = null, afterId = null, up = afterId != null } = {}) {
    const marks = new Map();
    if (!known(reader) || !channelUserId) return { messages: out.messages, marks, own: false };
    const all = await moderates(reader.user, channelUserId);
    const rows = (await heldRows(out, reader, all, { room: 'cm.channel_user_id = ?', args: [Number(channelUserId)], before, afterId }))
        .filter((r) => !all || !never(r) || wrote(reader, r));
    if (all) for (const r of rows) if (!never(r)) marks.set(Number(r.id), r.held);
    return { messages: merge(out.messages, rows, up), marks, own: rows.length > 0 };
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

/**
 * May this person let this held line through or take it away? A room's line: its streamer and their channel's moderators, not
 * for what nobody may say. Global's own: an admin.
 */
const mayDecide = async (user, row) => (row.channel_user_id ? !never(row) && await moderates(user, row.channel_user_id) : !row.stream_id && isAdmin(user));

/** Somebody who may lets a held line through → { row (as history gives it) }, or null when it is not held. */
async function release(row, by) {
    if (!db.isHeldRow(row) || !await db.releaseHeldLine(row.id, 'ok', row)) return null;   // deleted, edited or let through meanwhile
    require('./history-store').invalidate();
    try {
        await db.logModerationAction({ scope_type: row.stream_id ? 'stream' : 'site', scope_id: row.stream_id || undefined, actor_user_id: by && by.id, target_user_id: row.user_id || undefined,
            action_type: 'held_line_shown', details: { message_id: Number(row.id) } });
    } catch { /* the log is not the release */ }
    return { row: await require('./history-store').globalRow(row.id) };
}

module.exports = { WHY, WRITTEN, moderates, never, wordsOf, whyHeld, judge, readerOf, forReader, forRoom, stamp, hold, mayDecide, release };
