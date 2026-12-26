'use strict';
/**
 * Guest chat labels (plan 139, "Define privacy-safe guest chat pseudonyms"; the owner, 2026-11-21).
 *
 * A guest (no account) is `anon<N>` inside Chat: one number per address, the same in every room, every call and every
 * Live page, so the name alone links one person's visits across unrelated rooms. With CHAT_GUEST_LABELS=1 (off unless
 * set) what other people see instead is a label like `Guest-7Q4KM`:
 *   - the same for one guest in one room for one UTC day, so a conversation can follow who said what;
 *   - different in another room and on another day, so it links nothing across rooms or visits;
 *   - an HMAC under a server key of (room, day, anon id): it holds no address and cannot be turned back into one, or
 *     into the anon id, without the key;
 *   - a name only: nothing signs in, reads logs or asks the assistant with it. A moderator's /ban takes it, for the
 *     guest who is in that room now (chat-server findClientByAnonId).
 * Boundaries, for the rollout check: no new column, table or log. A line's saved name is its label (it was the anon
 * id) and every public read works the label out again from the row (publicRows, publicFrameJson), so older lines read
 * the same way and retention is the chat row's own; anon_id stays beside it server side, as before, for moderation
 * and the guest's own delete. The key is CHAT_GUEST_LABEL_KEY (32+ characters); without it a random key lives in memory only
 * and labels change when Chat restarts. Neither the key nor a label's input is ever logged or sent.
 */
const crypto = require('crypto');

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford base 32: no I, L, O or U to misread
const LABEL = /^Guest-[0-9A-HJKMNP-TV-Z]{5}$/i; // a moderator may type it in any case
const ANON = /^anon\d+$/i;

let memoryKey = null;
const enabled = () => process.env.CHAT_GUEST_LABELS === '1';

function key() {
    const set = process.env.CHAT_GUEST_LABEL_KEY;
    if (set && set.length >= 32) return set;
    if (!memoryKey) memoryKey = crypto.randomBytes(32);
    return memoryKey;
}

/** The room a line belongs to: a channel's room, else a stream, else Global. */
function scopeOf(m) {
    if (m && m.channel_user_id) return `c:${m.channel_user_id}`;
    if (m && m.stream_id) return `s:${m.stream_id}`;
    return 'g';
}

/** The UTC day of a line (ISO or Chat's 'YYYY-MM-DD HH:MM:SS' UTC), today when it has none. */
function dayOf(when) {
    const s = when == null ? '' : String(when);
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
    return new Date().toISOString().slice(0, 10);
}

function labelFor(anonId, scope, when) {
    const mac = crypto.createHmac('sha256', key()).update(`guest-label|${scope}|${dayOf(when)}|${anonId}`).digest();
    let n = mac.readUInt32BE(0), out = '';
    for (let i = 0; i < 5; i++) { out += ALPHABET[n & 31]; n >>>= 5; }
    return `Guest-${out}`;
}

const isLabel = (s) => typeof s === 'string' && LABEL.test(s);

/**
 * What others see of a guest's line: the label for its room and day, no anon id. Returns a copy when it changes
 * anything, the same object otherwise; an author with an account, a relayed name or a system line is untouched.
 */
function publicGuest(m) {
    if (!enabled() || !m || typeof m !== 'object' || Array.isArray(m) || m.user_id) return m;
    if (typeof m.anon_id === 'string' && m.anon_id) {
        const out = { ...m, username: labelFor(m.anon_id, scopeOf(m), m.timestamp) };
        delete out.anon_id;
        return out;
    }
    // A reply's preview carries the parent's saved name and no room: an old anon number reads as a plain guest.
    if (typeof m.username === 'string' && ANON.test(m.username) && !m.source_platform) return { ...m, username: 'Guest' };
    return m;
}

/** The name a connected guest goes by in its room today (its anon id while labels are off). */
function nameOf(client) {
    if (!client || client.user || !client.anonId) return client && client.anonId;
    if (!enabled()) return client.anonId;
    return labelFor(client.anonId, scopeOf({ channel_user_id: client.channelUserId, stream_id: client.streamId }), null);
}

/**
 * Who a chat line's speech is from (TTS, sounds): `user:<login>`, or for a guest `anon:<the name it goes by in its room>`.
 * It is the tts-audio frame's sender_key, which a guest's page matches against `anon:<its own name>` to skip its own
 * line, and the key of its per-chatter voice: with labels on it holds the label, never the anon number, so a guest's
 * voice and key change with the room and the day like its name does.
 */
function speakerKeyOf(client) {
    return client && client.user ? `user:${client.user.username}` : `anon:${nameOf(client)}`;
}

/**
 * With labels on, the key an admin's voice for this guest may have been set under before (`anon:<anon id>`, what Live's
 * panel used while labels were off), so it still speaks after the switch; null for an account or with labels off (the
 * speaker key is that key then). Server side only, in the queued request: it is never in a frame.
 */
function overrideKeyOf(client) {
    return enabled() && client && !client.user && client.anonId ? `anon:${client.anonId}` : null;
}

const ANON_KEY = /^anon:(anon\d+)$/i;

/**
 * A queued speech or sound made while labels were off (its key `anon:anon<N>`, its name the anon id: the queue keeps it
 * across a restart) as it plays with labels on: its key and its name become the guest's label for that room today, and
 * the old key is kept as `overrideKey` for the admin's voice. `scope` is the room (scopeOf). Anything else, or labels
 * off, comes back as it is.
 */
function relabelQueued(identityKey, payload, scope) {
    const m = enabled() && typeof identityKey === 'string' ? ANON_KEY.exec(identityKey) : null;
    if (!m || !payload || typeof payload !== 'object') return payload;
    const label = labelFor(m[1], scope, null);
    const out = { ...payload };
    if (typeof out.identityKey === 'string' && out.identityKey.toLowerCase() === identityKey.toLowerCase()) {
        out.identityKey = `anon:${label}`;
        if (!out.overrideKey) out.overrideKey = identityKey;
    }
    if (typeof out.username === 'string' && out.username.toLowerCase() === m[1].toLowerCase()) out.username = label;
    return out;
}

/**
 * The name a guest goes by in a voice call (call-server.js), for the participants: the label for that call today, its
 * anon id while labels are off. A call is its own room, so this label links nothing to the guest's chat lines either.
 */
function callNameOf(anonId, channelId) {
    if (!anonId || !enabled()) return anonId;
    return labelFor(anonId, `v:${channelId}`, null);
}

module.exports = { enabled, labelFor, isLabel, publicGuest, nameOf, speakerKeyOf, overrideKeyOf, relabelQueued, callNameOf, scopeOf };
