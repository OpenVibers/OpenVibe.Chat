'use strict';
/**
 * Relay name claims: issuance and proof-matching (plan-public-chat-1218 piece 6, steps 1-2).
 *
 * A relayed person (Kick, Twitch, ...) has no OpenVibe account, so the archive needs proof a
 * removal/opt-out request comes from whoever controls that name. The proof travels the same way their
 * chat does: signed in to OpenVibe they claim the name here and get a one-time code (`ov-claim-7K2Q`,
 * 30 minutes); posting it in any chat on that platform that OpenVibe relays is the proof — nobody else
 * can post as that name. The relay ingest (next slice) matches CLAIM_CODE_RE against relayed messages,
 * hides the code message, and calls match() here.
 *
 * This module is the claim lifecycle only (issue / match / list). HTTP endpoints, the settings UI and
 * the ingest hook are the following slices; the archive-layer opt-out coverage of a claimed name rides
 * on the subject link verified here.
 */
const crypto = require('crypto');

const CODE_TTL_MS = 30 * 60 * 1000;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no easily-confused 0/O/1/I/L
const CLAIM_CODE_RE = /\bov-claim-([a-z2-9]{4})\b/i;
// The platforms a name can be claimed on: the list's (server/chat/platforms.js), by any of their spellings.
const platforms = require('../chat/platforms');

function claimError(status, code, message) {
    const err = new Error(message);
    err.status = status;
    err.code = code;
    return err;
}

function platformOf(raw) {
    return platforms.canon(raw) || null;
}

function nameKeyOf(name) {
    return String(name || '').trim().toLowerCase();
}

// The relayed person's own name from Live's "[Label] name": only the platform's own label is taken
// off, once ("[YT] [YT] Bob" is the YouTube name "[YT] Bob"). A raw name is never stripped, so a
// name that merely starts with brackets cannot prove someone else's claim. The label names the
// platform only when the line carries none: a line of a platform not listed (OpenRestream's
// 'vaughnlive', a newer Live's word) is its writer's own name, so "[Twitch] Alice" there is nobody's
// Twitch name.
const noPlatform = (raw) => raw == null || raw === '';
function relaySender(platform, username) {
    const name = String(username || '');
    const m = /^\[([^\]]{1,20})\] /.exec(name);
    const pf = platformOf(platform) || (m && noPlatform(platform) ? platformOf(m[1]) : null);
    if (m && pf && platformOf(m[1]) === pf) return { platform: pf, name: name.slice(m[0].length) };
    return { platform: pf, name };
}

/** The name key of a relayed sender: Live's own "[Label] " for that platform comes off once, any other bracket is part of the name. */
function senderKeyOf(platform, username) {
    const name = String(username || '').trim();
    const label = /^\[([^\]]{1,20})\] /.exec(name);
    return nameKeyOf(label && platformOf(label[1]) && platformOf(label[1]) === platformOf(platform) ? name.slice(label[0].length) : name);
}

// relaySender for a chat_messages row aliased t, in SQL: the platform word and the name key. The key is lowered by the
// database's own character rules (the column's "C" would lower only A-Z), which may still differ from JavaScript's for a rare
// letter or space, so this is close for any name with a character outside printable ASCII: a read that must find every line
// of a name also takes those rows (unsure) and lets relaySender decide.
function senderSql(t) {
    const pf = (x) => `(${platforms.sqlCanon(`lower(btrim(${x}))`)})`;
    const label = `substring(${t}.username from '^\\[([^\\]]{1,20})\\] ')`;
    // The label only for a line without a platform word, as relaySender (a platform not listed yet is no name's label).
    const platform = `(CASE WHEN COALESCE(${t}.source_platform, '') = '' THEN ${pf(label)} ELSE ${pf(`${t}.source_platform`)} END)`;
    const name = `(CASE WHEN ${pf(label)} = ${platform} THEN substr(${t}.username, length(${label}) + 4) ELSE ${t}.username END)`;
    return { platform, key: `lower(regexp_replace(${name}, '^\\s+|\\s+$', '', 'g') COLLATE "default")`,
        unsure: `(COALESCE(${t}.username, '') || COALESCE(${t}.source_platform, '')) !~ '^[ -~]*$'` };
}

