'use strict';
/**
 * Anons' chat has no daily end (the owner, 2026-12-29: "it shouldnt limit anon chats"). An anon writes in global chat and in the
 * stream chats that allow anons as often as an account does: a line a second, the repeat guard, the filters, bans and each
 * channel's own rules are what holds a flood back (chat-server handleChatMessage).
 *
 * What was a cap from 2026-11-20 on (20 messages and 3 links a day each, 5,000 for all of them) is a brake for a flood nothing
 * else stops: off, and set by hand in the service's settings, a number above 0 each: CHAT_GUEST_MESSAGES_PER_DAY,
 * CHAT_GUEST_LINKS_PER_DAY, CHAT_GUEST_MESSAGES_PER_DAY_ALL. Counts are in memory under keyed hashes (a key made at start,
 * never an address in the clear) and start again with the day, or a restart.
 */
const crypto = require('crypto');

const LINK = /\bhttps?:\/\/|\bwww\.[a-z0-9-]+\.[a-z]/i;
/** A number above 0 is a cap; nothing, 0 and anything else is none. */
const cap = (v) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n > 0 ? n : Infinity; };

function createGuestCaps({
    perDay = cap(process.env.CHAT_GUEST_MESSAGES_PER_DAY),
    linksPerDay = cap(process.env.CHAT_GUEST_LINKS_PER_DAY),
    allPerDay = cap(process.env.CHAT_GUEST_MESSAGES_PER_DAY_ALL),
    now = Date.now,
} = {}) {
    const secret = crypto.randomBytes(32);
    const hash = (s) => crypto.createHmac('sha256', secret).update(String(s)).digest('base64url').slice(0, 22);
    let day = '', guests = new Map(), all = 0;
    const roll = () => {
        const d = new Date(now()).toISOString().slice(0, 10);
        if (d !== day) { day = d; guests = new Map(); all = 0; }
    };

    /** Counts a guest's message, or says why it may not go (the words for the guest). */
    function take(address, text) {
        roll();
        if (all >= allPerDay) return 'Anon chat is resting until tomorrow. Sign in (free) to keep chatting.';
        const k = hash(address || 'unknown');
        const g = guests.get(k) || { n: 0, links: 0 };
        if (g.n >= perDay) return `That was today's ${perDay} anon messages. Sign in (free) to keep chatting.`;
        const linked = LINK.test(String(text || ''));
        if (linked && g.links >= linksPerDay) return `Anons can share ${linksPerDay} links a day. Sign in (free) to share more.`;
        g.n += 1; if (linked) g.links += 1; all += 1;
        guests.set(k, g);
        return null;
    }
    /** What is left today for this guest (null when it was never counted). */
    function left(address) {
        roll();
        const g = guests.get(hash(address || 'unknown'));
        return g ? Math.max(0, perDay - g.n) : null;
    }
    return { take, left, stats: () => { roll(); return { day, guests: guests.size, messages: all }; } };
}

module.exports = { createGuestCaps, LINK };
