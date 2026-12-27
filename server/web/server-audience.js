'use strict';
/**
 * A server owner's audience (views plan step 5, 12-16; the owner: "Only show real view counts to the creators and
 * admins"). Three cohorts, each said with its own window, never one number from mixed ones:
 *   - "All time": OpenVibe.Media's real people who opened public rooms (and the server's own ref), and the distinct
 *     people who posted in Chat's room_messages (all of its history);
 *   - "Last 7 days, signed in": the signed-in accounts that opened a room in Chat's own room_audience_opens rollup,
 *     which keeps only 8 days; "chatted" there is those of them who posted in those same days, "only read" those who did not
 *     (a reader whose last line is older than the window only read);
 *   - "Last 7 days, guests": guest visitor-days. A guest key rotates every UTC day (server/rooms/audience.js), so one
 *     guest who comes back on five days is five keys: the panel counts them as visitor-days, never as people and never
 *     toward a person floor. Private (invite-only) servers keep their whole audience in Chat and send nothing to Media.
 *
 * Honesty and privacy:
 *   - each of opened, chatted and only-read has its own 5-person floor: a sub-five count is hidden even when another
 *     metric reaches 5, and the whole line says "Fewer than 5 people" when nothing can be shown; guest visitor-days
 *     have the same floor of 5;
 *   - "only read" is derived only when opened, chatted and the overlap are all at or above the floor, so a hidden
 *     overlap or small count is never recovered by subtraction; it is the signed-in openers of the last 7 days who have
 *     not posted, never an all-time opener total minus a different population;
 *   - if Media's opens are below the chatters (people who chat through a relay never open the page), say
 *     "M chatted" alone: never a negative "only read";
 *   - only the server owner gets this (the settings route checks can.owner); DMs are never involved.
 */
const db = require('../db/database');

const FLOOR = 5;
/** Chat's own opens cover these UTC days (today and the six before): what its counts say, whatever the prune keeps. */
const RECENT_DAYS = 7;
const DAY_MS = 86_400_000;

