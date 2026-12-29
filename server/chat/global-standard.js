'use strict';
/**
 * What OpenVibe's own global room shows: the openvibe.chat front page, /global and the global feed on every site, where every
 * stream's and channel's chat is mirrored (chat-server forwardToGlobal / forwardToGlobalByChannel).
 *
 * Global has no word rule of its own (the owner, 2026-12-29: "this shit should only be for anti slur nudge"). A streamer who
 * turns Anti-Slur Nudge on has such lines held in their room (held-lines.js), and a line held there is held here too: its row
 * says why (chat_messages.held). What nobody may say anywhere (moderation-utils neverAllowed) is held in every room, also when
 * it is spelled across one sender's short lines (at most SHORT visible characters each, at most RUN_MS apart).
 *
 * Floods are another matter (2026-10-24: 600 to 1,378-character walls of block characters on the front page; the same
 * afternoon "[8][8][8]…"): a wall is long and mostly not letters or digits, or one short piece repeated (it compresses to
 * almost nothing). Global refuses one at send time (chat-server _chatRulesBlock) and shows none from another room, nor a
 * mirrored line without any letter, digit or emoji (".", "%%%%"). Those stay in their own room.
 */
const zlib = require('zlib');
const { hateful, neverAllowed, neverSpelled } = require('./moderation-utils');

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
// A line somebody who moderates let through: 'room' and 'room-sender' are from before 2026-12-29, when Global went on holding it.
const LET_THROUGH = new Set(['ok', 'room', 'room-sender']);
const hasWords = (text) => /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(String(text || ''));
const senderOf = (m) => (m.user_id ? `u:${m.user_id}` : m.anon_id ? `a:${m.anon_id}` : `n:${m.username || ''}`);
const mirroredRow = (m) => !!(m.stream_id || m.channel_user_id) && !m.is_global;
const atOf = (m) => { const s = String(m.timestamp || ''); const t = Date.parse(s.includes('T') ? s : `${s.replace(' ', 'T')}Z`); return Number.isFinite(t) ? t : 0; };

/** Why a line is held, or null: what its row says, or what nobody may say. { message, username?, display_name?, held? } */
function heldFor(m) {
    if (!m || LET_THROUGH.has(m.held)) return null;
    if (m.held) return String(m.held);
    return neverAllowed(m.message) || neverAllowed(m.username) || neverAllowed(m.display_name) ? 'word' : null;
}
/** One line on its own, as walls go: `mirrored` is a line from a stream or channel room. */
const fits = (text, mirrored) => !isWall(text) && (!mirrored || hasWords(text));
/** Words for a summary, an answer in another app, a card: what OpenVibe says itself has no slur in it. */
const lineOk = (text, { mirrored = false } = {}) => !hateful(String(text || '')) && fits(text, mirrored);
/** A slur or worse spelled across short lines: by the room's own words when it has some (`hits`), else by what nobody may say. */
const spells = (texts, hits) => neverSpelled(texts) || (!!hits && hits(texts.join(' ')));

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

/**
 * Rows of the global feed: { shown, held }, `shown` in the order given, `held` = row → why it is held back. `hits`: the words
 * of the room all of them were said in (held-lines.js wordsOf), for a run of short lines there.
 */
function sift(rows, { channel = false, hits = null } = {}) {
    const list = Array.isArray(rows) ? rows : [];
    const drop = channel ? new Set() : twinDrops(list), held = new Map();
    const runs = new Map();   // sender → its current run of short lines, oldest first
    const close = (run) => { if (run && run.length > 1 && spells(run.map((r) => r.message), hits)) run.forEach((r) => { if (!channel && !LET_THROUGH.has(r.held)) held.set(r, 'word'); }); };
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
 * The live side: check(line, hits) as each line is said → { ok, why, retract }. `hits`: the words of the room it is said in, for
 * this person (held-lines.js wordsOf); null where nothing is held but what nobody may say. why = the reason it is held
 * ('word', 'name', or 'sender': three such lines in one room within ten minutes, for an hour); ok = it is not, and Global shows
 * it as walls go; retract = the ids of the sender's earlier lines that this one turns into such a word.
 * line = { id, message, user_id?, anon_id?, username?, display_name?, mirrored, room? }. The guard keeps the line itself, so an
 * id it gets once it is saved still counts.
 */
function createRunGuard({ now = Date.now } = {}) {
    const runs = new Map();      // room and sender → [{ line, text, at }]
    const strikes = new Map();   // room and sender → { times, until }: who keeps trying
    function strike(key, at) {
        const s = strikes.get(key) || { times: [], until: 0 };
        s.times = [...s.times.filter((t) => at - t <= STRIKES_MS), at];
        if (s.times.length >= STRIKES) s.until = at + PROBATION_MS;
        strikes.delete(key); strikes.set(key, s);
        if (strikes.size > 5000) strikes.delete(strikes.keys().next().value);
    }
    return {
        check(line, hits = null) {
            const key = `${line.room || 'g'}|${senderOf(line)}`, at = now();
            let why = heldFor(line) || (hits ? (hits(line.message) ? 'word' : hits(line.username) || hits(line.display_name) ? 'name' : null) : null), retract = [];
            if (!isShort(line.message)) runs.delete(key);
            else {
                const run = (runs.get(key) || []).filter((x) => at - x.at <= RUN_MS);
                run.push({ line, text: String(line.message), at });
                if (!why && run.length > 1 && spells(run.map((x) => x.text), hits)) {
                    why = 'word'; retract = run.slice(0, -1).map((x) => x.line.id).filter(Boolean);
                    runs.delete(key);
                } else runs.set(key, run.slice(-24));
                if (runs.size > 5000) runs.delete(runs.keys().next().value);
            }
            if (hits && why === 'word') strike(key, at);
            else if (hits && !why && (strikes.get(key) || {}).until > at) why = 'sender';
            return { ok: !why && fits(line.message, line.mirrored), why, retract };
        },
    };
}

module.exports = { lineOk, heldFor, sift, filterFeed, createRunGuard, isWall, isShort, senderOf, SHORT, RUN_MS, STRIKES };
