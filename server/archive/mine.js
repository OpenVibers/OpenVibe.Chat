'use strict';
/**
 * "Your lines in the log" (/logs/mine): a relayed name, proven by its owner with a claim code (./claims.js), takes its own
 * lines out of the public log, and can put each batch back for a day. The owner is the signed-in Network subject, or
 * without an account the browser's own key (only its hash is kept, as `key:<sha256>`). Every read of the lines goes
 * through the archive (./archive.js), so only what is public shows and only that can be taken out; every write checks
 * again, in its own transaction, that this owner still holds the proven name.
 */
const crypto = require('crypto');
const { platformOf, nameKeyOf } = require('./claims');
const { canonicalRef } = require('./removal');
const forgetWords = require('../ai/forget-words');

const UNDO_MS = 24 * 60 * 60 * 1000;
const ALL_MAX = 5000;                    // one press of "take out all"; a larger history takes another press
const TABLE = { c: 'chat_messages', l: 'relay_log' };

const ownerOfKey = (key) => `key:${crypto.createHash('sha256').update(String(key), 'utf8').digest('hex')}`;
const newKey = () => crypto.randomBytes(32).toString('base64url');

/** Is this archive line said by exactly this name in this place? A chat copy carries Live's "[Label] " for its platform. */
function saidBy(m, platform, key) {
    const a = (m && m.author) || {};
    if (a.kind !== 'relay' || platformOf(a.platform) !== platform || !TABLE[String(m.ref || '')[0]]) return false;
    let name = String(a.name || '');
    const label = /^\[([^\]]{1,20})\] /.exec(name);
    if (label && platformOf(label[1]) === platform) name = name.slice(label[0].length);
    return nameKeyOf(name) === key;
}

function createMine({ database = require('../db/database'), archive, now = () => Date.now() } = {}) {
    const iso = (ms) => new Date(ms).toISOString();
    const claimRow = (owner, platform, key, lock = false) => database.get(`SELECT id, verified_at, expires_at FROM relay_name_claims
        WHERE platform = ? AND name_key = ? AND subject_id = ?${lock ? ' FOR UPDATE' : ''}`, [platform, key, owner]);

    /** 'proven' | 'waiting' | 'expired' | 'none' for this owner's claim on the name. */
    async function state(owner, platform, key) {
        const row = owner ? await claimRow(owner, platformOf(platform), nameKeyOf(key)) : null;
        if (!row) return 'none';
        if (row.verified_at) return 'proven';
        return String(row.expires_at) > iso(now()) ? 'waiting' : 'expired';
    }

    /** The public lines of the name, newest first, through the archive's own filters. */
    async function lines(platform, key, { limit = 100, cursor } = {}) {
        const page = await archive.messages({ person: key, platform, order: 'desc', limit, cursor });
        return { messages: page.messages.filter((m) => saidBy(m, platform, key)), nextCursor: page.nextCursor };
    }

    /** Which of these refs are public lines of the name now (each read again through the archive). */
    async function pick(platform, key, refs, all) {
        if (all) {
            const out = [];
            let cursor;
            do {
                const page = await lines(platform, key, { limit: 200, cursor });
                out.push(...page.messages.map((m) => m.ref));
                cursor = page.nextCursor;
            } while (cursor && out.length < ALL_MAX);
            return out.slice(0, ALL_MAX);
        }
        const out = [];
        for (const ref of [...new Set(refs)].slice(0, 200)) {
            const c = canonicalRef(ref);
            const found = c && TABLE[c.prefix] ? await archive.message(c.ref, { context: 0 }) : null;
            if (found && saidBy(found.message, platform, key)) out.push(found.message.ref);
        }
        return out;
    }

    async function remove(owner, platform, key, { refs = [], all = false } = {}) {
        const pf = platformOf(platform), k = nameKeyOf(key);
        if (!owner || (await state(owner, pf, k)) !== 'proven') return { ok: false, error: 'claim' };
        const chosen = await pick(pf, k, refs, all);
        const batch = crypto.randomUUID(), at = iso(now());
        const out = await database.transaction(async () => {
            const claim = await claimRow(owner, pf, k, true);
            if (!claim || !claim.verified_at) return { ok: false, error: 'claim' };
            let count = 0;
            const gone = { chat: [], relay: [] };
            for (const ref of chosen) {
                const c = canonicalRef(ref);
                const r = await database.run(`UPDATE ${TABLE[c.prefix]} SET archive_removed_at = ? WHERE id = ? AND archive_removed_at IS NULL`, [at, Number(c.digits)]);
                if (!r.changes) continue;
                await database.run('INSERT INTO archive_self_removals (claim_id, batch, ref, removed_at) VALUES (?, ?, ?, ?)', [claim.id, batch, c.ref, at]);
                gone[c.prefix === 'c' ? 'chat' : 'relay'].push(Number(c.digits));
                count++;
            }
            // Their words leave the AI summaries that quote them, in this transaction; putting them back does not return them.
            if (count) await forgetWords.lines(database, gone);
            return { ok: true, batch, count };
        });
        if (out.count) require('./pages').invalidateSitemap();
        return out;
    }

    /** Put one batch back, within a day of taking it out. A line a moderator removed on request since then stays out. */
    async function undo(owner, platform, key, batch) {
        const pf = platformOf(platform), k = nameKeyOf(key);
        const out = await database.transaction(async () => {
            const claim = owner ? await claimRow(owner, pf, k, true) : null;
            if (!claim || !claim.verified_at) return { ok: false, error: 'claim' };
            const rows = await database.all(`SELECT id, ref, removed_at FROM archive_self_removals
                WHERE claim_id = ? AND batch = ? AND undone_at IS NULL AND removed_at > ?`, [claim.id, String(batch || ''), iso(now() - UNDO_MS)]);
            let count = 0;
            for (const row of rows) {
                // Only the stamp this row wrote is cleared: a moderator's removal since then wrote its own and stays.
                const c = canonicalRef(row.ref);
                const r = await database.run(`UPDATE ${TABLE[c.prefix]} SET archive_removed_at = NULL WHERE id = ? AND archive_removed_at = ?`, [Number(c.digits), row.removed_at]);
                count += r.changes ? 1 : 0;
                await database.run('UPDATE archive_self_removals SET undone_at = ? WHERE id = ?', [iso(now()), row.id]);
            }
            return { ok: true, count };
        });
        if (out.count) require('./pages').invalidateSitemap();
        return out;
    }

    /** What this owner took out of the name in the last day and can still put back. */
    async function batches(owner, platform, key) {
        const claim = owner ? await claimRow(owner, platformOf(platform), nameKeyOf(key)) : null;
        if (!claim || !claim.verified_at) return [];
        const rows = await database.all(`SELECT batch, MIN(removed_at) AS at, COUNT(*) AS n FROM archive_self_removals
            WHERE claim_id = ? AND undone_at IS NULL AND removed_at > ? GROUP BY batch ORDER BY 2 DESC LIMIT 20`, [claim.id, iso(now() - UNDO_MS)]);
        return rows.map((r) => ({ batch: r.batch, at: r.at, count: Number(r.n) }));
    }

    return { state, lines, remove, undo, batches };
}

module.exports = { createMine, ownerOfKey, newKey, saidBy, UNDO_MS };
