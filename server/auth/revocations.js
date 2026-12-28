/**
 * OpenVibe.Chat — per-person token cutoffs (roadmap WS-B task 4; Contracts 0.39.0
 * network.user.token_valid_after).
 *
 * When a person signs out everywhere, changes or resets their password, is banned or has their
 * sessions ended by staff, Network moves their cutoff and says so. Chat keeps the latest cutoff per
 * subject here, refuses a Network token issued before it (auth/network-session.js, Network's rule:
 * iat * 1000 < valid_after) and closes the sockets such tokens opened (chat-server revokeSubject).
 */
'use strict';

const db = require('../db/database');

const cache = new Map(); // subject → valid_after ms (0 = none known)
let generation = 0;      // moves on each time the cache is emptied

// Cutoffs only move forward: the cache never takes a lower one than it holds. A value read before the cache was emptied
// is not kept (a write may have gone in meanwhile, its cache entry emptied with the rest); the next check reads the table.
function _remember(subject, ms, gen) {
    if (gen !== generation) return;
    const held = cache.get(subject);
    if (held !== undefined && held >= ms) return;
    if (held === undefined && cache.size > 50000) { cache.clear(); generation++; return; }
    cache.set(subject, ms);
}

// A cutoff this process has just stored is in the table whatever was emptied meanwhile, and the table never goes back:
// it is kept over a lower one, also one a read refilled after the cache was emptied while this write was in flight.
function _rememberWritten(subject, ms) {
    const held = cache.get(subject);
    if (held !== undefined && held >= ms) return;
    if (held === undefined && cache.size > 50000) { cache.clear(); generation++; }
    cache.set(subject, ms);
}

// The table is in migrations/0001_initial.sql (PostgreSQL); nothing is created at runtime. Kept for callers.
function ensureSchema() {}

/** The cutoff for a subject in ms, 0 when none. */
async function cutoffFor(subject) {
    if (!subject) return 0;
    if (cache.has(subject)) return cache.get(subject);
    ensureSchema();
    const gen = generation;
    const row = await db.get('SELECT valid_after_ms FROM token_revocations WHERE subject_id = ?', [subject]);
    const ms = row ? Number(row.valid_after_ms) || 0 : 0;
    _remember(subject, ms, gen);
    return Math.max(ms, cache.get(subject) || 0);
}

/**
 * Keep the later cutoff (events can arrive out of order, or two at once). Returns true when this call moved it forward
 * (the row changed); a cutoff that lost to a later one already stored changes nothing, in the table and in the cache.
 */
async function record(subject, validAfterMs, reason = null, now = Date.now()) {
    ensureSchema();
    const current = await cutoffFor(subject);
    if (!(validAfterMs > current)) return false;
    const r = await db.run(`INSERT INTO token_revocations (subject_id, valid_after_ms, reason, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(subject_id) DO UPDATE SET valid_after_ms = excluded.valid_after_ms, reason = excluded.reason, updated_at = excluded.updated_at
        WHERE excluded.valid_after_ms > token_revocations.valid_after_ms`, [subject, validAfterMs, reason, now]);
    if (!(r && r.changes > 0)) {
        // A later cutoff is stored already (another delivery went first): hold that one.
        // Read after the write, so the value is at least the stored one: kept like a write.
        const row = await db.get('SELECT valid_after_ms FROM token_revocations WHERE subject_id = ?', [subject]);
        if (row) _rememberWritten(subject, Number(row.valid_after_ms) || 0);
        return false;
    }
    _rememberWritten(subject, validAfterMs);
    return true;
}

/** Was a token with these claims issued before its subject's cutoff? */
async function isRevoked(claims) {
    if (!claims || typeof claims.iat !== 'number') return false;
    return claims.iat * 1000 < await cutoffFor(claims.subject_id);
}

/** For tests: forget the in-memory cache (the table stays). */
function _reset() { cache.clear(); generation++; }

module.exports = { ensureSchema, cutoffFor, record, isRevoked, _reset };
