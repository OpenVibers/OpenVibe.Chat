'use strict';
/**
 * Room codes (/logs/mine "My channel"): the owner of a channel on an outside platform proves it, as a name is proven
 * (./claims.js), with a code of its own kind, `ov-room-7K2Q`, typed in their own channel as themselves. It counts only
 * when the line comes from the exact name the code was made for and the platform says that sender owns the room it was
 * typed in (`owns_channel`, sent by Live on the relay log line or the bridge's chat copy; never read from the text, the
 * room's title or a name that looks alike). The one line reaches Chat up to three times in any order, and only one copy
 * may carry the field: each copy adds what it knows to the code's row, and the proof is complete when the room is known
 * and a copy of that same room said it is theirs. Every copy of a code made for this name is kept out of the chat and
 * the log. A room code also proves the name; a name code never proves a room.
 */
const crypto = require('crypto');
const { platformOf, nameKeyOf, CODE_TTL_MS } = require('./claims');

const ROOM_CODE_RE = /\bov-room-([a-z2-9]{4})\b/i;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const SETTLE_MS = 8000;
const sha256 = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
const defaultCode = () => `ov-room-${Array.from({ length: 4 }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join('')}`;

function createRoomClaims(db, { now = () => Date.now(), makeCode = defaultCode } = {}) {
    const iso = (ms) => new Date(ms).toISOString();

    /** A new code for this owner and name (a code still waiting is replaced). Returns the code once; only its hash is kept. */
    async function issue({ subjectId, platform, name } = {}) {
        const owner = String(subjectId || ''), pf = platformOf(platform), key = nameKeyOf(name);
        if (!owner || !pf || !key) return null;
        const code = makeCode(), at = iso(now()), expires = iso(now() + CODE_TTL_MS);
        await db.run(`INSERT INTO relay_room_claims (subject_id, platform, name_key, code_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT (subject_id, platform, name_key) WHERE proven_at IS NULL DO UPDATE SET code_hash = EXCLUDED.code_hash,
                created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at, log_channel = NULL, log_stream = NULL, owns_stream = NULL, elsewhere_at = NULL`,
        [owner, pf, key, sha256(code), at, expires]);
        return { code, expiresAt: expires, platform: pf, name: key };
    }

    /** A copy of a relayed line: true when it carries a code made for this sender's name (keep it out of chat and log).
     *  via: 'log' (the relay log line: channel, stream), 'chat' (the bridge's copy: stream) or 'sound' (no room). */
    async function seen({ platform, name, text, via, channel = null, channelName = null, stream = null, owns = false } = {}) {
        const m = ROOM_CODE_RE.exec(String(text || '')), pf = platformOf(platform), key = nameKeyOf(name);
        if (!m || !pf || !key) return false;
        const hash = sha256(`ov-room-${m[1].toUpperCase()}`), at = iso(now());
        return db.transaction(async () => {
            const row = await db.get('SELECT * FROM relay_room_claims WHERE platform = ? AND name_key = ? AND code_hash = ? ORDER BY id DESC LIMIT 1 FOR UPDATE', [pf, key, hash]);
            if (!row) return false;
            if (row.proven_at || !(String(row.expires_at) > at)) return true;
            // The same person: the name is theirs too, unless somebody else already proved it.
            await db.run(`INSERT INTO relay_name_claims (platform, name_key, subject_id, code_hash, created_at, expires_at, verified_at) VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT (platform, name_key) DO UPDATE SET subject_id = EXCLUDED.subject_id, code_hash = EXCLUDED.code_hash, verified_at = EXCLUDED.verified_at
                WHERE relay_name_claims.verified_at IS NULL AND (relay_name_claims.subject_id = EXCLUDED.subject_id OR relay_name_claims.expires_at <= EXCLUDED.created_at)`,
            [pf, key, row.subject_id, hash, at, row.expires_at, at]);
            const r = { ...row };
            // The room as the log keeps it (database.js logRelayMessage: 200 at most), so the proven room is that one, whole.
            const ch = channel == null || channel === '' ? null : String(channel).slice(0, 200), st = stream == null ? null : Number(stream);
            if (via === 'log') Object.assign(r, { log_channel: ch, log_stream: st, channel_name: channelName ? String(channelName).slice(0, 200) : null });
            if (via === 'chat' && owns === true && st != null) r.owns_stream = st;
            const room = via === 'log' && owns === true ? ch
                : r.log_channel && r.log_stream != null && r.owns_stream != null && Number(r.log_stream) === Number(r.owns_stream) ? r.log_channel : null;
            if (room) {
                await db.run('UPDATE relay_room_claims SET replaced_at = ? WHERE platform = ? AND channel = ? AND proven_at IS NOT NULL AND replaced_at IS NULL', [at, pf, room]);
                await db.run('UPDATE relay_room_claims SET channel = ?, channel_name = ?, proven_at = ?, elsewhere_at = NULL WHERE id = ?', [room, r.channel_name, at, row.id]);
            } else {
                // A sound command's copy names no room, so it says nothing about whose it is.
                const elsewhere = owns === true || via === 'sound' ? row.elsewhere_at : row.elsewhere_at || at;
                await db.run('UPDATE relay_room_claims SET log_channel = ?, log_stream = ?, owns_stream = ?, channel_name = ?, elsewhere_at = ? WHERE id = ?',
                    [r.log_channel, r.log_stream, r.owns_stream, r.channel_name, elsewhere, row.id]);
            }
            return true;
        });
    }

    /** This owner's latest code for the name: 'proven' (with its room) | 'elsewhere' | 'waiting' | 'expired' | 'none'. */
    async function state(owner, platform, name) {
        const row = owner ? await db.get('SELECT * FROM relay_room_claims WHERE subject_id = ? AND platform = ? AND name_key = ? ORDER BY id DESC LIMIT 1',
            [String(owner), platformOf(platform), nameKeyOf(name)]) : null;
        if (!row) return { state: 'none' };
        if (row.proven_at) return { state: 'proven', channel: row.channel };
        if (!(String(row.expires_at) > iso(now()))) return { state: 'expired' };
        // The copy that says whose room it is may come after the one that does not: a few seconds are left for it.
        return { state: row.elsewhere_at && Date.parse(row.elsewhere_at) <= now() - SETTLE_MS ? 'elsewhere' : 'waiting' };
    }

    /** The rooms this owner holds now. */
    const rooms = (owner) => db.all(`SELECT id, platform, channel, channel_name, name_key, proven_at FROM relay_room_claims
        WHERE subject_id = ? AND proven_at IS NOT NULL AND replaced_at IS NULL ORDER BY proven_at DESC`, [String(owner || '')]);

    /** This owner's proof of the room, or null; lock it inside a write's own transaction. */
    const proofOf = (owner, platform, channel, lock = false) => db.get(`SELECT id, channel, channel_name FROM relay_room_claims
        WHERE subject_id = ? AND platform = ? AND channel = ? AND proven_at IS NOT NULL AND replaced_at IS NULL${lock ? ' FOR UPDATE' : ''}`,
    [String(owner || ''), platformOf(platform), String(channel || '')]);

    return { issue, seen, state, rooms, proofOf };
}

module.exports = { createRoomClaims, ROOM_CODE_RE, SETTLE_MS };
