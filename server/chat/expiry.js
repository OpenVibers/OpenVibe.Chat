/**
 * One reading of a chat line's expiry (chat_messages.auto_delete_at) for every writer and reader.
 *
 * The SQL readers go through datetime()/ov_ts(), which read a time without a zone as UTC; JavaScript's
 * Date.parse reads the same text as local time and accepts shapes the database cannot read at all. So a
 * writer stores one shape only, the UTC instant 'YYYY-MM-DDTHH:MM:SS.sssZ' (what toISOString gives and what
 * the WebSocket and REST sends already store), and a JavaScript reader asks this module, never Date.parse.
 * A value that is present but unreadable counts as expired, as it does in SQL (datetime() gives NULL and the
 * row is left out).
 */
'use strict';

// ISO 8601 date and time, 'T' or a space between, optional seconds and fraction, and 'Z', an offset or no zone (UTC).
const SHAPE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?(Z|[+-]\d{2}(?::?\d{2})?)?$/i;

/** Epoch milliseconds of an expiry; null when there is none; NaN when it cannot be read. */
function instant(value) {
    if (value == null || value === '') return null;
    if (typeof value !== 'string') return NaN;
    const m = SHAPE.exec(value.trim());
    if (!m) return NaN;
    const [, y, mo, d, hh, mi, ss = '0', frac = '', zone = 'Z'] = m;
    let t = Date.UTC(+y, +mo - 1, +d, +hh, +mi, +ss, frac ? Math.floor(Number(`0${frac}`) * 1000) : 0);
    const back = new Date(t);
    if (back.getUTCFullYear() !== +y || back.getUTCMonth() !== +mo - 1 || back.getUTCDate() !== +d
        || back.getUTCHours() !== +hh || back.getUTCMinutes() !== +mi || back.getUTCSeconds() !== +ss) return NaN;
    if (zone.toUpperCase() !== 'Z') {
        const digits = zone.slice(1).replace(':', '');
        const oh = +digits.slice(0, 2);
        const om = digits.length > 2 ? +digits.slice(2) : 0;
        if (oh > 23 || om > 59) return NaN;
        t -= (zone[0] === '-' ? -1 : 1) * (oh * 60 + om) * 60_000;
    }
    return Number.isFinite(t) ? t : NaN;
}

/** True when the value is absent or readable. */
function valid(value) {
    return !Number.isNaN(instant(value));
}

/** The stored shape: null for none, the UTC ISO instant otherwise. Throws a 400 on a value it cannot read. */
function normalize(value) {
    const t = instant(value);
    if (t === null) return null;
    if (Number.isNaN(t)) { const e = new Error('Invalid expiry'); e.status = 400; throw e; }
    return new Date(t).toISOString();
}

/** True when a line with this expiry must no longer be shown (an unreadable expiry fails closed). */
function expired(value, now = Date.now()) {
    const t = instant(value);
    if (t === null) return false;
    return !(t > now);
}

module.exports = { instant, valid, normalize, expired };
