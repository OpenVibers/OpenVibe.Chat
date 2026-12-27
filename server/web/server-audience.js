'use strict';
/**
 * A server owner's audience (views plan step 5, 12-16; the owner: "Only show real view counts to the creators and
 * admins"). OpenVibe.Media counts the all-time real people who opened public rooms; Chat also records every room
 * open in its own room_audience_opens rollup and counts distinct people who posted in room_messages. Private
 * (invite-only) servers keep their whole audience in Chat and send nothing to Media.
 *
 * Honesty and privacy:
 *   - each of opened, chatted and only-read has its own 5-person floor: a sub-five count is hidden even when another
 *     metric reaches 5, and the whole line says "Fewer than 5 people" when both opened and chatted are hidden;
 *   - "only read" is the openers who did not post (opened minus the real overlap of openers and chatters), never
 *     openers minus an unrelated chatter total; it is derived only when opened, chatted and the overlap are all at
 *     or above the floor, so a hidden overlap or small count is never recovered by subtraction; when the overlap is
 *     unknown the line omits "only read";
 *   - if Media's opens are below the chatters (people who chat through a relay never open the page), say
 *     "M chatted" alone — never a negative "only read";
 *   - only the server owner gets this (the settings route checks can.owner); DMs are never involved.
 */
const db = require('../db/database');

const FLOOR = 5;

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
 * onlyRead is null instead of subtracting the chatter total from the opener total.
 */
function summarizeAudience(opened, chatted, overlap = null) {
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
        return { opened: null, chatted: null, onlyRead: null, hidden: true, line: 'All time: Fewer than 5 people' };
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
    return { opened: shownOpened, chatted: shownChatted, onlyRead: shownOnlyRead, hidden: false, line: `All time: ${parts.join(', ')}` };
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
 * query), never the all-time opener/chatter populations loaded into in-memory Sets. Counts for the server are
 * distinct across all of its rooms, and overlap is the distinct people who both opened and chatted.
 */
async function audienceCounts(rooms) {
    const ids = roomIdList(rooms);
    const byRoom = new Map(ids.map((id) => [id, { opened: 0, chatted: 0, overlap: 0 }]));
    if (!ids.length) return { byRoom, server: { opened: 0, chatted: 0, overlap: 0 } };
    const keys = ids.map(String);
    const idPh = ids.map(() => '?').join(',');
    const keyPh = keys.map(() => '?').join(',');
    const countOfRow = (row) => {
        const n = row ? countOf(row.n) : null;
        return n == null ? 0 : n;
    };

    const chatRows = await db.all(`SELECT room_id, COUNT(DISTINCT ${CHAT_PERSON_SQL}) AS n
        FROM room_messages
        WHERE room_id IN (${idPh}) AND ${CHAT_ELIGIBLE_SQL}
        GROUP BY room_id`, ids);
    const chatAll = await db.all(`SELECT COUNT(DISTINCT ${CHAT_PERSON_SQL}) AS n
        FROM room_messages
        WHERE room_id IN (${idPh}) AND ${CHAT_ELIGIBLE_SQL}`, ids);
    const openRows = await db.all(`SELECT room_key, COUNT(DISTINCT person) AS n
        FROM room_audience_opens
        WHERE room_key IN (${keyPh})
        GROUP BY room_key`, keys);
    const openAll = await db.all(`SELECT COUNT(DISTINCT person) AS n
        FROM room_audience_opens
        WHERE room_key IN (${keyPh})`, keys);
    const overlapRows = await db.all(`SELECT o.room_key, COUNT(DISTINCT o.person) AS n
        FROM room_audience_opens o
        JOIN (
            SELECT DISTINCT room_id, ${CHAT_PERSON_SQL} AS person
            FROM room_messages
            WHERE room_id IN (${idPh}) AND ${CHAT_ELIGIBLE_SQL}
        ) m ON CAST(m.room_id AS text) = o.room_key AND m.person = o.person
        WHERE o.room_key IN (${keyPh})
        GROUP BY o.room_key`, [...ids, ...keys]);
    const overlapAll = await db.all(`SELECT COUNT(DISTINCT o.person) AS n
        FROM room_audience_opens o
        JOIN (
            SELECT DISTINCT ${CHAT_PERSON_SQL} AS person
            FROM room_messages
            WHERE room_id IN (${idPh}) AND ${CHAT_ELIGIBLE_SQL}
        ) m ON m.person = o.person
        WHERE o.room_key IN (${keyPh})`, [...ids, ...keys]);

    for (const row of chatRows) {
        const entry = byRoom.get(Number(row.room_id));
        if (entry) entry.chatted = countOfRow(row);
    }
    for (const row of openRows) {
        const entry = byRoom.get(Number(row.room_key));
        if (entry) entry.opened = countOfRow(row);
    }
    for (const row of overlapRows) {
        const entry = byRoom.get(Number(row.room_key));
        if (entry) entry.overlap = countOfRow(row);
    }
    return {
        byRoom,
        server: { opened: countOfRow(openAll[0]), chatted: countOfRow(chatAll[0]), overlap: countOfRow(overlapAll[0]) },
    };
}

