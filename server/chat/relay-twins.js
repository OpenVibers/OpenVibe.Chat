'use strict';
/**
 * One relayed line, whichever way it came (design "One system for every outside platform", step 4 CHATOR). While Live's
 * relay and OpenRestream's both read a channel's chat, each line of that chat reaches Chat twice: from Live's requests and
 * from OpenRestream's events (./openre-lines.js). Live's relay never had the platform's id for a line, so the two copies
 * are known by stream, platform, name and words within WINDOW_MS, one for one: somebody who types the same words again
 * is a new line. The copy that comes first goes its whole way; the second is left out (second() answers the first), and
 * knows the message the first became, so a deletion on the platform finds it whichever copy came first (openre-lines.js).
 * A copy is known by its own idempotency key, so a retry of the same request is never taken for a new copy. The first
 * line of a name is welcomed once too: the welcome the other way sends as well is left out (welcomed).
 * Only while CHAT_OPENRE_LINES is on; Chat runs as one process, so the memory is this process's.
 */
const config = require('../config');
const { relaySender } = require('../archive/claims');

const WINDOW_MS = 2 * 60_000;
const MAX = 5000;
const waiting = new Map(); // "<kind>|<stream>|<platform>|<name>|<words>" -> [{ from, id, at, twin, message }]
const firsts = new Map();  // a first copy's own key -> its entry, so its saved line can be noted (saved)
const SAVING_MS = 1500;

/**
 * kind: 'line' (a chat line or a !sound) or 'log' (the public log's copy); from: who sent it ('openre' or Live's
 * principal); id: its idempotency key. The first copy's entry when the other way already brought this copy (also when the
 * same second copy is asked about again), else null.
 */
function second({ kind, streamId, platform, username, text, from, id }, now = Date.now()) {
    if (!config.events.openreLines || !streamId || !platform || !text) return null;
    const sender = relaySender(platform, username);
    const key = [kind, Number(streamId), sender.platform || String(platform).toLowerCase(), sender.name.trim().toLowerCase(), String(text)].join('|');
    const list = (waiting.get(key) || []).filter((c) => now - c.at < WINDOW_MS);
    waiting.delete(key);
    waiting.set(key, list);                                    // the newest key last: the oldest is forgotten first
    while (waiting.size > MAX) waiting.delete(waiting.keys().next().value);
    if (list.some((c) => c.id === id)) return null;           // the same request again: its own copy
    const twin = list.find((c) => c.twin === id) || list.find((c) => c.from !== from && !c.twin);
    if (twin) { twin.twin = id; return twin; }
    const entry = { from, id, at: now, twin: null, message: null };
    entry.ready = new Promise((ok) => { entry.settle = ok; });
    list.push(entry);
    firsts.set(id, entry);
    while (firsts.size > MAX) firsts.delete(firsts.keys().next().value);
    return null;
}

/**
 * The first-chat welcome of a relayed name ("Welcome Alice from Twitch! 👋"): Live's relay and OpenRestream's lines
 * each send one for their copy. true when the other way already welcomed this name in this stream: this one is left out.
 */
function welcomed(streamId, message, from, now = Date.now()) {
    if (!config.events.openreLines || !streamId || !message) return false;
    const key = `welcome|${Number(streamId)}|${message}`;
    const list = (waiting.get(key) || []).filter((c) => now - c.at < WINDOW_MS);
    waiting.delete(key);
    if (list.some((c) => c.from !== from)) { waiting.set(key, list); return true; }
    waiting.set(key, [...list, { from, at: now }]);
    while (waiting.size > MAX) waiting.delete(waiting.keys().next().value);
    return false;
}

/** The first copy was saved as this message (null: it was not kept). */
function saved(id, messageId) {
    const e = firsts.get(id);
    if (!e) return;
    e.message = Number(messageId) || null;
    e.settle();
}

/** The message the first copy became: the second may come while it is still being saved. null when it was not kept. */
async function messageOf(entry) {
    let timer;
    await Promise.race([entry.ready, new Promise((ok) => { timer = setTimeout(ok, SAVING_MS); })]);
    clearTimeout(timer);
    return entry.message;
}

module.exports = { second, saved, messageOf, welcomed, WINDOW_MS, _reset: () => { waiting.clear(); firsts.clear(); } };
