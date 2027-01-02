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
 *
 * The copies are kept in the database (relay_twins, migration 0183: a hash, never the words), so a restart of Chat or a
 * handover between two of its processes still knows the first copy. Each question is asked inside the ingress's write
 * (internal-ingress `once`, one transaction) under an advisory lock on the pair, held until that write ends: a second
 * copy that comes while the first is still being saved waits for it, so it always learns what the first became (and a
 * first copy whose write failed is gone with its transaction: the second is then the first). Only while
 * CHAT_OPENRE_LINES is on.
 */
const crypto = require('crypto');
const config = require('../config');
const db = require('../db/database');
const { relaySender } = require('../archive/claims');

const WINDOW_MS = 2 * 60_000;
const KEEP_MS = 5 * WINDOW_MS;     // a copy is matched within WINDOW_MS; its row goes a while after
// pg_advisory_xact_lock(TWIN_LOCK, hashtext(pair)): one question about a pair at a time, until the asking write ends.
const TWIN_LOCK = 71_440_218;
let prunedAt = 0;

const hashOf = (parts) => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const keyOf = (from, id) => `${String(from)}|${String(id)}`;

async function lock(hash, now) {
    await db.get('SELECT pg_advisory_xact_lock(?, hashtext(?)) AS locked', [TWIN_LOCK, hash]);
    if (now - prunedAt > 3600_000) { prunedAt = now; await db.run('DELETE FROM relay_twins WHERE at < ?', [now - KEEP_MS]); }
}

/**
 * kind: 'line' (a chat line or a !sound) or 'log' (the public log's copy); from: who sent it ('openre' or Live's
 * principal); id: its idempotency key. The first copy's row ({ message_id, … }) when the other way already brought this
 * copy (also when the same second copy is asked about again), else null.
 */
async function second({ kind, streamId, platform, username, text, from, id }, now = Date.now()) {
    if (!config.events.openreLines || !streamId || !platform || !text) return null;
    const sender = relaySender(platform, username);
    const hash = hashOf([kind, Number(streamId), sender.platform || String(platform).toLowerCase(), sender.name.trim().toLowerCase(), String(text)]);
    const own = keyOf(from, id);
    await lock(hash, now);
    if (await db.get('SELECT 1 AS x FROM relay_twins WHERE copy_key = ?', [own])) return null;   // the same request again: its own copy
    const known = await db.get('SELECT * FROM relay_twins WHERE twin_key = ?', [own]);
    if (known) return known;
    const first = await db.get(`UPDATE relay_twins SET twin_key = ? WHERE copy_key = (SELECT copy_key FROM relay_twins
        WHERE match_hash = ? AND via <> ? AND twin_key IS NULL AND at > ? ORDER BY at, copy_key LIMIT 1) RETURNING *`, [own, hash, String(from), now - WINDOW_MS]);
    if (first) return first;
    await db.run('INSERT INTO relay_twins (copy_key, match_hash, via, at) VALUES (?, ?, ?, ?) ON CONFLICT (copy_key) DO NOTHING', [own, hash, String(from), now]);
    return null;
}

/**
 * The first-chat welcome of a relayed name ("Welcome Alice from Twitch! 👋"): Live's relay and OpenRestream's lines
 * each send one for their copy. true when the other way already welcomed this name in this stream: this one is left out.
 */
async function welcomed(streamId, message, from, id, now = Date.now()) {
    if (!config.events.openreLines || !streamId || !message) return false;
    const hash = hashOf(['welcome', Number(streamId), String(message)]);
    await lock(hash, now);
    if (await db.get('SELECT 1 AS x FROM relay_twins WHERE match_hash = ? AND via <> ? AND at > ? LIMIT 1', [hash, String(from), now - WINDOW_MS])) return true;
    await db.run('INSERT INTO relay_twins (copy_key, match_hash, via, at) VALUES (?, ?, ?, ?) ON CONFLICT (copy_key) DO NOTHING', [keyOf(from, id), hash, String(from), now]);
    return false;
}

/** The first copy was saved as this message (null: it was not kept). In the same write as its second() question. */
async function saved(from, id, messageId) {
    if (!config.events.openreLines) return;
    await db.run('UPDATE relay_twins SET message_id = ? WHERE copy_key = ?', [Number(messageId) || null, keyOf(from, id)]);
}

/** The message the first copy became (its write ended before the second's question was answered); null: not kept. */
function messageOf(first) {
    return (first && Number(first.message_id)) || null;
}

/** Tests: forget what this process holds (only when it last pruned); what the copies were is in the database. */
function _reset() { prunedAt = 0; }

module.exports = { second, saved, messageOf, welcomed, WINDOW_MS, _reset };
