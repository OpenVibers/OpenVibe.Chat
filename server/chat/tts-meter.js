'use strict';
/**
 * Paid voices' characters, counted per provider and UTC month (12-10, the owner's $10 cap on Google Cloud).
 *
 * Chat sends text to Google Cloud Text-to-Speech itself, outside OpenVibe.AI's provider spend caps, and Google bills by
 * the character. take() reserves a line's characters before the call and says no once the month's cap would be passed;
 * the caller then speaks with the free local voice. The count is reserved, not refunded: a failed call still counts,
 * so the cap can only be reached early, never passed. A count that cannot be read or written says no too (money fails
 * closed), logged at most once in ten minutes.
 *
 *   take(provider, chars, cap) → true | false
 *   used(provider) → { month, chars }
 */
const db = require('../db/database');

const PROVIDERS = new Set(['google-cloud', 'amazon-polly']);
const monthOf = (now) => new Date(now).toISOString().slice(0, 7);
let warnedAt = 0;
function warn(err) {
    if (Date.now() - warnedAt < 10 * 60 * 1000) return;
    warnedAt = Date.now();
    console.warn(`[TTS] voice character count unavailable (${String(err && err.message || err).slice(0, 160)}): paid voices pause`);
}

async function take(provider, chars, cap, { now = Date.now(), d = db } = {}) {
    if (!PROVIDERS.has(provider)) throw new TypeError(`tts-meter: unknown provider ${provider}`);
    const n = Math.max(0, Math.ceil(Number(chars) || 0));
    const limit = Number(cap);
    if (!Number.isFinite(limit) || limit < 0) return false;
    if (n > limit) return false;
    const month = monthOf(now);
    try {
        const row = await d.get(
            `INSERT INTO tts_provider_usage (provider, month, chars, updated_at) VALUES (?, ?, ?, ?)
             ON CONFLICT (provider, month) DO UPDATE SET chars = tts_provider_usage.chars + excluded.chars, updated_at = excluded.updated_at
             WHERE tts_provider_usage.chars + excluded.chars <= ?
             RETURNING chars`, [provider, month, n, new Date(now).toISOString(), limit]);
        return !!row;
    } catch (err) {
        warn(err);
        return false;
    }
}

async function used(provider, { now = Date.now(), d = db } = {}) {
    const month = monthOf(now);
    const row = await d.get('SELECT chars FROM tts_provider_usage WHERE provider = ? AND month = ?', [provider, month]);
    return { month, chars: Number(row && row.chars) || 0 };
}

module.exports = { take, used, monthOf };
