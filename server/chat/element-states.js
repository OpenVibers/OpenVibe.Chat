'use strict';
/**
 * The element-state frames a Viewer Deck may have missed while it reconnected (Live public/js/viewer-deck.js).
 *
 * The deck draws an element's state from its element list (GET /api/channels/:name/elements) and then from
 * `element-state` frames in the channel's room. A refresh replaces the whole list, so a list read just before a
 * press committed (revision 2) lands after that press's frame (revision 3) and draws the older state; the
 * refresh then closes the deck's socket and opens a new one. Chat hands that new socket the frames the room had
 * in the last moments, the newest revision of each element, and the deck (which takes a frame not below the
 * revision it holds) ends on revision 3.
 *
 * Only the reconnect is covered, nothing longer: a frame is handed over for REPLAY_MS after it was broadcast,
 * the time a list read and a reconnect take. Chat does not know whether the streamer has since turned an element
 * off, removed it or closed the deck (that is Live's), so it keeps nothing that could outlive that for long:
 * past the window the deck's own next list is the answer. A channel's frames are also forgotten at once when
 * Live invalidates the channel or its owner (a rename, a deletion: the frame names the channel), and the
 * replay goes only to a socket joining the channel's live stream (the deck listens only while it is live).
 *
 * Revisions only go up: the highest revision seen of each element is kept (a number, no values) after its frame
 * expired or was dropped, so a late, lower revision is never handed over as the newest.
 *
 *   remember(channelUserId, frame, now)   keep the frame unless a higher revision of that element was seen
 *   idsFor(channelUserId, now)            the elements of the channel with a frame in the window
 *   frameFor(channelUserId, id, now)      that element's newest frame, as JSON, or null (expired or forgotten)
 *   forgetChannel(channelUserId, opts)    drop the channel's frames (Live's invalidation); { revisions: true } drops
 *                                         its revision numbers too (the account was erased)
 *
 * Nothing is saved and a restart forgets it. Bounded by count and by size, the least recently changed go first.
 */

const REPLAY_MS = 15 * 1000;
const MAX_ELEMENTS = 2000;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_REVISIONS = 20000;

const latest = new Map();      // `${channel}:${element_id}` → { channel, id, revision, json, at }, oldest change first
const revisions = new Map();   // `${channel}:${element_id}` → { channel, revision }, the highest seen, oldest first
let bytes = 0;

const channelOf = (v) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : null; };

function drop(key) {
    const kept = latest.get(key);
    if (!kept) return;
    latest.delete(key);
    bytes -= kept.json.length;
}

function remember(channelUserId, frame, now = Date.now()) {
    const channel = channelOf(channelUserId);
    if (!channel || !frame || typeof frame.element_id !== 'string' || !Number.isSafeInteger(frame.revision)) return false;
    const key = `${channel}:${frame.element_id}`;
    const seen = revisions.get(key);
    // A late frame never replaces a newer one, even one whose frame is gone (frames can arrive out of order).
    if (seen && seen.revision > frame.revision) return false;
    revisions.delete(key);
    revisions.set(key, { channel, revision: frame.revision });
    for (const k of revisions.keys()) { if (revisions.size <= MAX_REVISIONS) break; revisions.delete(k); }
    drop(key);
    const json = JSON.stringify(frame);
    latest.set(key, { channel, id: frame.element_id, revision: frame.revision, json, at: now });
    bytes += json.length;
    for (const k of latest.keys()) {
        if (latest.size <= MAX_ELEMENTS && bytes <= MAX_BYTES) break;
        drop(k);
    }
    return true;
}

const current = (kept, now) => !!kept && now - kept.at <= REPLAY_MS;

function idsFor(channelUserId, now = Date.now()) {
    const channel = channelOf(channelUserId);
    const out = [];
    if (!channel) return out;
    for (const [key, kept] of latest) {
        if (!current(kept, now)) { drop(key); continue; }
        if (kept.channel === channel) out.push(kept.id);
    }
    return out;
}

function frameFor(channelUserId, id, now = Date.now()) {
    const channel = channelOf(channelUserId);
    if (!channel) return null;
    const kept = latest.get(`${channel}:${id}`);
    return current(kept, now) ? kept.json : null;
}

function forgetChannel(channelUserId, { revisions: andRevisions = false } = {}) {
    const channel = channelOf(channelUserId);
    if (!channel) return;
    for (const [key, kept] of latest) if (kept.channel === channel) drop(key);
    if (andRevisions) for (const [key, seen] of revisions) if (seen.channel === channel) revisions.delete(key);
}

module.exports = { remember, idsFor, frameFor, forgetChannel, REPLAY_MS, MAX_ELEMENTS, MAX_BYTES, MAX_REVISIONS };
