'use strict';
/** The unlisted agent room's link gated read and post path. Chat keeps the
 * stream's link hash, so rotating the Live link immediately revokes old views. */
const crypto = require('node:crypto');
const express = require('express');
const { optionalAuth, requireAuth } = require('../auth/auth');
const db = require('../db/database');
const rooms = require('../rooms/rooms');
const agent = require('./agent-room');
const { threadOf, ensureRoomThreadId } = require('./thread-ref');
const poll = require('./agent-poll');
const config = require('../config');

const router = express.Router();
const defaultAccessCheck = async (id, secret) => {
    const url = `${config.live.internalUrl}/api/streams/agent/${encodeURIComponent(id)}/chat-access${secret ? `?k=${encodeURIComponent(secret)}` : ''}`;
    try {
        const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(config.live.requestTimeoutMs), cache: 'no-store' });
        return res.ok ? (await res.json()).visibility : null;
    } catch { return null; }
};
let accessCheck = defaultAccessCheck;

async function visible(req, res) {
    const id = agent.roomIdOf(req.params.id);
    const room = id && await agent.roomByAgentId(id);
    if (!room) { res.status(404).json({ error: 'No such room' }); return null; }
    const secret = String(req.query.k || '');
    const liveVisibility = await accessCheck(req.params.id, secret);
    if (!['public', 'unlisted'].includes(liveVisibility)) { res.status(404).json({ error: 'No such room' }); return null; }
    const access = await rooms.access(room, req.user || null);
    if (liveVisibility === 'unlisted' && !access.read) {
        const saved = await db.get('SELECT link_secret_hash FROM agent_room_identities WHERE room_id = ?', [room.id]);
        const hash = crypto.createHash('sha256').update(secret).digest('hex');
        if (!/^[A-Za-z0-9_-]{22}$/.test(secret) || !saved || !/^[a-f0-9]{64}$/.test(String(saved.link_secret_hash || '')) ||
            !crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(saved.link_secret_hash))) {
            res.status(404).json({ error: 'No such room' }); return null;
        }
    }
    if (access.role === 'blocked') { res.status(404).json({ error: 'No such room' }); return null; }
    res.set('Cache-Control', 'no-store');
    return { room: await ensureRoomThreadId(db, room), access };
}

function error(res, err) {
    if (err instanceof rooms.RoomError) return res.status(err.status).json({ error: err.message, code: err.code });
    console.error('[Agent room]', err && err.message);
    return res.status(500).json({ error: 'The room could not be read' });
}

router.get('/:id', optionalAuth, async (req, res) => {
    try {
        const found = await visible(req, res); if (!found) return;
        res.json({ room: found.room.slug, thread: threadOf(found.room), can: { read: true, post: !!req.user && !rooms.siteBanned(req.user) }, role: found.access.role || null });
    } catch (err) { error(res, err); }
});

router.get('/:id/messages', optionalAuth, async (req, res) => {
    try {
        const found = await visible(req, res); if (!found) return;
        const messages = await rooms.history(found.room, { after: req.query.after || null, limit: 100 });
        res.json({ messages });
    } catch (err) { error(res, err); }
});

router.post('/:id/messages', requireAuth, async (req, res) => {
    try {
        const found = await visible(req, res); if (!found) return;
        const message = await rooms.post(found.room, req.user, req.body && req.body.message, { agentView: true });
        res.status(201).json({ message });
    } catch (err) { error(res, err); }
});

router.delete('/:id/messages/:message', requireAuth, async (req, res) => {
    try {
        const found = await visible(req, res); if (!found) return;
        const id = await rooms.deleteMessage(found.room, req.user, Number(req.params.message));
        res.json({ ok: true, id });
    } catch (err) { error(res, err); }
});

// ── The agent's poll, for the people watching (plan 7.10, 12-09) ──────────────────────────────────────────────────
// The Co-pilot room is stored private and read through this gate, so a viewer of the public or unlisted stream could
// not see or vote in the agent's poll (the members' route reads rooms.access). The embed on Live shows the poll here:
// the open one with its counts so far, or the last result for ten minutes; a signed-in viewer votes (one vote each,
// pressing again changes it). Who voted for what is never shown.
const RESULT_SHOWN_MS = 10 * 60_000;
async function pollFor(room, user) {
    let row = await poll.openPoll(room.id);
    if (!row) {
        row = await db.get('SELECT * FROM agent_room_polls WHERE room_id = ? ORDER BY opened_at DESC LIMIT 1', [room.id]) || null;
        if (row && (row.state === 'open' || !row.closed_at || Date.now() - new Date(row.closed_at).getTime() > RESULT_SHOWN_MS)) row = null;
    }
    if (!row) return { poll: null, mine: null };
    const mine = user ? await db.get('SELECT option_id FROM agent_room_poll_votes WHERE poll_id = ? AND user_id = ?', [String(row.id), Number(user.id) || 0]) : null;
    return { poll: poll.pollView({ ...row, room_slug: room.slug }, await poll.votesOf(row.id)), mine: mine ? String(mine.option_id) : null };
}

router.get('/:id/poll', optionalAuth, async (req, res) => {
    try {
        const found = await visible(req, res); if (!found) return;
        res.json(await pollFor(found.room, req.user || null));
    } catch (err) { error(res, err); }
});

router.post('/:id/poll/vote', requireAuth, async (req, res) => {
    try {
        const found = await visible(req, res); if (!found) return;
        if (rooms.siteBanned(req.user)) return res.status(403).json({ error: 'Your account is banned from chat', code: 'rooms.banned' });
        const row = await poll.openPoll(found.room.id);
        if (!row) return res.status(409).json({ error: 'The poll has closed', code: 'agent_poll.not_open' });
        const r = await poll.castVote({ poll: row, user: req.user, optionId: String((req.body || {}).option || '') });
        if (!r.ok) return res.status(409).json({ error: 'That vote did not count', code: r.code });
        res.json(await pollFor(found.room, req.user));
    } catch (err) { error(res, err); }
});

module.exports = { router, visible, _setAccessCheck: (fn) => { accessCheck = fn || defaultAccessCheck; } };
