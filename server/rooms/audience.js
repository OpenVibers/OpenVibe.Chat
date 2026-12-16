'use strict';
/**
 * A room's audience — lurkers vs chatters (views plan step 5, Task 20, 12-16). This lives in Chat itself, not in
 * Media: the Media view store only gets the public `open` events from the page (window.OpenVibeViews.open).
 *
 * room_audience_opens keeps one row per room, UTC day and person who opened the room page: signed-in people are
 * 'u:<user id>', anonymous visitors are an HMAC of address and user agent with a day-rotating key (no address is
 * stored). Distinct people are counted once per day and across the 7-day window. A chatter is one of those people
 * who also sent a message in the room in the same window (room_messages); lurkers are the rest, so
 * opened = chatted + lurked. DMs are never noted here. Rows older than the 7-day window (8 days) are pruned so the
 * daily-salted anonymous keys are not kept forever.
 */
const crypto = require('crypto');
const db = require('../db/database');
const config = require('../config');

const DAY_MS = 86_400_000;
const OPEN_KEEP_DAYS = 8;
let pruneTimer = null;

function dayOf(ms) {
    return new Date(ms).toISOString().slice(0, 10);
}

function personKeyFor(user) {
    // A signed-in person is keyed by their canonical subject (what account export/erase match); a user id is only
    // the fallback when a caller has no subject. Anonymous rows are the day-salted hash and are never a person.
    if (user && typeof user.subject_id === 'string' && user.subject_id) return `u:${user.subject_id}`;
    if (user && user.id != null) return `u:${Number(user.id)}`;
    return null;
}

function anonymousKey(req, day) {
    const ip = String((req && req.ip) || '');
    const ua = String((req && req.headers && req.headers['user-agent']) || '');
    const secret = config.oauth.clientSecret || config.inbox.identityKey || 'openvibe-chat-audience';
    const hash = crypto.createHmac('sha256', `${secret}|${day}`).update(`${ip}|${ua}`).digest('hex').slice(0, 32);
    return `a:${hash}`;
}

function isCrawler(req) {
    try { return require('openvibe-shared/seo').isCrawler(String((req && req.headers && req.headers['user-agent']) || '')); } catch { return false; }
}

/** One open of a room page, once per person and UTC day; never throws into the page. */
async function noteOpen(req, roomKey, user, { now = Date.now() } = {}) {
    try {
        const key = String(roomKey == null ? '' : roomKey);
        if (!key || isCrawler(req)) return;
        const day = dayOf(now);
        const person = personKeyFor(user) || anonymousKey(req, day);
        await db.run('INSERT INTO room_audience_opens (room_key, day, person) VALUES (?, ?, ?) ON CONFLICT (room_key, day, person) DO NOTHING', [key, day, person]);
    } catch (err) {
        console.warn('[RoomAudience] open not noted:', err && err.message);
    }
}

async function openPeople(roomKey, today, since) {
    const rows = await db.all('SELECT day, person FROM room_audience_opens WHERE room_key = ? AND day >= ? AND day <= ?', [String(roomKey), since, today]);
    const todaySet = new Set();
    const weekSet = new Set();
    for (const r of rows) {
        weekSet.add(r.person);
        if (r.day === today) todaySet.add(r.person);
    }
    return { todaySet, weekSet };
}

async function chatterPeople(roomId, sinceDay) {
    const rows = await db.all("SELECT DISTINCT 'u:' || COALESCE(NULLIF(subject_id, ''), CAST(user_id AS text)) AS person FROM room_messages WHERE room_id = ? AND user_id > 0 AND created_at >= ?",
        [Number(roomId), `${sinceDay} 00:00:00`]);
    return new Set(rows.map((r) => r.person));
}

/** { today: { opened, chatted, lurked }, week: { opened, chatted, lurked } } for a room row. */
async function audienceOf(room, { now = Date.now() } = {}) {
    if (!room || room.id == null) return { today: { opened: 0, chatted: 0, lurked: 0 }, week: { opened: 0, chatted: 0, lurked: 0 } };
    const today = dayOf(now);
    const since = dayOf(now - 6 * DAY_MS);
    const { todaySet, weekSet } = await openPeople(room.id, today, since);
    const todayChatters = await chatterPeople(room.id, today);
    const weekChatters = await chatterPeople(room.id, since);
    const inSet = (people, set) => { let n = 0; for (const p of people) if (set.has(p)) n++; return n; };
    const shape = (openedSet, chatters) => { const opened = openedSet.size; const chatted = inSet(openedSet, chatters); return { opened, chatted, lurked: opened - chatted }; };
    return { today: shape(todaySet, todayChatters), week: shape(weekSet, weekChatters) };
}

/** Drop room-open rows older than 8 days: enough for the 7-day window, and the daily hash does not live forever. */
async function prune({ now = Date.now(), days = OPEN_KEEP_DAYS } = {}) {
    const cutoff = dayOf(now - days * DAY_MS);
    return Number(((await db.run('DELETE FROM room_audience_opens WHERE day < ?', [cutoff])) || {}).changes) || 0;
}

/** The server's periodic prune (server/index.js); off in tests, which call prune() themselves (as party-pool). */
function start({ intervalMs = 6 * 60 * 60 * 1000, log = console } = {}) {
    if (pruneTimer || config.nodeEnv === 'test') return;
    pruneTimer = setInterval(() => { prune().catch((err) => log.warn?.('[RoomAudience] prune failed:', err && err.message)); }, Math.max(60_000, intervalMs));
    if (pruneTimer.unref) pruneTimer.unref();
}
function stop() { if (pruneTimer) clearInterval(pruneTimer); pruneTimer = null; }

module.exports = { noteOpen, audienceOf, prune, start, stop, dayOf, personKeyFor, anonymousKey };
