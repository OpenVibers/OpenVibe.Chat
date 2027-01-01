'use strict';
/**
 * "Hide what messages say" (the owner, 01-01: a streamer's list of direct messages showed every last line on the
 * stream). A person's choice in Chat settings, under Direct messages:
 *
 *   live    while I am live (the default: no row)
 *   always  every time
 *   never   never
 *
 * While it covers, a conversation list carries no last line at all: dm.getConversations leaves it out on the server,
 * so it is in no page, no JSON and no frame made from that list (the Dock, Live's messenger, the Chat pages). The
 * row keeps its name, picture, time and unread count and says "New message" when something is unread.
 *
 * A conversation opens covered too: no message is read for its page, its JSON or its socket frames (the writer's name
 * and "Show this conversation"). Shown, it stays shown until the cover ends, the person covers it again, or that
 * conversation goes five minutes unread (each on its own time; kept in this process only: a restart covers it again,
 * never the other way).
 *
 * Live means live on OpenVibe: Chat's copy of Live's streams (ctx_streams, kept by server/live-context.js), at most two
 * seconds old and read on every list, so a page that polls its list covers within its next poll without a reload; or live on Twitch, Kick or
 * YouTube with a linked account (live-context.liveElsewhere: Live's GET /internal/live-now, kept a minute). It stays
 * covered for five minutes after the stream ends (ctx_streams.ended_at, or the last time this process saw the person
 * live), so a short cut of the stream uncovers nothing.
 *
 * Kept in Chat (migration 0176) because the Network module chat.dm_settings has no field for it yet.
 */
const db = require('../db/database');

const MODES = ['live', 'always', 'never'];
const AFTER_MS = 5 * 60_000;
const seenLive = new Map();   // user id -> the last time (ms) a read found them live
const shown = new Map();      // user id -> Map(conversation id -> last read at, ms): the conversations they chose to show while covered
const told = new Set();       // people told "You're live, so messages are covered." in this stream

const msOf = (s) => { if (!s) return NaN; const t = String(s); return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : `${t.replace(' ', 'T')}Z`); };

/** The person's choice: 'live' when they never chose or it cannot be read (the default, which still covers). */
async function modeOf(userId) {
    const id = Number(userId) || 0;
    if (!(id > 0)) return 'live';
    const row = await db.get('SELECT mode FROM dm_cover_settings WHERE user_id = ?', [id]).catch(() => null);
    return row && MODES.includes(row.mode) ? row.mode : 'live';
}

async function setMode(userId, mode) {
    const id = Number(userId) || 0;
    if (!(id > 0) || !MODES.includes(mode)) return false;
    await db.run(`INSERT INTO dm_cover_settings (user_id, mode) VALUES (?, ?)
                  ON CONFLICT (user_id) DO UPDATE SET mode = EXCLUDED.mode, updated_at = ov_now()`, [id, mode]);
    return true;
}

/** Live on OpenVibe now, or within five minutes of the end. */
async function liveOn(userId, now = Date.now()) {
    const id = Number(userId) || 0;
    if (!(id > 0)) return false;
    const read = () => db.all('SELECT is_live, ended_at FROM ctx_streams WHERE user_id = ? ORDER BY id DESC LIMIT 5', [id]).catch(() => []);
    let rows = await read();
    // Not live as far as Chat knows: Live is asked first (at most every two seconds for everybody), so a stream that began
    // a moment ago covers at once and not after Chat's next pass.
    if (!rows.some((r) => Number(r.is_live) === 1)) { await require('../live-context').freshActive().catch(() => {}); rows = await read(); }
    const elsewhere = () => require('../live-context').liveElsewhere(id, now).catch(() => false);
    if (rows.some((r) => Number(r.is_live) === 1) || await elsewhere()) { seenLive.set(id, now); return true; }
    const ended = Math.max(seenLive.get(id) || 0, ...rows.map((r) => msOf(r.ended_at)).filter(Number.isFinite));
    if (now - ended < AFTER_MS) return true;
    seenLive.delete(id);
    return false;
}

/** Whether this person's lists are covered now, and why: { on, mode, live }. */
async function stateOf(userId) {
    const mode = await modeOf(userId);
    if (mode === 'never') return { on: false, mode, live: false };
    const live = mode === 'live' ? await liveOn(userId) : false;
    const on = mode === 'always' || live;
    if (!on) { shown.delete(Number(userId)); told.delete(Number(userId)); }
    return { on, mode, live };
}

/** Whether this conversation is covered for this reader now: covering, and not shown by them. */
async function coveredFor(userId, conversationId, now = Date.now()) {
    if (!(await stateOf(userId)).on) return false;
    const id = Number(userId), conv = Number(conversationId), s = shown.get(id);
    const at = s && s.get(conv);
    if (at === undefined) return true;
    // This conversation not read for five minutes: the stream may have ended and started again unseen, so it covers
    // again. Each shown conversation keeps its own time: reading another one (covered or shown) does not extend it.
    if (now - at > AFTER_MS) { s.delete(conv); if (!s.size) shown.delete(id); return true; }
    s.set(conv, now);
    return false;
}

/** "Show this conversation" (on) or cover it again (off). */
function setShown(userId, conversationId, on, now = Date.now()) {
    const id = Number(userId), s = shown.get(id) || new Map();
    if (on) s.set(Number(conversationId), now); else s.delete(Number(conversationId));
    if (s.size) shown.set(id, s); else shown.delete(id);
}

/** True once per stream: the list says "You're live, so messages are covered." the first time it covers for a stream. */
function tellOnce(userId, state) {
    if (!state || !state.live || told.has(Number(userId))) return false;
    told.add(Number(userId));
    return true;
}

/** What a conversation row says under its name: the last line, or while covered "New message" or nothing. */
function previewOf(c, max = 120) {
    if (c.covered) return !c.last_message_at ? 'No messages yet' : Number(c.unread_count) > 0 ? 'New message' : '';
    return c.last_message ? String(c.last_message).slice(0, max) : 'No messages yet';
}

module.exports = { MODES, AFTER_MS, modeOf, setMode, liveOn, stateOf, coveredFor, setShown, tellOnce, previewOf, _seenLive: seenLive, _shown: shown };
