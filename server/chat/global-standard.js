'use strict';
/**
 * What OpenVibe's own global room shows: the openvibe.chat front page, /global and the global feed on every site, where
 * every stream's and channel's chat is mirrored (chat-server forwardToGlobal / forwardToGlobalByChannel). A stream or
 * channel room keeps its streamer's own rules; the global room has OpenVibe's: no core slur (moderation-utils), which
 * global chat already refuses at send time one line at a time.
 *
 * 2026-10-24: a viewer flooded goosely's offline channel with 600–1,378-character walls of block characters, then spelled
 * a slur one letter per line; all of it showed on openvibe.chat's front page. So here:
 *   - a core slur spelled across one sender's short lines (each at most SHORT visible characters, at most RUN_MS
 *     apart) hides the whole run;
 *   - a mirrored line (from a stream or channel room) is not shown when it is a wall or has no letter, digit or emoji at
 *     all (".", ",", "%%%%").
 * The same viewer came back that afternoon with "[8][8][8]…" walls (a digit in every three characters passed the
 * letters-or-digits share) and with walls typed in the global room itself, which only refused slurs. So a wall is now
 * long and either mostly not letters or digits, or one short piece repeated (it compresses to almost nothing), and the
 * global room refuses walls at send time (chat-server _chatRulesBlock) and hides any already there.
 * Mirrored lines stay in their own room. The front page and the global history filter rows (filterFeed); the live mirror
 * asks a run guard per line (createRunGuard).
 *
 * Why a line is held (`heldFor`): 'word' (what it says), 'name' (what its writer is called), 'sender' (three such lines
 * within ten minutes, for an hour). chat_messages.held keeps what the words alone do not tell. Who gets a held row is
 * server/chat/held-lines.js; a wall is left out for everybody.
 */
const zlib = require('zlib');
const { hateful } = require('./moderation-utils');

const SHORT = 4;
const RUN_MS = 60 * 1000;
const WALL_MIN = 120;
const WORDISH = /[\p{L}\p{N}\p{Extended_Pictographic}]/gu;

const visible = (text) => [...String(text == null ? '' : text).replace(/\s+/g, '')];
const isShort = (text) => { const n = visible(text).length; return n > 0 && n <= SHORT; };
// Deflated size over UTF-8 size: ordinary sentences stay above ~0.45 at this length, one piece repeated falls under 0.05.
const REPEAT_RATIO = 0.15;
function isWall(text) {
    const v = visible(text);
    if (v.length < WALL_MIN) return false;
    const s = v.join('');
    if ((s.match(WORDISH) || []).length / v.length < 0.3) return true;
    return zlib.deflateRawSync(s).length / Buffer.byteLength(s) < REPEAT_RATIO;
}
const hasWords = (text) => /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(String(text || ''));
const senderOf = (m) => (m.user_id ? `u:${m.user_id}` : m.anon_id ? `a:${m.anon_id}` : `n:${m.username || ''}`);
const mirroredRow = (m) => !!(m.stream_id || m.channel_user_id) && !m.is_global;
const atOf = (m) => { const s = String(m.timestamp || ''); const t = Date.parse(s.includes('T') ? s : `${s.replace(' ', 'T')}Z`); return Number.isFinite(t) ? t : 0; };

/** Why the global room holds a line back, or null: { message, username?, display_name?, held? }. */
function heldFor(m) {
    if (!m || m.held === 'ok') return null;
    if (m.held === 'room-sender') return 'sender';   // let through in its own room only; Global still holds it for who said it
    if (m.held && m.held !== 'room') return String(m.held);   // 'room': the same, held here for its words or its name
    if (hateful(m.message)) return 'word';
    return (m.username && hateful(m.username)) || (m.display_name && hateful(m.display_name)) ? 'name' : null;
}

/** Would Global hold this line, or a run of short ones it is part of? Said in a room that holds nothing, its row then says 'ok'. */
const wantsMark = (m) => !!heldFor(m) || isShort(m.message);

/** One line on its own: `mirrored` is a line from a stream or channel room. */
function lineOk(text, { mirrored = false } = {}) {
    if (hateful(String(text || ''))) return false;
    if (isWall(text) || (mirrored && !hasWords(text))) return false;
    return true;
}