function countOf(v) {
    if (v == null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

/** Media's real people count from a /counts answer (or a bare counts object). */
function peopleOf(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const counts = entry.counts && typeof entry.counts === 'object' ? entry.counts : entry;
    const real = counts.real && typeof counts.real === 'object' ? counts.real : null;
    return real ? countOf(real.people) : null;
}

function intersectionSize(a, b) {
    if (!(a instanceof Set) || !(b instanceof Set)) return null;
    let n = 0;
    for (const x of a) if (b.has(x)) n++;
    return n;
}

/**
 * { opened, chatted, onlyRead, hidden, line } for one room or the whole server.
 * `overlap` is the number of people who both opened and chatted; when omitted (counts from unrelated populations)
 * onlyRead is null instead of subtracting the chatter total from the opener total. `label` names the window.
 */
function summarizeAudience(opened, chatted, overlap = null, label = 'All time') {
    const openedSet = opened instanceof Set ? opened : null;
    const chattedSet = chatted instanceof Set ? chatted : null;
    const o = openedSet ? openedSet.size : countOf(opened);
    const c = chattedSet ? chattedSet.size : Math.max(0, countOf(chatted) || 0);
    let shared = null;
    if (openedSet && chattedSet) shared = intersectionSize(openedSet, chattedSet);
    else if (overlap instanceof Set) shared = openedSet ? intersectionSize(openedSet, overlap) : null;
    else if (overlap != null) shared = countOf(overlap);
    const shownOpened = o != null && o >= FLOOR ? o : null;
    const shownChatted = c >= FLOOR ? c : null;
    if (shownOpened == null && shownChatted == null) {
        return { opened: null, chatted: null, onlyRead: null, hidden: true, line: `${label}: Fewer than 5 people` };
    }
    let shownOnlyRead = null;
    if (shownOpened != null && shownChatted != null && shared != null && shared >= FLOOR) {
        const onlyRead = Math.max(0, o - shared);
        if (onlyRead >= FLOOR) shownOnlyRead = onlyRead;
    }
    const parts = [];
    if (shownOpened != null) parts.push(`${shownOpened} opened`);
    if (shownChatted != null) parts.push(`${shownChatted} chatted`);
    if (shownOnlyRead != null) parts.push(`${shownOnlyRead} only read`);
    return { opened: shownOpened, chatted: shownChatted, onlyRead: shownOnlyRead, hidden: false, line: `${label}: ${parts.join(', ')}` };
}

/** A server's rooms (channels) with the ids the view store uses. */
async function roomsOfServer(server) {
    if (!server || server.id == null) return [];
    return await db.all(`SELECT id, slug, channel_slug, name, kind, position FROM rooms
        WHERE server_id = ? AND archived_at IS NULL
        ORDER BY CASE kind WHEN 'call' THEN 1 ELSE 0 END, position, id`, [server.id]);
}

const CHAT_PERSON_SQL = `'u:' || COALESCE(NULLIF(subject_id, ''), CAST(user_id AS text))`;
const CHAT_ELIGIBLE_SQL = `is_deleted = 0 AND user_id > 0 AND ai_member_id IS NULL AND agent_stream = false`;

function roomIdList(rooms) {
    return [...new Set((Array.isArray(rooms) ? rooms : [])
        .map((r) => Number(r && r.id))
        .filter((n) => Number.isInteger(n) && n > 0))];
}

/**
 * Bounded SQL aggregates for the whole server and each room: at most one row per room (plus one total row per
 * query), never the populations loaded into in-memory Sets. Chatters are all of Chat's history; opens are the last
 * RECENT_DAYS UTC days, split into signed-in people (distinct, across the server's rooms for the total) and guest
 * visitor-days (distinct day and daily key: one guest on five days is five, a guest in two rooms on one day is one);
 * overlap is the distinct signed-in openers of those days who posted in those days too (an older line is not chatting).
 */
async function audienceCounts(rooms, { now = Date.now() } = {}) {
    const ids = roomIdList(rooms);
    const blank = () => ({ opened: 0, guestDays: 0, chatted: 0, overlap: 0 });
    const byRoom = new Map(ids.map((id) => [id, blank()]));
    if (!ids.length) return { byRoom, server: blank() };
    const keys = ids.map(String);
    const since = require('../rooms/audience').dayOf(now - (RECENT_DAYS - 1) * DAY_MS);
    // "Chatted" in the 7-day cohort is a post in those same days: an opener whose last line is a year old only read.
    const postedSince = `${since} 00:00:00`;
    const idPh = ids.map(() => '?').join(',');
    const keyPh = keys.map(() => '?').join(',');
    const countOfRow = (row) => {
        const n = row ? countOf(row.n) : null;
        return n == null ? 0 : n;
    };
    const SIGNED = "o.person NOT LIKE 'a:%'";
    const GUEST = "o.person LIKE 'a:%'";

    const chatRows = await db.all(`SELECT room_id, COUNT(DISTINCT ${CHAT_PERSON_SQL}) AS n
        FROM room_messages
        WHERE room_id IN (${idPh}) AND ${CHAT_ELIGIBLE_SQL}
        GROUP BY room_id`, ids);
    const chatAll = await db.all(`SELECT COUNT(DISTINCT ${CHAT_PERSON_SQL}) AS n
        FROM room_messages
        WHERE room_id IN (${idPh}) AND ${CHAT_ELIGIBLE_SQL}`, ids);
    const openRows = await db.all(`SELECT o.room_key,
            COUNT(DISTINCT CASE WHEN ${SIGNED} THEN o.person END) AS n,
            COUNT(DISTINCT CASE WHEN ${GUEST} THEN o.day || '|' || o.person END) AS g
        FROM room_audience_opens o
        WHERE o.room_key IN (${keyPh}) AND o.day >= ?
        GROUP BY o.room_key`, [...keys, since]);
    const openAll = await db.all(`SELECT
            COUNT(DISTINCT CASE WHEN ${SIGNED} THEN o.person END) AS n,
            COUNT(DISTINCT CASE WHEN ${GUEST} THEN o.day || '|' || o.person END) AS g
        FROM room_audience_opens o
        WHERE o.room_key IN (${keyPh}) AND o.day >= ?`, [...keys, since]);
    const overlapRows = await db.all(`SELECT o.room_key, COUNT(DISTINCT o.person) AS n
        FROM room_audience_opens o
        JOIN (
            SELECT DISTINCT room_id, ${CHAT_PERSON_SQL} AS person
            FROM room_messages
            WHERE room_id IN (${idPh}) AND ${CHAT_ELIGIBLE_SQL} AND created_at >= ?
        ) m ON CAST(m.room_id AS text) = o.room_key AND m.person = o.person
        WHERE o.room_key IN (${keyPh}) AND o.day >= ? AND ${SIGNED}
        GROUP BY o.room_key`, [...ids, postedSince, ...keys, since]);
    const overlapAll = await db.all(`SELECT COUNT(DISTINCT o.person) AS n
        FROM room_audience_opens o
        JOIN (
            SELECT DISTINCT ${CHAT_PERSON_SQL} AS person
            FROM room_messages
            WHERE room_id IN (${idPh}) AND ${CHAT_ELIGIBLE_SQL} AND created_at >= ?
        ) m ON m.person = o.person
        WHERE o.room_key IN (${keyPh}) AND o.day >= ? AND ${SIGNED}`, [...ids, postedSince, ...keys, since]);

    for (const row of chatRows) {
        const entry = byRoom.get(Number(row.room_id));
        if (entry) entry.chatted = countOfRow(row);
    }
    for (const row of openRows) {
        const entry = byRoom.get(Number(row.room_key));
        if (entry) { entry.opened = countOfRow(row); entry.guestDays = row.g == null ? 0 : (countOf(row.g) || 0); }
    }
    for (const row of overlapRows) {
        const entry = byRoom.get(Number(row.room_key));
        if (entry) entry.overlap = countOfRow(row);
    }
    return {
        byRoom,
        server: {
            opened: countOfRow(openAll[0]), guestDays: openAll[0] && openAll[0].g != null ? (countOf(openAll[0].g) || 0) : 0,
            chatted: countOfRow(chatAll[0]), overlap: countOfRow(overlapAll[0]),
        },
    };
}

/**
 * One room's or the whole server's audience from the three cohorts: Media's all-time people with Chat's all-time
 * chatters, the last days' signed-in openers (with how many of them have posted), and the guest visitor-days. Every
 * shown number is at or above the floor; `line` says each with its window.
 */
function summarizeCohorts(mediaViews, c) {
    const allTime = summarizeAudience(peopleOf(mediaViews), c.chatted, null);
    const recent = summarizeAudience(c.opened, c.overlap, c.overlap, `Last ${RECENT_DAYS} days, signed in`);
    const guestDays = c.guestDays >= FLOOR ? c.guestDays : null;
    const parts = [];
    if (!allTime.hidden) parts.push(allTime.line);
    if (!recent.hidden) parts.push(recent.line);
    if (guestDays != null) parts.push(`Last ${RECENT_DAYS} days, guests: ${guestDays} visitor-days`);
    const hidden = parts.length === 0;
    return {
        opened: allTime.opened, chatted: allTime.chatted, onlyRead: allTime.onlyRead,
        recent: { days: RECENT_DAYS, opened: recent.opened, chatted: recent.chatted, onlyRead: recent.onlyRead, guestVisitorDays: guestDays },
        hidden,
        line: hidden ? 'All time: Fewer than 5 people' : parts.join('; '),
    };
}

/** The whole server's audience and each room's, from the same opener and chatter populations. */
async function audienceForServer(rooms, { serverViews = null, roomViews = null, now = Date.now() } = {}) {
    const counts = await audienceCounts(rooms, { now });
    const server = summarizeCohorts(serverViews, counts.server);
    const out = (Array.isArray(rooms) ? rooms : []).map((r) => {
        const id = Number(r.id);
        const media = roomViews && (roomViews[String(id)] || roomViews[id]);
        const entry = counts.byRoom.get(id) || { opened: 0, guestDays: 0, chatted: 0, overlap: 0 };
        return { id, slug: r.slug, channel: r.channel_slug || null, name: r.name, kind: r.kind, ...summarizeCohorts(media, entry) };
    });
    return { server, rooms: out };
}

module.exports = { FLOOR, RECENT_DAYS, summarizeAudience, audienceForServer, audienceCounts, roomsOfServer, peopleOf };
