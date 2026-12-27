'use strict';
/**
 * Live creates the Co-pilot room of a public or unlisted agent stream (Agent Streams S5, §1 and §7).
 *
 *   POST /internal/chat/agent-room   { agent_stream_id, owner_subject, name, close? }   chat.live_bridge.write
 *
 * The room's id is the stream's: agent:<ags_id>. It is made once (a private stream has no room at all),
 * and the banner says what the room is before anyone types: the AI agent reads this chat between steps.
 * `close: true` archives it when the stream ends: the room stays readable, but the Co-pilot reading is over.
 */
const express = require('express');
const serviceAuth = require('../net/service-auth');
const room = require('./agent-room');
const { threadOf } = require('./thread-ref');
const ctx = require('../live-context');

const router = express.Router();

router.post('/agent-room', serviceAuth.guard('chat.live_bridge.write'), async (req, res) => {
    try {
        const body = req.body || {};
        const id = room.roomIdOf(body.agent_stream_id);
        if (!id) return res.status(400).json({ error: 'That is not an agent stream id', code: 'agent_room.bad_stream_id' });
        if (body.close === true) {
            const existing = await room.roomByAgentId(id);
            if (existing) {
                const db = require('../db/database');
                const sv = require('../web/server-views');
                await db.tx(async () => {
                    await db.run('UPDATE rooms SET archived_at = ov_now() WHERE id = ?', [existing.id]);
                    await sv.queueOwnership(await sv.refsOfRooms([existing.id]));   // Media's binding for it ends with the archive
                });
                await sv.flushOwnershipOutbox().catch(() => false);
            }
            return res.json({ room: existing ? existing.slug : null, archived: true });
        }
        const owner = String(body.owner_subject || '').trim() || null;
        const name = String(body.name || '').trim().slice(0, 40) || id;
        const visibility = ['public', 'unlisted', 'private'].includes(body.visibility) ? body.visibility : 'public';
        const linkSecretHash = /^[a-f0-9]{64}$/.test(String(body.link_secret_hash || '')) ? body.link_secret_hash : null;
        if (visibility === 'unlisted' && !linkSecretHash) return res.status(400).json({ error: 'The unlisted link is missing', code: 'agent_room.link' });
        const existing = await room.roomByAgentId(id);
        if (visibility === 'private' && !existing) return res.json({ room: null, archived: false });
        if (owner && !require('./references').isSubject(owner)) return res.status(400).json({ error: 'Invalid owner', code: 'agent_room.owner' });
        if (existing?.owner_subject && owner && existing.owner_subject !== owner) return res.status(409).json({ error: 'Owner mismatch', code: 'agent_room.owner' });
        const user = owner ? await require('./references').one(null, owner) : null;
        if (user && existing?.owner_id && Number(existing.owner_id) !== Number(user.id)) return res.status(409).json({ error: 'Owner mismatch', code: 'agent_room.owner' });
        const made = await room.ensureRoom(id, { name, subject: owner, owner: user, visibility, linkSecretHash });
        res.status(200).json({ room: made.slug, id: made.id, banner: room.BANNER, kind: made.kind, archived: false, thread: visibility === 'private' ? null : threadOf(made) });
    } catch (err) {
        console.error('[Chat] the agent room failed:', err.message);
        res.status(500).json({ error: 'The room could not be made', code: 'agent_room.failed' });
    }
});

module.exports = router;
