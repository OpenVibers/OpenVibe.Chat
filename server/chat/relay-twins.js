'use strict';
/**
 * One relayed line, whichever way it came (design "One system for every outside platform", step 4 CHATOR). While Live's
 * relay and OpenRestream's both read a channel's chat, each line of that chat reaches Chat twice: from Live's requests and
 * from OpenRestream's events (./openre-lines.js). Live's relay never had the platform's id for a line, so the two copies
 * are known by stream, platform, name and words within WINDOW_MS, one for one: somebody who types the same words again
 * is a new line. The copy that comes first goes its whole way; the second is left out (second() answers true).
 * A copy is known by its own idempotency key, so a retry of the same request is never taken for a new copy.
 * Only while CHAT_OPENRE_LINES is on; Chat runs as one process, so the memory is this process's.
 */
const config = require('../config');
const { relaySender } = require('../archive/claims');

const WINDOW_MS = 2 * 60_000;
const MAX = 5000;
const waiting = new Map(); // "<kind>|<stream>|<platform>|<name>|<words>" -> [{ from, id, at }]

/**
 * kind: 'line' (a chat line or a !sound) or 'log' (the public log's copy); from: who sent it ('openre' or Live's
 * principal); id: its idempotency key. true when the other way already brought this copy.
 */
function second({ kind, streamId, platform, username, text, from, id }, now = Date.now()) {
    if (!config.events.openreLines || !streamId || !platform || !text) return false;
    const sender = relaySender(platform, username);
    const key = [kind, Number(streamId), sender.platform || String(platform).toLowerCase(), sender.name.trim().toLowerCase(), String(text)].join('|');
    const list = (waiting.get(key) || []).filter((c) => now - c.at < WINDOW_MS);
    if (list.some((c) => c.id === id)) return false;          // the same request again: its own copy
    const twin = list.findIndex((c) => c.from !== from);
    if (twin >= 0) list.splice(twin, 1);
    else list.push({ from, id, at: now });
    if (list.length) waiting.set(key, list); else waiting.delete(key);
    if (waiting.size > MAX) waiting.delete(waiting.keys().next().value);
    return twin >= 0;
}

module.exports = { second, WINDOW_MS, _reset: () => waiting.clear() };
