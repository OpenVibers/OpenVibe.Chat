/**
 * ai-routes.js — read API for chat AI insight, Chat's (/api/chat/ai/…, nginx sends /api/chat here).
 *
 * Live's server/ai/chat-ai-routes.js, moved (plan T3 step 2): the same six paths, query parameters,
 * response shapes, error codes and caching headers, reading Chat's own chat_ai_summaries /
 * chat_timeline_events (via the chat-ai job's read helpers) and Chat's ctx_* projections.
 *
 *   GET /global                    → { insight } (or null)
 *   GET /timeline                  → { events, hasMore }   ?before=ms&since=ms&q=&limit=
 *   GET /user/:id                  → { insight, streamer, user }
 *   GET /anon/:anonId              → { insight, user }      (anon id like "anon12345")
 *   GET /relay/:platform/:username → { insight, user }
 *   GET /timeline/:username        → the channel timeline shell
 *
 * Visibility is Live's: these six are public reads (Live put no auth in front of them; the UI only
 * offers the insight cards to staff). No Cache-Control, as Live, except the three that answer a person's
 * own notes: when the person (or a relayed name's proven owner) made them private only they see them, so those answers
 * are per viewer.
 * Live's server reads them as a stranger (server/chat/insight-client.js, cached 60 s).
 *
 * The captions and VOD-transcript routes in Live's file are Live's stream features (whisper, VOD
 * moments) and stay there.
 */
'use strict';

const express = require('express');
const router = express.Router();
const db = require('../db/database');
const ctx = require('../live-context');
const chatAi = require('../ai/chat-ai');
const globalTimeline = require('./global-timeline');
const relayNotes = require('../ai/relay-notes');
const { optionalAuth } = require('../auth/auth');
const PER_VIEWER = 'private, no-store';

router.get('/global', async (req, res) => {
    try {
        const insight = await chatAi.getGlobalInsight();
        res.json({ insight: insight || null });
    } catch (err) {
        res.status(500).json({ error: 'Failed to load global chat insight' });
    }
});

// The installed Live client uses before=<ms>, since=<ms>, q and limit.
// view=browser, or paging=cursor for the legacy shape, opts in to opaque continuation.
router.get('/timeline', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const legacy = req.query.view !== 'browser';
    const beforeOnly = legacy && req.query.paging !== 'cursor' && req.query.cursor == null;
    // Installed Live Classic and iframe fallback cannot offer a retry on 503.
    const retryTimeout = beforeOnly && req.query.timeout === 'retry';
    try {
        if (beforeOnly) {
            const opts = globalTimeline.legacyOptions(req.query);
            return res.json(await globalTimeline.browseLegacy({ ...opts, retryTimeout }));
        }
        const opts = globalTimeline.options(req.query);
        if (!opts) return res.status(400).json({ error: 'Invalid timeline filters' });
        const result = await globalTimeline.browse({ ...opts, legacy });
        if (result.expired) return res.status(409).json({ error: 'Timeline changed. Reload the first page.' });
        if (result.tooBroad) return res.status(422).json({ error: 'Choose a shorter period or narrower filters to sort this much history by popularity.' });
        if (legacy) return res.json({ events: result.events, hasMore: result.hasMore, nextCursor: result.nextCursor });
        if (!opts.cursor || req.query.overview === '1') result.overview = await require('./room-insight').globalOverview();
        return res.json(result);
    } catch (err) {
        if (retryTimeout && (err.code === 'timeline.deadline' || err.code === '57014')) {
            return res.status(503).json({ error: 'Timeline temporarily unavailable' });
        }
        res.status(500).json({ error: 'Failed to load timeline' });
    }
});

router.get('/user/:id', optionalAuth, async (req, res) => {
    try {
        const uid = parseInt(req.params.id, 10);
        if (!Number.isFinite(uid)) return res.status(400).json({ error: 'Invalid user id' });
        res.set('Cache-Control', PER_VIEWER);
        const user = await ctx.getUserById(uid);
        const insight = await chatAi.getUserInsight(uid, { viewerId: req.user ? req.user.id : null });
        // `streamer` (who they are as a broadcaster: overview + stream memories) is Live's stream
        // feature, not chat; Chat answers null for it (see README, For Opus). The key is kept so
        // the response shape matches Live's.
        res.json({
            insight: insight || null,
            streamer: null,
            user: user ? { id: user.id, username: user.username, display_name: user.display_name } : null,
        });
    } catch (err) {
        res.status(500).json({ error: 'Failed to load user chat insight' });
    }
});

// An anonymous chatter's insight, keyed by their stable anon_id ("anon<N>").
router.get('/anon/:anonId', async (req, res) => {
    try {
        const anonId = String(req.params.anonId || '');
        if (!/^anon\d+$/i.test(anonId)) return res.status(400).json({ error: 'Invalid anon id' });
        const insight = await chatAi.getAnonInsight(anonId);
        res.json({ insight: insight || null, user: { anon_id: anonId, username: anonId } });
    } catch (err) {
        res.status(500).json({ error: 'Failed to load anon chat insight' });
    }
});

// A bridged external (relay) chatter's insight, keyed by platform + username. A name proven on /logs/mine can make it
// private (only the owner, signed in, reads it) or off (server/ai/relay-notes.js); then strangers get insight: null.
router.get('/relay/:platform/:username', optionalAuth, async (req, res) => {
    try {
        res.set('Cache-Control', PER_VIEWER);
        const ru = await db.getRelayUser(req.params.platform, req.params.username);
        if (!ru) return res.json({ insight: null, user: null });
        const shown = await relayNotes.shownTo(ru.platform, ru.username, req.user ? req.user.subject_id : null);
        const insight = shown ? await chatAi.getRelayUserInsight(ru.id) : null;
        res.json({
            insight: insight || null,
            user: { platform: ru.platform, username: ru.display_name || ru.username, message_count: ru.message_count || 0, first_seen: ru.first_seen || null },
        });
    } catch (err) {
        res.status(500).json({ error: 'Failed to load relay chat insight' });
    }
});

// The channel page's AI timeline shell. Live's route fuses its streamer AI timeline (stream
// overviews, VOD moments, combined overview, session titles) with the chatter insight; the streamer
// half is Live's stream feature and Chat cannot build it (README, For Opus). Chat serves the chat
// half with Live's exact keys so the endpoint and the simple consumer keep working.
router.get('/timeline/:username', optionalAuth, async (req, res) => {
    try {
        res.set('Cache-Control', PER_VIEWER);
        const uname = String(req.params.username || '').trim();
        const user = await ctx.getUserByUsername(uname);
        if (!user) return res.status(404).json({ error: 'Channel not found' });
        const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
        const limit = Math.min(30, Math.max(1, parseInt(req.query.limit, 10) || 12));
        let chatInsight = null;
        try { chatInsight = await chatAi.getUserInsight(user.id, { viewerId: req.user ? req.user.id : null }) || null; } catch { chatInsight = null; }
        res.json({
            username: user.username,
            display_name: user.display_name || user.username,
            overview: undefined,     // Live's streamer overview — Live's feature (For Opus)
            chatInsight,
            combinedOverview: null,
            sessionCount: 0,
            momentCount: 0,
            generatedAt: null,
            index: undefined,
            sessions: [],
            offset, limit,
            hasMore: false,
        });
    } catch (err) {
        res.status(500).json({ error: 'Failed to load AI timeline' });
    }
});

module.exports = router;