/** Count override shape (`{ byRoom, all }`) accepted by audienceForServer; Sets count by size, numbers as-is. */
function injectedOpenCounts(rooms, opens) {
    const sizeOf = (v) => {
        if (v instanceof Set || v instanceof Map) return v.size;
        if (v && typeof v === 'object' && typeof v.size === 'number') return countOf(v.size) || 0;
        return countOf(v) || 0;
    };
    const ids = roomIdList(rooms);
    const byRoom = new Map();
    for (const id of ids) {
        const raw = opens.byRoom instanceof Map ? opens.byRoom.get(id) : (opens.byRoom && opens.byRoom[id]);
        byRoom.set(id, { opened: sizeOf(raw), chatted: 0, overlap: null });
    }
    return { injected: true, byRoom, server: { opened: sizeOf(opens.all), chatted: 0, overlap: null } };
}

/** The whole server's audience and each room's, from the same opener and chatter populations. */
async function audienceForServer(rooms, { serverViews = null, roomViews = null, opens = null } = {}) {
    const counts = await audienceCounts(rooms);
    const injected = opens && typeof opens === 'object' ? injectedOpenCounts(rooms, opens) : null;
    const summarize = (mediaViews, openCount, chatCount, overlapCount) => {
        const media = peopleOf(mediaViews);
        const localCount = openCount == null ? 0 : openCount;
        const opened = media != null ? Math.max(media, localCount) : localCount;
        // The overlap is Chat's own cohort (room_audience_opens: pruned after 8 days, guests included), so it only
        // subtracts from Chat's own opened count. When Media's all-time people are the larger number, the two are
        // different populations and "only read" is left out rather than inflated.
        const localOpened = media == null || media <= localCount;
        return summarizeAudience(opened, chatCount == null ? 0 : chatCount, localOpened ? overlapCount : null);
    };
    const serverOpen = injected ? injected.server.opened : counts.server.opened;
    const server = summarize(serverViews, serverOpen, counts.server.chatted, injected ? null : counts.server.overlap);
    const out = (Array.isArray(rooms) ? rooms : []).map((r) => {
        const id = Number(r.id);
        const media = roomViews && (roomViews[String(id)] || roomViews[id]);
        const entry = counts.byRoom.get(id) || { opened: 0, chatted: 0, overlap: 0 };
        const openCount = injected ? injected.byRoom.get(id).opened : entry.opened;
        const sum = summarize(media, openCount, entry.chatted, injected ? null : entry.overlap);
        return { id, slug: r.slug, channel: r.channel_slug || null, name: r.name, kind: r.kind, ...sum };
    });
    return { server, rooms: out };
}

module.exports = { FLOOR, summarizeAudience, audienceForServer, audienceCounts, roomsOfServer, peopleOf };