function defaultCode() {
    let out = '';
    for (let i = 0; i < 4; i++) out += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    return `ov-claim-${out}`;
}

const sha256 = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');

function createRelayClaims(db, { now = () => Date.now(), makeCode = defaultCode } = {}) {
    const iso = (ms) => new Date(ms).toISOString();

    /** Start (or restart, same subject) a claim. Returns { code, expiresAt } once — the code is never
     *  stored, only its hash. A different subject (or anyone, once verified) gets 409 claim_taken.
     *  Ownership is decided by the write itself: one upsert that only takes the row when it is free
     *  (no row), the caller's own unverified claim, or a rival's claim whose code has expired. Two
     *  people claiming the same name at once can never both get a live code, and a reissue never
     *  undoes a verification that landed in between. */
    async function issue({ subjectId, platform, name, reviewOnConflict = false } = {}) {
        const subject = String(subjectId || '');
        if (!subject) throw claimError(400, 'archive.claim_subject', 'A signed-in subject is required to claim a relayed name.');
        const pf = platformOf(platform);
        if (!pf) throw claimError(422, 'archive.claim_platform', `platform must be one of ${platforms.LIST.map((p) => p.id).join(', ')}.`);
        const key = nameKeyOf(name);
        if (!key) throw claimError(422, 'archive.claim_name', 'The relayed name is required.');
        const at = iso(now());
        const code = makeCode();
        const expires = iso(Date.parse(at) + CODE_TTL_MS);
        // expires_at is always this module's toISOString() text, so text order is time order.
        const taken = await db.get(`INSERT INTO relay_name_claims (platform, name_key, subject_id, code_hash, created_at, expires_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT (platform, name_key) DO UPDATE SET subject_id = EXCLUDED.subject_id, code_hash = EXCLUDED.code_hash,
                created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at, verified_at = NULL
            WHERE relay_name_claims.verified_at IS NULL
              AND (relay_name_claims.subject_id = EXCLUDED.subject_id OR relay_name_claims.expires_at <= ?)
            RETURNING id`,
            [pf, key, subject, sha256(code), at, expires, at]);
        if (taken) return { code, expiresAt: expires, platform: pf, name: key };
        // The write refused: somebody holds the name. Only now read who, to answer.
        const existing = await db.get('SELECT subject_id, verified_at FROM relay_name_claims WHERE platform = ? AND name_key = ?', [pf, key]);
        if (existing && existing.verified_at && existing.subject_id === subject) return { alreadyVerified: true, platform: pf, name: key };
        // Only the mine page offers a second, non-authoritative proof. Keep the claim API unchanged.
        if (reviewOnConflict && existing && existing.subject_id !== subject) {
            const proof = 'ov-review-' + crypto.randomBytes(6).toString('hex').toUpperCase();
            const row = await db.get(`INSERT INTO relay_name_reviews (subject_id, platform, name_key, code_hash, created_at, expires_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT (subject_id, platform, name_key) WHERE closed_at IS NULL
                DO UPDATE SET code_hash = EXCLUDED.code_hash, created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at
                WHERE relay_name_reviews.proven_at IS NULL RETURNING id`, [subject, pf, key, sha256(proof), at, expires]);
            return { review: true, code: row ? proof : null };
        }
        throw claimError(409, 'archive.claim_taken', existing && existing.verified_at
            ? 'That relayed name is already claimed.' : 'That relayed name already has a claim in progress.');
    }

    /** The relay saw `codeText` arrive from `name` on `platform`. True exactly once, for the live code:
     *  true only when this call's own UPDATE moved the claim from unverified to verified, bound to the
     *  owner and the code hash it compared, so a concurrent duplicate, a reissued code or a rival's
     *  takeover between the read and the write makes it false. */
    async function match({ platform, name, codeText } = {}) {
        const pf = platformOf(platform);
        const key = nameKeyOf(name);
        const m = CLAIM_CODE_RE.exec(String(codeText || ''));
        if (!pf || !key || !m) return false;
        const code = `ov-claim-${m[1].toUpperCase()}`;
        const row = await db.get('SELECT id, subject_id, code_hash, expires_at FROM relay_name_claims WHERE platform = ? AND name_key = ? AND verified_at IS NULL', [pf, key]);
        const at = iso(now());
        if (!row || !(String(row.expires_at) > at)) return false;
        const a = Buffer.from(sha256(code), 'utf8');
        const b = Buffer.from(String(row.code_hash || ''), 'utf8');
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
        const res = await db.run(`UPDATE relay_name_claims SET verified_at = ?
            WHERE id = ? AND subject_id = ? AND code_hash = ? AND verified_at IS NULL AND expires_at > ?`,
            [at, row.id, row.subject_id, row.code_hash, at]);
        return Boolean(res && res.changes === 1);
    }

    /** The claimant's own claims (for the settings list). */
    async function listForSubject(subjectId) {
        const rows = await db.all('SELECT platform, name_key, verified_at, expires_at, created_at FROM relay_name_claims WHERE subject_id = ? ORDER BY created_at DESC', [String(subjectId || '')]);
        return (rows || []).map((r) => ({ platform: r.platform, name: r.name_key, verified: Boolean(r.verified_at),
            expires_at: r.expires_at, created_at: r.created_at }));
    }

    // Non-consuming companion for relay ingest: one provider message reaches Chat on up to three
    // surfaces (the chat copy, the archive log, a sound command's arguments), in either order, and a
    // surface can be retried minutes later (Live's ingress back-off outlasts five minutes). match()
    // is one-time, so every other surface asks this instead: true when the message carries the very
    // code that verified this name's claim. No time window: the decision is bound to the claim's
    // verifying code and the exact name, so a late retry is suppressed the same as the first arrival,
    // and nothing is minted a second time.
    async function codeMatchesVerified(platform, name, codeText) {
        const m = CLAIM_CODE_RE.exec(String(codeText || ''));
        if (!m) return false;
        const pf = platformOf(platform);
        const key = nameKeyOf(name);
        if (!pf || !key) return false;
        const row = await db.get('SELECT code_hash, verified_at FROM relay_name_claims WHERE platform = ? AND name_key = ?', [pf, key]);
        if (!row || !row.verified_at) return false;
        const a = Buffer.from(String(row.code_hash || ''), 'hex');
        const b = Buffer.from(sha256(`ov-claim-${m[1].toUpperCase()}`), 'hex');
        return a.length === b.length && crypto.timingSafeEqual(a, b);
    }

    // Only the relay may queue a case. Suppress subsequent copies too, even after staff close it.
    async function reviewSeen(platform, name, text) {
        const m = /\bov-review-([a-f0-9]{12})\b/i.exec(String(text || ''));
        if (!m) return false;
        const pf = platformOf(platform), key = nameKeyOf(name);
        if (!pf || !key) return false;
        const at = iso(now()), hash = sha256('ov-review-' + m[1].toUpperCase());
        await db.run(`UPDATE relay_name_reviews SET proven_at = ? WHERE platform = ? AND name_key = ?
            AND code_hash = ? AND expires_at > ? AND proven_at IS NULL AND closed_at IS NULL`, [at, pf, key, hash, at]);
        // Never publish a review code, including an expired or replaced one.
        return true;
    }

    function reviews(subject) {
        return db.all(`SELECT id, platform, name_key, proven_at FROM relay_name_reviews
            WHERE proven_at IS NOT NULL AND closed_at IS NULL${subject ? ' AND subject_id = ?' : ''}
            ORDER BY proven_at, id LIMIT 50`, subject ? [subject] : []);
    }

    async function closeReview(id) {
        await db.run('UPDATE relay_name_reviews SET closed_at = ? WHERE id = ? AND proven_at IS NOT NULL AND closed_at IS NULL', [iso(now()), id]);
    }

    return { issue, match, codeMatchesVerified, listForSubject, reviewSeen, reviews, closeReview };
}

module.exports = { createRelayClaims, CLAIM_CODE_RE, CODE_TTL_MS, platformOf, nameKeyOf, relaySender, senderKeyOf, senderSql };
