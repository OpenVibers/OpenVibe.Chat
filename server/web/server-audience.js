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

/** Distinct people who posted at least one live line in each room (and across the server). Chat server rooms keep
 *  their lines in room_messages (account user_id with subject_id when known); AI and agent rows are not people. */
async function chatterSets(rooms) {
    const ids = (Array.isArray(rooms) ? rooms : []).map((r) => Number(r && r.id)).filter((n) => Number.isInteger(n) && n > 0);
    const byRoom = new Map(ids.map((id) => [id, new Set()]));
    const all = new Set();
    if (!ids.length) return { byRoom, all };
    const rows = await db.all(`SELECT DISTINCT room_id, 'u:' || COALESCE(NULLIF(subject_id, ''), CAST(user_id AS text)) AS person
        FROM room_messages
        WHERE room_id IN (${ids.map(() => '?').join(',')})
          AND is_deleted = 0 AND user_id > 0 AND ai_member_id IS NULL AND agent_stream = false`, ids);
    for (const r of rows) {
        const id = Number(r.room_id);
        const set = byRoom.get(id);
        if (set) set.add(r.person);
        all.add(r.person);
    }
    return { byRoom, all };
}

/** Distinct people who opened each room (and the server, deduped across its rooms) in Chat's own audience rollup. */
async function openSets(rooms) {
    const ids = (Array.isArray(rooms) ? rooms : []).map((r) => Number(r && r.id)).filter((n) => Number.isInteger(n) && n > 0).map(String);
    const byRoom = new Map(ids.map((id) => [Number(id), new Set()]));
    const all = new Set();
    if (!ids.length) return { byRoom, all };
    const rows = await db.all(`SELECT room_key, person FROM room_audience_opens WHERE room_key IN (${ids.map(() => '?').join(',')})`, ids);
    for (const r of rows) {
        const id = Number(r.room_key);
        const set = byRoom.get(id);
        if (set) set.add(r.person);
        all.add(r.person);
    }
    return { byRoom, all };
}

/** The whole server's audience and each room's, from the same opener and chatter populations. */
async function audienceForServer(rooms, { serverViews = null, roomViews = null, opens = null } = {}) {
    const chat = await chatterSets(rooms);
    const local = opens || await openSets(rooms);
    const summarize = (mediaViews, openSet, chatters) => {
        const media = peopleOf(mediaViews);
        const localCount = openSet ? openSet.size : 0;
        const opened = media != null ? Math.max(media, localCount) : localCount;
        return summarizeAudience(opened, chatters.size, intersectionSize(openSet || new Set(), chatters) ?? 0);
    };
    const server = summarize(serverViews, local.all, chat.all);
    const out = (Array.isArray(rooms) ? rooms : []).map((r) => {
        const id = Number(r.id);
        const media = roomViews && (roomViews[String(id)] || roomViews[id]);
        const openSet = local.byRoom.get(id) || new Set();
        const sum = summarize(media, openSet, chat.byRoom.get(id) || new Set());
        return { id, slug: r.slug, channel: r.channel_slug || null, name: r.name, kind: r.kind, ...sum };
    });
    return { server, rooms: out };
}

module.exports = { FLOOR, summarizeAudience, audienceForServer, roomsOfServer, chatterSets, openSets, peopleOf };
