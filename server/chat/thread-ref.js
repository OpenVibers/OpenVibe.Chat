'use strict';

/**
 * Shared thread references for Chat's own rooms and stream rooms (plan-connected-content-1219 piece 1).
 * Server channels carry theirs from server/rooms/servers.js. One Crockford-base32 id after `thr_`,
 * minted once when the room is made and never reused.
 */
const crypto = require('node:crypto');

const THREAD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ROOM_KINDS = new Set(['community', 'call', 'system', 'party', 'agent_stream']);

const mintThreadId = () => `thr_${Array.from(crypto.randomBytes(26), (b) => THREAD_ALPHABET[b & 31]).join('')}`;

async function uniqueThreadId(db) {
    for (;;) {
        const id = mintThreadId();
        if (!(await db.get('SELECT 1 AS found FROM rooms WHERE thread_id = ?', [id]))) return id;
    }
}

/** The public thread reference for a room row, or null for server channels (servers.js shapes those) and rows without one. */
function threadOf(room) {
    if (!room || !room.thread_id || room.server_id || !ROOM_KINDS.has(room.kind)) return null;
    return {
        id: room.thread_id,
        kind: room.kind === 'agent_stream' ? 'stream-room' : 'room',
        owner: { service: 'chat', type: 'room', id: room.slug },
        views: ['channel'],
    };
}

/** Eligible room rows (never server channels) keep their existing valid thread id; a legacy row with none gets one persisted once. */
async function ensureRoomThreadId(db, room) {
    if (!room || room.thread_id || room.server_id || !ROOM_KINDS.has(room.kind)) return room;
    const id = await uniqueThreadId(db);
    await db.run('UPDATE rooms SET thread_id = ? WHERE id = ? AND thread_id IS NULL', [id, room.id]);
    const fresh = await db.get('SELECT thread_id FROM rooms WHERE id = ?', [room.id]);
    return fresh && fresh.thread_id ? { ...room, thread_id: fresh.thread_id } : room;
}

module.exports = { mintThreadId, uniqueThreadId, threadOf, ensureRoomThreadId, ROOM_KINDS };
