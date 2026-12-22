'use strict';
/**
 * The newest state of each element, in memory, for the Viewer Deck (Live public/js/viewer-deck.js).
 *
 * The deck draws an element's state from its element list (GET /api/channels/:name/elements) and then from
 * `element-state` frames in the channel's room. A refresh replaces the whole list, so a list read just before
 * a press committed (revision 2) lands after that press's frame (revision 3) and draws the older state. Every
 * refresh also reopens the deck's socket and joins the room again, so Chat hands a joining socket the newest
 * frame of each of the channel's elements; the deck takes a frame whose revision is not below its own and
 * ends on revision 3.
 *
 *   remember(channelUserId, frame)   keep the frame unless a newer revision of that element is kept
 *   framesFor(channelUserId)         the kept frames of the channel's elements, as JSON
 *
 * Only what was already broadcast to everyone in the room is kept, nothing is saved, and a restart forgets
 * it (the deck's list is the answer then). Bounded by count and by size, the least recently changed go first.
 */

const MAX_ELEMENTS = 2000;
const MAX_BYTES = 32 * 1024 * 1024;

const latest = new Map();   // element_id → { channel, revision, json }, in the order they last changed
let bytes = 0;

function drop(id) {
    const kept = latest.get(id);
    if (!kept) return;
    latest.delete(id);
    bytes -= kept.json.length;
}

function remember(channelUserId, frame) {
    const channel = Number(channelUserId);
    if (!Number.isSafeInteger(channel) || !frame || typeof frame.element_id !== 'string') return false;
    const kept = latest.get(frame.element_id);
    // A late frame never replaces a newer one (frames for one element can arrive out of order).
    if (kept && kept.revision > frame.revision) return false;
    drop(frame.element_id);
    const json = JSON.stringify(frame);
    latest.set(frame.element_id, { channel, revision: frame.revision, json });
    bytes += json.length;
    for (const id of latest.keys()) {
        if (latest.size <= MAX_ELEMENTS && bytes <= MAX_BYTES) break;
        drop(id);
    }
    return true;
}

function framesFor(channelUserId) {
    const channel = Number(channelUserId);
    const out = [];
    if (!Number.isSafeInteger(channel)) return out;
    for (const kept of latest.values()) if (kept.channel === channel) out.push(kept.json);
    return out;
}

module.exports = { remember, framesFor, MAX_ELEMENTS, MAX_BYTES };