const metaOf = (m) => { const v = m && m.metadata; if (!v) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
const squash = (text) => String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
/**
 * A service's line twice (11-20, the owner's phone: "iZoR_One saved a broadcast" twice in Global). Live says a finished
 * recording in the channel's chat and, when it wants it there, in Global itself (with its own limits: not 18+, once a
 * channel in 30 minutes, six an hour). The channel's copy is mirrored into Global like every channel line, so Global
 * showed both. A channel's recording line (metadata kind vod_link) stays in its channel; and a mirrored service line
 * whose words a Global line of the same page already says is shown once.
 */
function twinDrops(list) {
    const globalSays = new Set(list.filter((r) => r && r.is_global && (r.message_type || 'chat') !== 'chat').map((r) => squash(r.message)));
    const drop = new Set();
    for (const r of list) {
        if (!r || !mirroredRow(r) || (r.message_type || 'chat') === 'chat') continue;
        const meta = metaOf(r);
        if ((meta && meta.kind === 'vod_link') || globalSays.has(squash(r.message))) drop.add(r);
    }
    return drop;
}

/** Rows of the global feed: { shown, held }, `shown` in the order given, `held` = row → why it is held back. */
function sift(rows, { channel = false } = {}) {
    const list = Array.isArray(rows) ? rows : [];
    const drop = channel ? new Set() : twinDrops(list), held = new Map();
    const runs = new Map();   // sender → its current run of short lines, oldest first
    const close = (run) => { if (run && run.length > 1 && hateful(run.map((r) => r.message).join(' '))) run.forEach((r) => { if (!channel && r.held !== 'ok') held.set(r, 'word'); }); };
    for (const r of [...list].sort((a, b) => Number(a.id) - Number(b.id))) {
        if ((r.message_type || 'chat') !== 'chat') continue;
        const key = senderOf(r);
        const run = runs.get(key);
        if (!isShort(r.message)) { close(run); runs.delete(key); continue; }
        if (run && atOf(r) - atOf(run[run.length - 1]) <= RUN_MS) run.push(r);
        else { close(run); runs.set(key, [r]); }
    }
    for (const run of runs.values()) close(run);
    const shown = [];
    for (const r of list) {
        if (!r || drop.has(r)) continue;
        const why = channel ? null : held.get(r) || heldFor(r);   // a streamer's room decided when the line came (held-lines.js)
        if (why) held.set(r, why);
        else if ((r.message_type || 'chat') === 'chat' && (isWall(r.message) || (!channel && mirroredRow(r) && !hasWords(r.message)))) continue;
        else shown.push(r);
    }
    return { shown, held };
}
/** Rows of the global feed without what the global room does not show, in the order given. */
const filterFeed = (rows, opts) => sift(rows, opts).shown;

const STRIKES = 3, STRIKES_MS = 10 * 60 * 1000, PROBATION_MS = 60 * 60 * 1000;
/**
 * The live side: check(line) as each line is said → { ok, why, retract }. ok = it may be shown in the global room now;
 * why = the reason it is held back (heldFor; null for a wall, which nobody sees); retract = the ids of the sender's
 * earlier lines that this one turns into a slur (shown already: taken off there).
 * line = { id, message, user_id?, anon_id?, username?, mirrored, free? }; `free`: said in a room whose streamer holds nothing
 * (held-lines.js roomIsFree), so nothing is held and nobody is counted: `ok` as walls go, `marked` = its row says so ('ok'). The guard keeps the line itself, so an id it gets once
 * it is saved still counts.
 */
function createRunGuard({ now = Date.now } = {}) {
    const runs = new Map();      // sender → [{ line, text, at }]
    const strikes = new Map();   // sender → { times, until }: who keeps trying
    function strike(key, at) {
        const s = strikes.get(key) || { times: [], until: 0 };
        s.times = [...s.times.filter((t) => at - t <= STRIKES_MS), at];
        if (s.times.length >= STRIKES) s.until = at + PROBATION_MS;
        strikes.delete(key); strikes.set(key, s);
        if (strikes.size > 5000) strikes.delete(strikes.keys().next().value);
    }
    return {
        check(line) {
            if (line.free) return { ok: !isWall(line.message) && (!line.mirrored || hasWords(line.message)), why: null, retract: [], marked: wantsMark(line) };
            const key = senderOf(line), at = now();
            let why = heldFor(line), retract = [];
            if (!isShort(line.message)) runs.delete(key);
            else {
                const run = (runs.get(key) || []).filter((x) => at - x.at <= RUN_MS);
                run.push({ line, text: String(line.message), at });
                if (!why && run.length > 1 && hateful(run.map((x) => x.text).join(' '))) {
                    why = 'word'; retract = run.slice(0, -1).map((x) => x.line.id).filter(Boolean);
                    runs.delete(key);
                } else runs.set(key, run.slice(-24));
                if (runs.size > 5000) runs.delete(runs.keys().next().value);
            }
            if (why === 'word') strike(key, at);
            else if (!why && (strikes.get(key) || {}).until > at) why = 'sender';
            return { ok: !why && lineOk(line.message, line), why, retract };
        },
    };
}

module.exports = { lineOk, heldFor, wantsMark, sift, filterFeed, createRunGuard, isWall, isShort, senderOf, SHORT, RUN_MS, STRIKES };
