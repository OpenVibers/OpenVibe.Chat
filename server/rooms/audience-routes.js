'use strict';
/**
 * GET /api/rooms/:id/audience — a room's opened / chatted / lurked numbers today and over 7 days (Task 20).
 * Only the room's owner, its moderators and admins (chat staff included) may read it; a stranger gets 403, and
 * someone signed out 401. `:id` is the room's numeric id or its slug. Never answers for DMs (they are not rooms).
 */
const express = require('express');
const router = express.Router();
const rooms = require('./rooms');
const audience = require('./audience');
const db = require('../db/database');
const { requireAuth } = require('../auth/auth');
const permissions = require('../auth/permissions');

async function roomByIdOrSlug(id) {
    const raw = String(id == null ? '' : id);
    if (/^\d+$/.test(raw)) return await db.get('SELECT * FROM rooms WHERE id = ? AND archived_at IS NULL', [Number(raw)]) || null;
    return await rooms.bySlug(raw);
}

router.get('/:id/audience', requireAuth, async (req, res) => {
    try {
        const room = await roomByIdOrSlug(req.params.id);
        if (!room || Number(room.assistant) === 1) return res.status(404).json({ error: 'Room not found' });
        const access = await rooms.access(room, req.user);
        const allowed = !!req.user && (access.moderate || access.manage || access.role === 'owner'
            || ['owner', 'admin', 'mod'].includes(access.server_role) || permissions.isAdmin(req.user));
        if (!allowed) return res.status(403).json({ error: 'Only the room\'s owner, its moderators and admins can see its audience' });
        res.set('Cache-Control', 'private, no-store');
        return res.json(await audience.audienceOf(room));
    } catch (err) {
        console.warn('[RoomAudience] read failed:', err && err.message);
        return res.status(500).json({ error: 'Failed to load room audience' });
    }
});

module.exports = router;
