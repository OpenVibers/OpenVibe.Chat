/**
 * OpenVibe.Chat — Chat API Routes (moved from OpenVibe.Live server/chat/routes.js, W6)
 *
 * Same paths, bodies and responses as Live's /api/chat. Messages are Chat's; authors, streams,
 * slots, cosmetics, tags, settings and profile cards are Live's and come through live-context.
 * 
 * POST /api/chat/send                  - Post a message to global chat (bots; API tokens need the chat scope)
 * GET  /api/chat/:streamId/history   - Get chat history for a stream
 * GET  /api/chat/:streamId/users     - Get users in chat
 * GET  /api/chat/search              - Search chat messages
 * GET  /api/chat/user/:userId/history - Get a user's chat history
 * GET  /api/chat/user/:username/profile - Get user profile card data
 */
const express = require('express');
const cache = require('openvibe-shared/cache-policy');
const db = require('../db/database');
const ctx = require('../live-context');
const { optionalAuth, requireAuth } = require('../auth/auth');
const permissions = require('../auth/permissions');
const historyStore = require('./history-store');
const streamEvents = require('./stream-events');
const linkCards = require('./link-cards');
const networkBlocks = require('./network-blocks');
const { limits } = require('../net/actor-limits');
const { positiveInt, pageInt } = require('./route-params');
const messageEdits = require('./message-edits');
const { publicRows } = require('./public-rows');

/**
 * A signed-in reader does not get the lines of people they blocked on the network (one-way; only
 * their own view: network-blocks.js). Pages and cursor reads alike; latest_id and deleted_ids stay
 * the room's, so the reader's cursor moves on as everyone's does. Such answers are per reader.
 */
async function withoutBlocked(req, res, rows) {
    if (!req.user) return rows;
    res.set('Cache-Control', cache.htmlHeaders({ private: true }));
    const hidden = await networkBlocks.blockedUserIds(req.user);
    if (!hidden.size) return rows;
    return rows.filter((m) => !(m.user_id && hidden.has(Number(m.user_id))));
}

/** The reader's address as the chat server knows it (a guest is their address's number). */
const chatServerIp = (req) => require('./chat-server').getClientIp(req);

const router = express.Router();

// Per-actor limits (net/actor-limits.js): reads take the defaults at app.js; these are tighter.
// GIF search and trending: each one is a call to Tenor or Giphy on the site's key, whose quota every
// viewer shares. The picker waits 300 ms after each keystroke, so a person searching sends a few a minute.
const gifLimit = limits('chat.gif.search', { minute: 60, hour: 600 });
// Searching or exporting chat logs scans chat_messages: a person or staff member browsing pages asks
// a few a minute; an export writes up to the whole range at once.
const searchLimit = limits('chat.search', { minute: 30, hour: 600 });
const exportLimit = limits('chat.export', { minute: 5, hour: 30 });

// ── Staff reading other people's logs is audited (WS-I task 7) ───────────────
// A staff member viewing, searching or exporting someone else's chat logs is recorded like any other
// moderation action (moderation_actions → chat.moderation.action → the network audit log, ADR-022).
// A person reading their own lines, or a streamer their own stream's, is not.
async function auditLogAccess(req, action_type, { scope_type = 'site', scope_id = null, target_user_id = null, details = {} } = {}) {
    try {
        await db.logModerationAction({ scope_type, scope_id, actor_user_id: req.user.id, target_user_id, action_type, details });
    } catch (err) {
        console.warn('[Chat] log access audit failed:', err.message);
    }
}
// A CSV cell: quoted when needed, and text (not a formula) when it starts with = + - @ in a spreadsheet.
function csvCell(v) {
    let s = v == null ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}


/**
 * Load the cosmetics/tags of every author in these rows (one batched call for the misses), waiting at
 * most DECOR_WAIT_MS: they are Live's, and history and sending never wait on a slow or hung Live.
 */
const DECOR_WAIT_MS = 1500;
async function loadDecor(rows) {
    const ids = (rows || []).map((m) => m && m.user_id).filter(Boolean);
    if (!ids.length) return;
    let timer;
    try { await Promise.race([ctx.ensureDecor(ids), new Promise((r) => { timer = setTimeout(r, DECOR_WAIT_MS); if (timer.unref) timer.unref(); })]); } catch { /* history still renders */ } finally { clearTimeout(timer); }
}

/**
 * Attach each author's CURRENT cosmetics (name/particle/hat effects) + tag to
 * history rows, so historical messages render with the same effects as live ones
 * (chat_messages doesn't persist cosmetics). Cached per user_id within the batch.
 */
function enrichMessagesWithCosmetics(messages) {
    // Live's monetization/cosmetics + game/tags, through live-context (see loadDecor).
    const cosmetics = { getCosmeticProfile: (id) => ctx.getCosmeticProfile(id) };
    const tags = { getTagProfile: (id) => ctx.getTagProfile(id) };
    if (!Array.isArray(messages)) return messages;
    const profileCache = new Map();
    for (const m of messages) {
        if (!m || !m.user_id) continue;
        let prof = profileCache.get(m.user_id);
        if (!prof) {
            prof = {};
            try { if (cosmetics) Object.assign(prof, cosmetics.getCosmeticProfile(m.user_id) || {}); } catch { /* */ }
            try { if (tags) prof.tag = tags.getTagProfile(m.user_id) || null; } catch { /* */ }
            profileCache.set(m.user_id, prof);
        }
        if (prof.nameFX) m.nameFX = prof.nameFX;
        if (prof.particleFX) m.particleFX = prof.particleFX;
        if (prof.hatFX) m.hatFX = prof.hatFX;
        if (prof.badgeFX) m.badgeFX = prof.badgeFX;   // a community badge (the Workshop): its Media image
        if (prof.tag) m.tag = prof.tag;
    }
    return messages;
}

const relayVisibility = require('./relay-visibility');

const MIN_SELF_DELETE_MINUTES = 3;
const MAX_SELF_DELETE_MINUTES = 10080;
// KLIPY (12-05): Tenor's API closed on 2026-06-30 and stopped new keys in January, so GIF search answered 503 on every
// site. KLIPY's key comes from the environment (CHAT_KLIPY_API_KEY) or the setting; it is the default when present.
const GIF_ALLOWED_PROVIDERS = new Set(['klipy', 'tenor', 'giphy']);
const klipyKey = () => String(process.env.CHAT_KLIPY_API_KEY || ctx.getSetting('gif_klipy_api_key') || '').trim();
const defaultGifProvider = () => (klipyKey() ? 'klipy' : ctx.getSetting('gif_tenor_api_key') ? 'tenor' : (ctx.getSetting('gif_giphy_api_key') ? 'giphy' : null));
/** KLIPY asks for a stable, anonymous id per person (its per-user ranking and limits): a hash, never the id itself. */
const klipyCustomer = (req) => require('crypto').createHash('sha256').update(`ov-gif:${(req.user && (req.user.id || req.user.sub)) || req.ip || 'guest'}`).digest('hex').slice(0, 32);

function getGifProviderConfig(provider) {
    if (provider === 'klipy') {
        const key = klipyKey();
        return { key, trendingUrl: `https://api.klipy.com/api/v1/${encodeURIComponent(key)}/gifs/trending`, searchUrl: `https://api.klipy.com/api/v1/${encodeURIComponent(key)}/gifs/search` };
    }
    if (provider === 'giphy') {
        return {
            key: ctx.getSetting('gif_giphy_api_key') || '',
            trendingUrl: 'https://api.giphy.com/v1/gifs/trending',
            searchUrl: 'https://api.giphy.com/v1/gifs/search',
        };
    }
    return {
        key: ctx.getSetting('gif_tenor_api_key') || '',
        trendingUrl: 'https://tenor.googleapis.com/v2/featured',
        searchUrl: 'https://tenor.googleapis.com/v2/search',
    };
}

function normalizeGifProvider(provider) {
    const normalized = String(provider || defaultGifProvider() || 'klipy').trim().toLowerCase();
    return GIF_ALLOWED_PROVIDERS.has(normalized) ? normalized : (defaultGifProvider() || 'klipy');
}

function mapGifResults(provider, payload) {
    if (provider === 'klipy') {
        const items = Array.isArray(payload?.data?.data) ? payload.data.data : [];
        return items.map((item) => {
            const f = item?.file || {};
            const tiny = f.sm?.gif?.url || f.xs?.gif?.url || f.md?.gif?.url || '';
            const full = f.md?.gif?.url || f.hd?.gif?.url || tiny;
            return {
                id: item?.id != null ? String(item.id) : null,
                preview_url: tiny,
                full_url: full,
                width: f.md?.gif?.width || f.sm?.gif?.width || null,
                height: f.md?.gif?.height || f.sm?.gif?.height || null,
                title: item?.title || item?.slug || 'GIF',
                provider: 'klipy',
                source_url: item?.slug ? `https://klipy.com/gifs/${item.slug}` : full,
            };
        }).filter((item) => item.preview_url && item.full_url);
    }
    if (provider === 'giphy') {
        const items = Array.isArray(payload?.data) ? payload.data : [];
        return items.map((item) => {
            const tiny = item?.images?.fixed_width_small?.url || item?.images?.preview_gif?.url || item?.images?.fixed_width?.url || '';
            const full = item?.images?.original?.url || item?.images?.fixed_width?.url || tiny;
            return {
                id: item?.id || null,
                preview_url: tiny,
                full_url: full,
                title: item?.title || item?.slug || 'GIF',
                provider: 'giphy',
                source_url: item?.url || full,
            };
        }).filter((item) => item.preview_url && item.full_url);
    }

    const items = Array.isArray(payload?.results) ? payload.results : [];
    return items.map((item) => {
        const tiny = item?.media_formats?.tinygif?.url || item?.media_formats?.gif?.url || '';
        const full = item?.media_formats?.gif?.url || tiny;
        return {
            id: item?.id || null,
            preview_url: tiny,
            full_url: full,
            title: item?.content_description || item?.title || 'GIF',
            provider: 'tenor',
            source_url: item?.itemurl || full,
        };
    }).filter((item) => item.preview_url && item.full_url);
}

function normalizeAutoDeleteMinutes(value) {
    const mins = parseInt(value, 10);
    if (!Number.isFinite(mins) || mins < MIN_SELF_DELETE_MINUTES) return 0;
    return Math.min(MAX_SELF_DELETE_MINUTES, mins);
}

router.get('/gif/providers', optionalAuth, async (req, res) => {
    await ctx.ensureSettings();
    res.json({
        providers: {
            klipy: !!klipyKey(),
            tenor: !!ctx.getSetting('gif_tenor_api_key'),
            giphy: !!ctx.getSetting('gif_giphy_api_key'),
        },
        defaultProvider: defaultGifProvider(),
    });
});

// A YouTube card's description, top comments and numbers now (youtube-data.js; the card says `details: true`). Public and
// limited like the other public reads, and only for an address that has a card somewhere anybody may read: never a proxy.
const linkDetailsLimit = limits('chat.link_details', { minute: 30, hour: 600 });
router.get('/link-details', optionalAuth, linkDetailsLimit, async (req, res) => {
    const youtube = require('./youtube-data');
    const url = typeof req.query.url === 'string' ? req.query.url : '';
    const id = youtube.videoIdOf(url);
    const none = () => res.status(404).json({ error: 'No details for this address', code: 'link_details.not_found' });
    try {
        if (!id || !(await require('./link-previews').shownPublicly(url))) return none();
        const out = await youtube.details(id);
        if (!out) return none();
        // Short: a line taken down takes its details with it within a minute (our own copy is kept an hour, youtube-data.js).
        res.set('Cache-Control', 'public, max-age=60');
        res.json(out);
    } catch {
        none();
    }
});

router.get('/gif/trending', optionalAuth, gifLimit, async (req, res) => {
    try {
        const provider = normalizeGifProvider(req.query.provider);
        await ctx.ensureSettings();
        const config = getGifProviderConfig(provider);
        if (!config.key) return res.status(503).json({ error: `${provider} API key not configured` });

        const url = new URL(config.trendingUrl);
        if (provider === 'klipy') {
            url.searchParams.set('per_page', '30');
            url.searchParams.set('customer_id', klipyCustomer(req));
            url.searchParams.set('content_filter', 'medium');
        } else if (provider === 'giphy') {
            url.searchParams.set('api_key', config.key);
            url.searchParams.set('limit', '30');
            url.searchParams.set('rating', 'pg-13');
        } else {
            url.searchParams.set('key', config.key);
            url.searchParams.set('limit', '30');
            url.searchParams.set('media_filter', 'tinygif,gif');
        }

        const upstream = await fetch(url, { headers: { 'User-Agent': 'OpenVibe.Live/1.0' } });
        if (!upstream.ok) return res.status(502).json({ error: `GIF provider request failed (${upstream.status})` });
        const payload = await upstream.json();
        res.json({ provider, results: mapGifResults(provider, payload) });
    } catch (err) {
        res.status(500).json({ error: err.message || 'Failed to load GIFs' });
    }
});

router.get('/gif/search', optionalAuth, gifLimit, async (req, res) => {
    try {
        const provider = normalizeGifProvider(req.query.provider);
        const query = String(req.query.q || '').trim();
        if (query.length < 2) return res.status(400).json({ error: 'Query must be at least 2 characters' });

        await ctx.ensureSettings();
        const config = getGifProviderConfig(provider);
        if (!config.key) return res.status(503).json({ error: `${provider} API key not configured` });

        const url = new URL(config.searchUrl);
        if (provider === 'klipy') {
            url.searchParams.set('q', query);
            url.searchParams.set('per_page', '30');
            url.searchParams.set('customer_id', klipyCustomer(req));
            url.searchParams.set('content_filter', 'medium');
        } else if (provider === 'giphy') {
            url.searchParams.set('api_key', config.key);
            url.searchParams.set('q', query);
            url.searchParams.set('limit', '30');
            url.searchParams.set('rating', 'pg-13');
        } else {
            url.searchParams.set('key', config.key);
            url.searchParams.set('q', query);
            url.searchParams.set('limit', '30');
            url.searchParams.set('media_filter', 'tinygif,gif');
        }

        const upstream = await fetch(url, { headers: { 'User-Agent': 'OpenVibe.Live/1.0' } });
        if (!upstream.ok) return res.status(502).json({ error: `GIF provider request failed (${upstream.status})` });
        const payload = await upstream.json();
        res.json({ provider, results: mapGifResults(provider, payload) });
    } catch (err) {
        res.status(500).json({ error: err.message || 'Failed to search GIFs' });
    }
});

/**
 * Hydrate reply_to context onto an array of message rows.
 * Each row must have reply_to_id (from DB). Adds a reply_to object
 * with { id, username, user_id, message } for the parent message.
 */
async function hydrateReplies(messages, { excludeFiltered = false, global = false } = {}) {
    await require('./reply-ref').hydrateRows(messages, { global });
    const replyIds = [...new Set(messages.map(m => m.reply_to_id).filter(Boolean))];
    if (!replyIds.length) return messages;
    const placeholders = replyIds.map(() => '?').join(',');
    const parents = await db.all(
        `SELECT id, username, user_id, message, source_platform, stream_id, channel_user_id
         FROM chat_messages
         WHERE id IN (${placeholders})
           AND is_deleted = 0
           ${excludeFiltered ? 'AND COALESCE(is_filtered, 0) = 0' : ''}
           AND (auto_delete_at IS NULL OR datetime(auto_delete_at) > ov_now())`,
        replyIds
    );
    const parentMap = new Map((await relayVisibility.filter(parents)).map(p => [p.id, p]));
    return messages.map(m => {
        // Never another room's words: a channel line's stored id is quoted only when its parent is in the same room.
        if (m.reply_to_id && parentMap.has(m.reply_to_id) && require('./reply-ref').sameChatRoom(parentMap.get(m.reply_to_id), m)) {
            const p = parentMap.get(m.reply_to_id);
            m.reply_to = {
                id: p.id,
                username: p.username,
                user_id: p.user_id,
                ...(p.source_platform === 'ai' ? { source_platform: 'ai' } : {}),
                message: p.message.length > 100 ? p.message.slice(0, 100) + '…' : p.message,
            };
        }
        return m;
    });
}

// ── Post to global chat over REST (bots; the browser never falls back to it: C-06) ──
// The browser posts over /ws/chat and presents its token in the join (the upgrade itself carries none).
// Every line reaches every global chat socket: a bot posts at most one every 3 s (20 a minute, 300
// an hour), refusals included; the word and spam filters below still decide each line.
router.patch('/messages/:id', requireAuth, limits('chat.message.edit', { minute: 30, hour: 300 }), async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(404).json({ error: 'No such message' });
    try {
        const { global_shown: shown, global_held: why, global_retract: retract, ...message } = await messageEdits.edit(id, req.user, req.body && req.body.message, { ip: req.ip });
        const frame = { type: 'chat_edited', id, message };
        const chatServer = require('./chat-server');
        const room = message.channel_user_id || message.stream_id ? { channelUserId: message.channel_user_id, streamId: message.stream_id } : null;
        if (room && !why) await chatServer.broadcastToChannelRoom(message.channel_user_id, message.stream_id, frame);
        // A line edited into a wall stays edited in its own room and leaves Global. Edited into what its room holds (held-lines.js)
        // it is gone for everybody but its writer and whoever moderates there, and so is a run of short lines it completes.
        const held = why || retract.length ? { why: why || 'word', user_id: req.user.id, anon_id: null } : null;
        if (held) await chatServer.takeOff([...retract, ...(why ? [id] : [])], held, room);
        if (why && room) await chatServer.broadcastToChannelRoom(message.channel_user_id, message.stream_id, frame, { held });
        if (why) await chatServer.broadcastGlobal(frame, { held, room });   // a room's line stays its streamer's to decide
        else if (!shown) await chatServer.broadcastGlobal({ type: 'delete-messages', ids: [id] });
        else await chatServer.broadcastGlobal(frame);
        return res.json({ message });
    } catch (err) { return res.status(err.status || 500).json({ error: err.status ? err.message : 'Failed to edit message' }); }
});

// Delete one of your own messages (12-13: Codex's "door test" in Global chat could not be taken back; only your whole
// history could). The author only, signed in; a soft delete as a moderator's is (moderators still see it in the
// logs), shown gone everywhere the line was, and kept in the moderation log.
router.delete('/messages/:id', requireAuth, limits('chat.message.delete', { minute: 30, hour: 300 }), async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(404).json({ error: 'No such message' });
    try {
        const row = await db.get('SELECT id, user_id, stream_id, is_deleted, deleted_at, held FROM chat_messages WHERE id = ?', [id]);
        // A line Global holds back is still there for its writer: deleting it works like any other.
        if (!row || (row.is_deleted && !db.isHeldRow(row))) return res.status(404).json({ error: 'No such message' });
        if (!row.user_id || Number(row.user_id) !== Number(req.user.id)) return res.status(403).json({ error: 'You can delete only your own messages' });
        // Two clicks at once both read it undeleted: only the one that deleted it announces and logs it.
        if (!(await db.deleteChatMessage(id, req.user.id)).changes) return res.status(404).json({ error: 'No such message' });
        const chatServer = require('./chat-server');
        await chatServer._broadcastDeletedMessages(row.stream_id || null, [id]);
        try {
            await db.logModerationAction({ scope_type: row.stream_id ? 'stream' : 'site', scope_id: row.stream_id || undefined, actor_user_id: req.user.id,
                action_type: 'self_message_delete', details: { message_id: id, stream_id: row.stream_id || null } });
        } catch { /* the log is not the delete */ }
        return res.json({ deleted: id });
    } catch (err) { return res.status(500).json({ error: 'Failed to delete the message' }); }
});

router.get('/messages/:id/edits', requireAuth, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(404).json({ error: 'No such message' });
    const row = await db.get('SELECT channel_user_id, stream_id, edit_history FROM chat_messages WHERE id = ?', [id]);
    if (!row) return res.status(404).json({ error: 'No such message' });
    const allowed = row.channel_user_id ? await permissions.canModerateChannel(req.user, row.channel_user_id) : row.stream_id ? await permissions.canModerateStream(req.user, row.stream_id) : permissions.isStaff(req.user);
    if (!allowed) return res.status(403).json({ error: 'Moderators only' });
    return res.set('Cache-Control', 'private, no-store').json({ versions: row.edit_history || [] });
});

router.post('/send', requireAuth, limits('chat.message.send', { minute: 20, hour: 300 }), async (req, res) => {
    try {
        const text = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
        const globalFiles = require('./global-attachments');
        const carriesFiles = req.body?.attachments != null && req.body.attachments !== '' && (!Array.isArray(req.body.attachments) || req.body.attachments.length > 0);
        // 6000 = the absolute ceiling any channel/admin can configure (see chat-server handleChatMessage).
        if ((!text && !carriesFiles) || text.length > (carriesFiles ? 500 : 6000)) {
            return res.status(400).json({ error: 'Invalid message' });
        }

        // Ban check
        if (ctx.isUserBanned(req.user.id, null)) {
            return res.status(403).json({ error: 'You are banned from chat' });
        }

        const chatServer = require('./chat-server');
        // A wall is refused here as over the socket (chat-server _chatRulesBlock), with or without files: until 01-01 only a
        // line with files was, so a bot's text-only wall reached every Global socket (history hid it only afterwards).
        // Words are not refused: what nobody may say is held below (globalRuns), as over the socket.
        if (!permissions.can(req.user, 'staff.moderation.bypass') && require('./global-standard').isWall(text)) {
            return res.status(400).json({ error: 'That message was not sent: global chat does not allow walls of symbols or one thing repeated. Say it in words.' });
        }
        const attachments = await globalFiles.resolve(req.body?.attachments, req.user.subject_id);
        // Cosmetics are Live's and only decorate the line: wait for them briefly, never for a slow or
        // hanging Live (openvibe.chat keeps working with Live down).
        await loadDecor([{ user_id: req.user.id }]);

        // Word filter
        const wordFilter = require('./word-filter');
        const filterResult = wordFilter.check(text);
        const filtered = filterResult.safe ? text : filterResult.filtered;

        if (wordFilter.isSpam(filtered)) {
            return res.status(400).json({ error: 'Message blocked: detected as spam' });
        }

        const username = req.user.display_name || req.user.username;
        const autoDeleteMinutes = normalizeAutoDeleteMinutes(req.body.auto_delete_minutes);
        const autoDeleteAt = autoDeleteMinutes
            ? new Date(Date.now() + autoDeleteMinutes * 60 * 1000).toISOString()
            : null;

        // Reply-to support
        const replyToId = !req.body.reply_ref && req.body.reply_to_id ? parseInt(req.body.reply_to_id) : null;
        const replyRef = req.body.reply_ref ? await require('./reply-ref').resolveChat(req.body.reply_ref) : null;
        let replyTo = null;
        if (replyToId) {
            // This reply goes to Global, so it quotes only a line Global shows (history-store shownInGlobal): not one
            // that is deleted or past its expiry (even in the seconds before the sweep retires it), and not a channel
            // line Global hides, which its readers never saw there.
            const parent = await historyStore.shownInGlobal(replyToId);
            if (parent) {
                replyTo = {
                    id: parent.id,
                    username: parent.username,
                    user_id: parent.user_id,
                    ...(parent.source_platform === 'ai' ? { source_platform: 'ai' } : {}),
                    message: parent.message.length > 100 ? parent.message.slice(0, 100) + '…' : parent.message,
                };
            }
        }

        const chatMsg = {
            type: 'chat',
            username,
            core_username: req.user.username,
            subject: req.user.subject_id || null,
            user_id: req.user.id,
            anon_id: null,
            role: req.user.role || 'user',
            message: filtered,
            stream_id: null,
            is_global: true,
            avatar_url: req.user.avatar_url || null,
            profile_color: req.user.profile_color || '#999',
            filtered: !filterResult.safe,
            timestamp: new Date().toISOString(),
            auto_delete_at: autoDeleteAt,
        };

        // Attach cosmetics: Live's REST fallback required '../game/cosmetics', a module Live does
        // not have, so it never attached any — kept that way (the WebSocket path does attach them).

        // Attach tag
        try {
            const tagProfile = ctx.getTagProfile(req.user.id);
            if (tagProfile) chatMsg.tag = tagProfile;
        } catch { /* non-critical */ }

        // A known OpenVibe link gets its card resolved now, with a second's budget; a slower one fills the row later.
        const refs = require('./references');
        const [{ card, pending }, recipients] = await Promise.all([
            linkCards.forSend(filtered), refs.bind(filtered, req.user.id),
        ]);
        if (recipients.length) chatMsg.mentions = refs.publicRefs(recipients);
        if (card) chatMsg.card = card;

        // Judged as over the socket (global-standard.js, held-lines.js).
        const line = { id: null, message: filtered, user_id: req.user.id, username, display_name: req.user.username, mirrored: false };
        const judged = chatServer.globalRuns.check(line);
        const held = judged.why ? { why: judged.why, user_id: req.user.id, anon_id: null } : null;

        // Save to database
        let savedId = null;
        try {
            const result = await db.saveChatMessage({
                stream_id: null,
                user_id: req.user.id,
                anon_id: null,
                username,
                message: filtered,
                message_type: 'chat',
                is_global: true,
                is_filtered: filterResult.safe ? 0 : 1,
                // Kept only for a line it quotes: Global's history hydrates replies from this id (hydrateReplies).
                reply_to_id: replyTo ? replyToId : null,
                reply_ref: replyRef,
                auto_delete_at: autoDeleteAt,
                mentions: chatMsg.mentions,
                card,
                globalFiles: attachments,
                held: held && { why: held.why, hide: true },
            });
            if (result.media_attachments?.length) chatMsg.media_attachments = result.media_attachments;
            savedId = result.lastInsertRowid;
            if (pending && savedId) linkCards.fillLater('chat_messages', Number(savedId), pending, filtered);
        } catch (err) { if (err.status) throw err; return res.status(503).json({ error: 'Message could not be saved' }); }

        // Attach message ID and reply context to broadcast
        if (savedId) { chatMsg.id = Number(savedId); line.id = chatMsg.id; }
        if (!held) await require('./activity').mentionsInChat({ client: { user: req.user }, message: chatMsg, recipients });
        if (replyTo) chatMsg.reply_to = replyTo;
        else if (replyRef) {
            const [quoted] = await require('./reply-ref').hydrateRows([{ reply_ref: replyRef }], { global: true });
            chatMsg.reply_to = quoted.reply_to;
        }

        // Broadcast to all global chat clients
        if (judged.retract.length) { await require('./held-lines').hold(judged.retract, held.why); await chatServer.takeOff(judged.retract, held); }
        await chatServer.broadcastGlobal(chatMsg, { held });
        res.json({ ok: true });
    } catch (err) {
        if ([400, 403, 404, 409, 415, 502, 503].includes(err.status)) return res.status(err.status).json({ error: err.message });
        console.error('[Chat] REST send error:', err.message);
        res.status(500).json({ error: 'Failed to send message' });
    }
});

// ── Search Chat Messages (admin or self) ─────────────────────
router.get('/search', requireAuth, searchLimit, async (req, res) => {
    try {
        const limit = pageInt(req.query.limit, 50, 200);
        const offset = pageInt(req.query.offset, 0);
        const query = req.query.q || '';
        const userId = req.query.user_id ? parseInt(req.query.user_id) : null;
        const streamId = req.query.stream_id ? parseInt(req.query.stream_id) : null;

        // Admin / global_mod can search anyone; others search only their own
        const effectiveUserId = permissions.canViewOtherUserLogs(req.user) ? userId : req.user.id;

        const result = await db.searchChatMessages({
            query, userId: effectiveUserId, streamId, limit, offset,
        });
        if (effectiveUserId !== req.user.id) {
            await auditLogAccess(req, 'chat_log_search', { scope_type: streamId ? 'stream' : 'site', scope_id: streamId, target_user_id: effectiveUserId,
                details: { query: String(query).slice(0, 100), results: result.messages.length } });
        }
        publicRows(await require('./reply-ref').hydrateRows(result.messages));

        res.json(result);
    } catch (err) {
        res.status(500).json({ error: 'Search failed' });
    }
});

// ── User Chat History ────────────────────────────────────────
router.get('/user/:userId/history', requireAuth, async (req, res) => {
    try {
        const userId = positiveInt(req.params.userId);
        if (userId === null) return res.status(400).json({ error: 'invalid user id' });
        const limit = pageInt(req.query.limit, 50, 200);
        const offset = pageInt(req.query.offset, 0);

        // Admin / global_mod can view anyone; others view only their own
        if (!permissions.canViewOtherUserLogs(req.user) && req.user.id !== userId) {
            return res.status(403).json({ error: 'Access denied' });
        }

        const result = await db.getUserChatHistory(userId, limit, offset);
        if (userId !== req.user.id && offset === 0) await auditLogAccess(req, 'chat_log_view', { target_user_id: userId, details: { total: result.total } });
        publicRows(await require('./reply-ref').hydrateRows(result.messages));
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: 'Failed to get chat history' });
    }
});

// ── User Profile Card ────────────────────────────────────────
router.get('/user/:username/profile', optionalAuth, async (req, res) => {
    // The profile card is all Live data (account, coins, game stats): Live builds it with the
    // same rules (private fields only for the user themselves).
    try {
        const profile = await ctx.effects.userProfile(req.params.username, req.user ? req.user.id : null);
        res.json(profile);
    } catch (err) {
        if (err.status === 404) return res.status(404).json({ error: err.message || 'User not found' });
        res.status(500).json({ error: 'Failed to get profile' });
    }
});

// ── Chat-relay (external) user info: join date (first message) etc. ──
router.get('/relay-user/:platform/:username', optionalAuth, async (req, res) => {
    try {
        const r = await db.getRelayUser(req.params.platform, req.params.username);
        res.json({ relayUser: r || null });
    } catch (err) {
        res.status(500).json({ error: 'Failed to get relay user' });
    }
});

// Anonymous chatter info: first-seen (anon-number assignment) + first chat + count.
router.get('/anon/:anonId', optionalAuth, async (req, res) => {
    try {
        const anonId = String(req.params.anonId || '');
        if (!/^anon\d+$/i.test(anonId)) return res.status(400).json({ error: 'Invalid anon id' });
        // When the number was assigned is Live's (anon_ip_mappings); the chat counts are ours.
        const num = db.anonSubjectId(anonId);
        const firstSeen = num ? await ctx.anonFirstSeenByNum(num) : null;
        res.json({ anon: await db.getAnonMeta(anonId, firstSeen) });
    } catch (err) {
        res.status(500).json({ error: 'Failed to get anon info' });
    }
});

// An anonymous chatter's chat-message history — same gate as native logs.
router.get('/anon/:anonId/logs', requireAuth, async (req, res) => {
    try {
        if (!permissions.canViewOtherUserLogs(req.user)) return res.status(403).json({ error: 'Not authorized' });
        const anonId = String(req.params.anonId || '');
        if (!/^anon\d+$/i.test(anonId)) return res.status(400).json({ error: 'Invalid anon id' });
        const limit = pageInt(req.query.limit, 50, 200);
        const offset = pageInt(req.query.offset, 0);
        const query = String(req.query.q || '').trim();
        const r = await db.getAnonChatHistory(anonId, { limit, offset, query });
        publicRows(await require('./reply-ref').hydrateRows(r.messages));
        res.json(r);
    } catch (err) {
        res.status(500).json({ error: 'Failed to get anon user logs' });
    }
});

// A relay (external-platform) user's chat-message history — same gate as native logs.
router.get('/relay-user/:platform/:username/logs', requireAuth, async (req, res) => {
    try {
        if (!permissions.canViewOtherUserLogs(req.user)) return res.status(403).json({ error: 'Not authorized' });
        const limit = pageInt(req.query.limit, 50, 200);
        const offset = pageInt(req.query.offset, 0);
        const query = String(req.query.q || '').trim();
        const r = await db.getRelayUserChatHistory(req.params.platform, req.params.username, { limit, offset, query });
        publicRows(await require('./reply-ref').hydrateRows(r.messages));
        res.json(r);
    } catch (err) {
        res.status(500).json({ error: 'Failed to get relay user logs' });
    }
});

// ── Global Chat History (all streams) ────────────────────────
// Patterns behind the viewer-side "Friendly global chat" setting (server/chat/moderation-utils.js is
// the single source; the client compiles these).
router.get('/filters/friendly', (req, res) => {
    const { FRIENDLY_FILTER_CATEGORIES } = require('./moderation-utils');
    res.set('Cache-Control', 'public, max-age=3600');
    res.json({ version: 1, categories: FRIENDLY_FILTER_CATEGORIES.map(({ key, label, patterns }) => ({ key, label, patterns })) });
});

// ── Where the person stopped reading Global (the owner, 11-17: "remember where you were in the chat last … locally
// and on the server … new messages … wherever you last read") ──
// GET: the last Global message they read, and how many came after it that they would see (up to 100; their own lines
// and blocked people's are not news). POST { id }: they read up to there; it only moves forward, never past the newest
// message, so a stale tab on another device cannot move it back.
const GLOBAL_UNREAD_MAX = 100;
const globalReadLimit = limits('chat.global.read', { minute: 120, hour: 2000 });
async function globalReadOf(userId) {
    const row = await db.get('SELECT last_read_id FROM global_reads WHERE user_id = ?', [userId]);
    return row ? Number(row.last_read_id) || 0 : 0;
}
router.get('/global/read', requireAuth, async (req, res) => {
    try {
        const last = await globalReadOf(req.user.id);
        let unread = 0;
        if (last) {
            const out = await historyStore.delta('global', { afterId: last, limit: GLOBAL_UNREAD_MAX });
            const rows = await withoutBlocked(req, res, require('./global-standard').filterFeed(out.messages));
            unread = rows.filter((m) => m && !m.is_deleted && m.message && Number(m.user_id) !== Number(req.user.id)).length;
        }
        res.set('Cache-Control', 'private, no-store');
        res.json({ last_read_id: last, unread, more: unread >= GLOBAL_UNREAD_MAX });
    } catch (err) {
        res.status(500).json({ error: 'Failed to read where you stopped in Global' });
    }
});
router.post('/global/read', requireAuth, globalReadLimit, async (req, res) => {
    const asked = Number(req.body && req.body.id);
    if (!Number.isSafeInteger(asked) || asked < 0) return res.status(400).json({ error: 'id is a message id' });
    try {
        const tip = await db.get('SELECT MAX(id) AS id FROM chat_messages');
        const id = Math.min(asked, Number(tip && tip.id) || 0);
        await db.run(`INSERT INTO global_reads (user_id, last_read_id, updated_at) VALUES (?, ?, now())
            ON CONFLICT (user_id) DO UPDATE SET last_read_id = GREATEST(global_reads.last_read_id, EXCLUDED.last_read_id),
                updated_at = CASE WHEN EXCLUDED.last_read_id > global_reads.last_read_id THEN now() ELSE global_reads.updated_at END`, [req.user.id, id]);
        res.json({ last_read_id: await globalReadOf(req.user.id) });
    } catch (err) {
        res.status(500).json({ error: 'Failed to save where you stopped in Global' });
    }
});

// A history page's `before` is a message id (exclusive). Anything else was handed to the database as one and answered
// 500 (11-28: OpenVibe.Meme paged by time, "2026-11-03 17:14:27", and every re-verify failed); it is a 400 now.
const historyBeforeOk = (b) => b == null || b === '' || /^\d{1,15}$/.test(String(b));
const refuseBefore = (res) => res.status(400).json({ error: 'before is a message id (a number); use after_id to read forward', code: 'chat.history.before' });

// "Show chat in my language" (reader-translate.js): the reader's page asks for the lines it drew, a batch at a time; signed
// in or an anon. Off (404) until CHAT_READER_TRANSLATION=1.
const translateLimit = limits('chat.translate', { minute: 30, hour: 600 });
router.post('/translations', optionalAuth, translateLimit, async (req, res) => {
    const readerTranslate = require('./reader-translate');
    if (!readerTranslate.enabled()) return res.status(404).json({ error: 'Not found' });
    const lang = readerTranslate.langOf(req.body && req.body.lang);
    if (!lang) return res.status(422).json({ error: 'A language is a code like en or es' });
    try {
        res.set('Cache-Control', 'private, no-store').json({ lang, translations: await readerTranslate.lines(req.body.ids, lang) });
    } catch (err) {
        res.status(500).json({ error: 'Translation is not available right now' });
    }
});

router.get('/global/history', optionalAuth, async (req, res) => {
    if (!historyBeforeOk(req.query.before)) return refuseBefore(res);
    try {
        const askedLimit = parseInt(req.query.limit, 10);
        const limit = Math.min(Number.isFinite(askedLimit) && askedLimit > 0 ? askedLimit : 50, 100);
        const before = req.query.before;
        const afterId = req.query.after_id;
        const channelUsername = String(req.query.username || '').trim();
        // after_id = cursor read: only what the caller has not seen (oldest→newest, PK range scan).
        // Anything else = a page: the newest rows, optionally before an exclusive message id.
        const out = afterId != null
            ? await historyStore.delta('global', { afterId, limit, channelUsername, withLiveCards: true })
            : await historyStore.page('global', { limit, before, channelUsername });
        // What OpenVibe's global room shows of other rooms' lines (global-standard.js), then not the reader's blocked people.
        // Held lines: their writer still finds their own, an admin the ones said in Global itself, marked (held-lines.js).
        const heldLines = require('./held-lines');
        const mine = await heldLines.forReader(out, heldLines.readerOf(req.user, chatServerIp(req)), { before, afterId, channelUsername });
        if (!req.user && mine.own) res.set('Cache-Control', 'private, no-store');
        out.messages = await withoutBlocked(req, res, mine.messages);
        await loadDecor(out.messages);
        out.messages = heldLines.stamp(publicRows(enrichMessagesWithCosmetics(await hydrateReplies(out.messages.map((x) => ({ ...x })), { global: true }))), mine.marks);
        // A linked writer's line carries `line_person` when Network's answer is known (linked-people.js), else a frame follows.
        await require('./linked-people').forRows(require('./chat-server'), out.messages);
        res.json(out);
    } catch (err) {
        res.status(500).json({ error: 'Failed to get global chat history' });
    }
});

// ── A held line (held-lines.js): who moderates there lets it through, or takes it away for its writer too ──
router.post('/held/:id', requireAuth, limits('chat.held', { minute: 60, hour: 600 }), async (req, res) => {
    const id = Number(req.params.id), what = String((req.body && req.body.do) || ''), heldLines = require('./held-lines');
    if (!Number.isSafeInteger(id) || id < 1) return res.status(404).json({ error: 'No such line' });
    if (what !== 'show' && what !== 'delete') return res.status(400).json({ error: 'do is show or delete' });
    try {
        const row = await db.get('SELECT id, held, is_deleted, deleted_at, is_global, stream_id, channel_user_id, user_id, anon_id, username, message, message_type, source_platform, timestamp FROM chat_messages WHERE id = ?', [id]);
        if (!row || !await heldLines.mayDecide(req.user, row)) return res.status(row ? 403 : 404).json({ error: row ? 'Only who moderates this room can do that' : 'No such line' });
        const chatServer = require('./chat-server');
        if (what === 'show') {
            const out = await heldLines.release(row, req.user);
            if (!out) return res.status(404).json({ error: 'This line is not held' });
            if (out.row) { await loadDecor([out.row]); await chatServer.showHeldLine(publicRows(enrichMessagesWithCosmetics([out.row]))[0]); }
            // Its room had not read it aloud: now it does.
            chatServer.speakShownLine(row).catch((err) => console.warn('[TTS] shown line:', err.message));
            return res.json({ id, shown: true });
        }
        if (!(await db.deleteChatMessage(id, req.user.id)).changes) return res.status(404).json({ error: 'No such line' });
        await chatServer._broadcastDeletedMessages(row.stream_id || null, [id]);
        try { await db.logModerationAction({ scope_type: row.stream_id ? 'stream' : 'site', scope_id: row.stream_id || undefined, actor_user_id: req.user.id, target_user_id: row.user_id || undefined, action_type: 'held_line_deleted', details: { message_id: id } }); } catch { /* the log is not the delete */ }
        return res.json({ id, deleted: true });
    } catch (err) { console.warn('[Chat] held line:', err.message); return res.status(500).json({ error: 'That did not work. Try again.' }); }
});

// ── Global search (12-16, the owner on Global: "timeline features, search, etc"): anyone may search the public room,
// 2 to 80 characters, 30 lines a page (before= for older), through the same filters and wear as its history.
router.get('/global/search', optionalAuth, searchLimit, async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (q.length < 2 || q.length > 80) return res.status(400).json({ error: 'Search for 2 to 80 characters' });
    if (!historyBeforeOk(req.query.before)) return refuseBefore(res);
    try {
        const out = await historyStore.search('global', { q, before: req.query.before ? Number(req.query.before) : null, limit: 30 });
        out.messages = await withoutBlocked(req, res, require('./global-standard').filterFeed(out.messages));
        await loadDecor(out.messages);
        out.messages = publicRows(enrichMessagesWithCosmetics(await hydrateReplies(out.messages.map((x) => ({ ...x })), { global: true })));
        // The words are not echoed back: a body never carries what someone typed (security-private reads every body).
        res.json(out);
    } catch (err) {
        res.status(500).json({ error: 'Search failed' });
    }
});

// ── Chat Replay (for VOD/clip playback sync) ────────────────
// Broadcast timeline events (device/orientation/source/reconnect cards) appear at the same time as
// the chat lines in replay: `events` is `{ id, kind, ..., timestamp }` in the same time range.
router.get('/:streamId/replay', optionalAuth, async (req, res) => {
    try {
        const streamId = parseInt(req.params.streamId);
        if (!streamId) return res.status(400).json({ error: 'Invalid stream ID' });

        const from = req.query.from || null;  // ISO timestamp
        const to = req.query.to || null;      // ISO timestamp

        // Replay is the same clean public history: filtered/deleted/expired rows are dropped by the query,
        // hidden relay identities are suppressed by the shared relay filter (failing closed if its policy cannot
        // be read), and a signed-in reader does not see people they blocked on the network.
        const stream = await ctx.ensureStream(streamId).catch(() => null);
        const broadcasterId = stream ? stream.user_id : null;
        let rows = await relayVisibility.filter(await db.getChatReplay(streamId, from, to), { stream, ownerId: broadcasterId, scoped: true });
        rows = await withoutBlocked(req, res, rows);
        const messages = publicRows(await require('./reply-ref').hydrateRows(rows));
        res.json({ messages, events: await streamEvents.forStream(streamId, { from, to, broadcastId: stream ? stream.broadcast_id : null }) });
    } catch (err) {
        res.status(500).json({ error: 'Failed to get chat replay' });
    }
});

// Public broadcast timeline events for a stream (device, orientation, source, reconnect cards).
router.get('/:streamId/events', optionalAuth, async (req, res) => {
    try {
        const streamId = positiveInt(req.params.streamId);
        if (streamId === null) return res.status(400).json({ error: 'Invalid stream ID' });
        const from = req.query.from && Number.isFinite(Date.parse(req.query.from)) ? req.query.from : null;
        const to = req.query.to && Number.isFinite(Date.parse(req.query.to)) ? req.query.to : null;
        const stream = await ctx.ensureStream(streamId).catch(() => null);
        res.json({ stream_id: streamId, events: await streamEvents.forStream(streamId, { from, to, broadcastId: stream ? stream.broadcast_id : null }) });
    } catch (err) {
        res.status(500).json({ error: 'Failed to get stream events' });
    }
});

// ── Chat History ─────────────────────────────────────────────
// Loads history for a streamer's chat. By default this spans ALL of that
// broadcaster's stream sessions (not just the one slot/session being viewed),
// so viewers keep context when a stream restarts or the streamer runs multiple
// slots. Each message carries its source stream (title/slug/live) so the client
// can label it and let viewers hop between the streamer's live slots. A stream whose broadcaster is
// unknown reads its own session only. (The legacy ?scope=stream opt-in is gone: compatibility register
// C-06, unused since at least 2026-08-04.)
router.get('/:streamId/history', optionalAuth, async (req, res) => {
    try {
        const streamId = positiveInt(req.params.streamId);
        if (streamId === null) return res.status(400).json({ error: 'Invalid stream ID' });
        const limit = pageInt(req.query.limit, 500, 500);
        // A time cursor: the pages give times as ISO (#542) and the column keeps 'YYYY-MM-DD HH:MM:SS' UTC text.
        const before = req.query.before != null && req.query.before !== '' ? require('../iso-times').storedTime(String(req.query.before)) : null;
        if (req.query.before != null && req.query.before !== '' && !before) return res.status(400).json({ error: 'before is a time, like 2026-11-12T10:00:00Z' });

        // Resolve which broadcaster this stream belongs to.
        const stream = await ctx.ensureStream(streamId);
        const broadcasterId = stream ? stream.user_id : null;
        const spanStreamer = !!broadcasterId;
        // The reader of this stream's chat: in its stream and its slot; the channel's owner, moderators and staff read every line.
        const reader = spanStreamer ? { streamId, managedId: stream.managed_stream_id || null,
            every: await require('./channel-history').seesEverySlot(req.user, broadcasterId) } : null;

        // COALESCE the channel name from the source stream's owner (live rows) OR the
        // message's channel_user_id (offline rows) so the streamer/channel tag renders
        // in history for both. cu = the broadcaster resolved from channel_user_id.
        const select = `SELECT cm.*, u.avatar_url, u.profile_color, u.role, u.display_name,
                          u.username AS core_username,
                          s.title AS source_stream_title, s.managed_stream_id AS source_managed_id,
                          s.is_live AS source_is_live, ms.slug AS source_slug,
                          COALESCE(bu.username, cu.username) AS source_channel`;
        let sql;
        const params = [];
        if (spanStreamer) {
            // Span by channel_user_id (LEFT JOIN streams) so OFFLINE messages
            // (stream_id NULL) survive when the streamer goes live — the old INNER
            // JOIN on streams dropped them.
            sql = `${select}
                   FROM chat_messages cm
                   LEFT JOIN ctx_users u ON cm.user_id = u.id
                   LEFT JOIN ctx_streams s ON cm.stream_id = s.id
                   LEFT JOIN ctx_managed_streams ms ON s.managed_stream_id = ms.id
                   LEFT JOIN ctx_users bu ON s.user_id = bu.id
                   LEFT JOIN ctx_users cu ON cm.channel_user_id = cu.id
                   WHERE cm.channel_user_id = ? AND cm.is_deleted = 0 AND COALESCE(cm.is_filtered, 0) = 0
                     AND (cm.auto_delete_at IS NULL OR datetime(cm.auto_delete_at) > ov_now())`;
            params.push(broadcasterId);
            // A line said in another stream of the channel that is unlisted stays with its link (history-store slotLines).
            const slot = historyStore.slotLines(reader);
            sql += slot.sql;
            params.push(...slot.params);
        } else {
            sql = `${select}
                   FROM chat_messages cm
                   LEFT JOIN ctx_users u ON cm.user_id = u.id
                   LEFT JOIN ctx_streams s ON cm.stream_id = s.id
                   LEFT JOIN ctx_managed_streams ms ON s.managed_stream_id = ms.id
                   LEFT JOIN ctx_users bu ON s.user_id = bu.id
                   LEFT JOIN ctx_users cu ON cm.channel_user_id = cu.id
                   WHERE cm.stream_id = ? AND cm.is_deleted = 0 AND COALESCE(cm.is_filtered, 0) = 0
                     AND (cm.auto_delete_at IS NULL OR datetime(cm.auto_delete_at) > ov_now())`;
            params.push(streamId);
        }

        // after_id: cursor read (oldest→newest, primary-key range scan) for reopen/reconnect.
        // Otherwise a page: the newest rows, optionally before a timestamp.
        const afterId = req.query.after_id != null ? Math.max(0, parseInt(req.query.after_id, 10) || 0) : null;
        if (afterId != null) {
            sql += ` AND cm.id > ? ORDER BY cm.id ASC LIMIT ?`;
            params.push(afterId, limit + 1);
        } else {
            if (before) {
                sql += ` AND cm.timestamp < ?`;
                params.push(before);
            }
            sql += ` ORDER BY cm.timestamp DESC LIMIT ?`;
            params.push(limit);
        }

        let rows = await db.all(sql, params);
        let complete = true;
        if (afterId != null) { complete = rows.length <= limit; rows = rows.slice(0, limit); } else rows.reverse();
        const latest_id = rows.reduce((m, x) => (x.id > m ? x.id : m), 0) || (afterId || 0);
        // Every consumer gets the same clean public history: filtered, deleted and expired rows
        // were dropped in SQL; hidden relay identities are dropped here (channel + site-wide).
        rows = await relayVisibility.filter(rows, { stream, ownerId: broadcasterId, scoped: true });
        // What automod holds back in this room: its writer's own, and for who moderates it all of it (held-lines.js).
        const heldLines = require('./held-lines');
        const deleted = afterId != null ? { deleted_ids: await historyStore.deletedIds(spanStreamer ? `channel:${broadcasterId}` : `stream:${streamId}`, afterId, { reader }) } : {};
        const answer = { messages: rows, complete, more: rows.length >= limit, ...deleted };
        // The page's time cursor as an id: the first line said at or after it (none: every line is older).
        const heldBefore = before && spanStreamer ? Number((await db.get('SELECT id FROM chat_messages WHERE channel_user_id = ? AND timestamp >= ? ORDER BY timestamp, id LIMIT 1', [broadcasterId, before]))?.id) || null : null;
        const mine = await heldLines.forRoom(answer, heldLines.readerOf(req.user, chatServerIp(req)), broadcasterId, { afterId, before: heldBefore, up: true });
        if (deleted.deleted_ids) deleted.deleted_ids = answer.deleted_ids;
        if (mine.own) res.set('Cache-Control', 'private, no-store');
        rows = await withoutBlocked(req, res, mine.messages);
        await loadDecor(rows);
        const messages = heldLines.stamp(publicRows(enrichMessagesWithCosmetics(await hydrateReplies(rows))), mine.marks);
        // The cards of the links people posted, as Global's and the channel's history have them (12-28: without this a card
        // that came with the line was gone after a reload).
        await require('./link-previews').attach(messages, 'chat');

        // Currently-live slots for this broadcaster — lets the client render a
        // "hop between live streams" affordance.
        let liveSlots = [];
        let channel = null;
        if (broadcasterId) {
            try {
                const owner = await ctx.getUserById(broadcasterId);
                channel = owner ? owner.username : null;
                // An unlisted slot is named only to a reader already in it (Live #1887).
                liveSlots = (await ctx.getManagedStreamsByUserId(broadcasterId) || [])
                    .filter(ms => ms.is_currently_live && (!Number(ms.is_unlisted) || (stream && Number(stream.managed_stream_id) === Number(ms.id))))
                    .map(ms => ({
                        managed_stream_id: ms.id,
                        slug: ms.slug,
                        title: ms.title,
                        live_session_id: ms.live_session_id,
                    }));
            } catch { /* non-critical */ }
        }
        // A cursor read also names the rows at or under the cursor deleted since (history-store.js deletedIds, above).
        res.json({
            messages, latest_id, complete, ...deleted, liveSlots, channel,
            activeStreamId: streamId,
            activeManagedId: stream ? (stream.managed_stream_id || null) : null,
            events: await streamEvents.forStream(streamId, { broadcastId: stream ? stream.broadcast_id : null }),
        });
    } catch (err) {
        res.status(500).json({ error: 'Failed to get chat history' });
    }
});

// Persistent per-streamer chat history keyed by the broadcaster's USER id — spans
// every live slot AND offline periods (channel_user_id), so it works when the
// streamer has no active session. Used by the channel page (online + offline).
router.get('/channel/by-subject/:subject_id/history', optionalAuth, channelHistory);
router.get('/channel/:userId/history', optionalAuth, channelHistory);
async function channelHistory(req, res) {
    // The signed-in frame must never reconcile against an anonymous page if its session has
    // temporarily failed. Other existing public history callers do not provide reader.
    if (req.query.reader != null) {
        res.set('Cache-Control', 'private, no-store');
        if (!req.user || String(req.query.reader) !== String(req.user.id)) return res.status(401).json({ error: 'Sign in again to read this history' });
    }
    if (!historyBeforeOk(req.query.before)) return refuseBefore(res);
    try {
        const sid = req.params.subject_id;
        const linked = sid ? await require('./references').one(null, sid) : null;
        if (sid && !linked) return res.status(404).json({ error: 'Channel not found' });
        const userId = linked ? linked.id : parseInt(req.params.userId);
        if (!userId) return res.status(400).json({ error: 'Bad user id' });
        const room = `channel:${userId}`;
        // The channel page is in no stream: the lines of its unlisted streams are for who reads every line (history-store slotLines).
        const reader = { every: await require('./channel-history').seesEverySlot(req.user, userId) };
        const out = req.query.after_id != null
            ? await historyStore.delta(room, { afterId: req.query.after_id, limit: req.query.limit, reader })
            : await historyStore.page(room, { limit: req.query.limit, before: req.query.before, fresh: req.query.snapshot === '1', reader });
        if (req.user) res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        // What automod holds back in this room: its writer's own, and for who moderates it all of it (held-lines.js).
        const heldLines = require('./held-lines');
        const mine = await heldLines.forRoom(out, heldLines.readerOf(req.user, chatServerIp(req)), userId, { before: req.query.before || null, afterId: req.query.after_id != null ? req.query.after_id : null });
        if (mine.own) res.set('Cache-Control', 'private, no-store');
        out.messages = await require('./channel-history').visibleChannelRows(req.user, mine.messages);
        await loadDecor(out.messages);
        out.messages = heldLines.stamp(publicRows(enrichMessagesWithCosmetics(await hydrateReplies(out.messages.map((x) => ({ ...x })), { excludeFiltered: true }))), mine.marks);
        let liveSlots = [], channel = null, channelSubject = null;
        try {
            const owner = linked || await ctx.getUserById(userId);
            channelSubject = owner?.subject_id || null;
            channel = owner ? owner.username : null;
            liveSlots = (await ctx.getManagedStreamsByUserId(userId) || [])
                .filter(ms => ms.is_currently_live && !Number(ms.is_unlisted))
                .map(ms => ({ managed_stream_id: ms.id, slug: ms.slug, title: ms.title, live_session_id: ms.live_session_id }));
        } catch { /* non-critical */ }
        res.json({ ...out, liveSlots, channel, channel_subject_id: channelSubject, activeStreamId: null, activeManagedId: null });
    } catch (err) {
        res.status(500).json({ error: 'Failed to get channel chat history' });
    }
}

// ── Online now (ADR-005 amendment 1: presence is ephemeral, in Chat's delivery plane) ──
// GET /api/chat/online?users=ann,bob → { users: { ann: 'online', bob: 'offline' }, as_of }. Anyone may
// ask about up to 50 usernames; people who hid themselves from user lists always read as offline.
router.get('/online', async (req, res) => {
    const names = [...new Set(String(req.query.users || '').split(',').map((n) => n.trim()).filter(Boolean))];
    if (!names.length) return res.status(400).json({ error: 'users is required: a comma-separated list of usernames', code: 'presence.users_required' });
    if (names.length > 50) return res.status(400).json({ error: 'at most 50 usernames at a time', code: 'presence.too_many' });
    if (names.some((n) => !/^[A-Za-z0-9_.-]{1,40}$/.test(n))) return res.status(400).json({ error: 'invalid username', code: 'presence.invalid_username' });
    const chatServer = require('./chat-server');
    res.set('Cache-Control', 'no-store');
    res.json({ users: await chatServer.presenceOf(names), as_of: new Date().toISOString() });
});

// ── Chat User Count ──────────────────────────────────────────
router.get('/:streamId/users', (req, res) => {
    const chatServer = require('./chat-server');
    const count = chatServer.getStreamViewerCount(parseInt(req.params.streamId));
    res.json({ count });
});

// ── Chat Log Management ─────────────────────────────────────

// Purges: the preview counts a time range, as a search does (the same budget); the purge soft-deletes
// every line in it and tells each room, so a streamer or staff member cleaning up runs a few (10 a
// minute, 100 an hour).

// Preview count of messages in a time range
router.post('/admin/purge/preview', requireAuth, searchLimit, async (req, res) => {
    try {
        const { streamId, from, to } = req.body;
        if (!from || !to) return res.status(400).json({ error: 'from and to are required' });

        // Must be admin or stream owner
        let effectiveStreamId = streamId || null;
        if (!permissions.can(req.user, 'staff.moderation.purge')) {
            if (streamId) {
                const stream = await ctx.ensureStream(streamId);
                if (!stream || stream.user_id !== req.user.id) {
                    return res.status(403).json({ error: 'Not authorized' });
                }
            } else {
                // Non-admin without streamId: scope to their most recent stream
                const userStreams = await ctx.getStreamsByUserId(req.user.id, 1);
                if (!userStreams?.length) {
                    return res.json({ count: 0 });
                }
                effectiveStreamId = userStreams[0].id;
            }
        }

        const count = await db.countChatMessagesByTimeRange(effectiveStreamId, from, to);
        res.json({ count });
    } catch (e) {
        console.error('[Chat] Purge preview error:', e.message);
        res.status(500).json({ error: 'Failed to count messages' });
    }
});

// Delete messages in a time range (soft delete)
router.delete('/admin/purge', requireAuth, limits('chat.purge', { minute: 10, hour: 100 }), async (req, res) => {
    try {
        const { streamId, from, to } = req.body;
        if (!from || !to) return res.status(400).json({ error: 'from and to are required' });

        let effectiveStreamId = streamId || null;
        if (!permissions.can(req.user, 'staff.moderation.purge')) {
            if (streamId) {
                const stream = await ctx.ensureStream(streamId);
                if (!stream || stream.user_id !== req.user.id) {
                    return res.status(403).json({ error: 'Not authorized' });
                }
            } else {
                // Non-admin without streamId: scope to their most recent stream
                const userStreams = await ctx.getStreamsByUserId(req.user.id, 1);
                if (!userStreams?.length) {
                    return res.json({ deleted: 0 });
                }
                effectiveStreamId = userStreams[0].id;
            }
        }

        const result = await db.deleteChatMessagesByTimeRange(effectiveStreamId, from, to, req.user.display_name || req.user.username);

        // Every surface that showed those lines: the stream's sockets get the range (Live's chat.js
        // drops it by time, with its "purged" notice) and, by id, the rest of the channel room (other
        // slots, the offline room, a channel popout) and the global feed. Cursor reads report them
        // in deleted_ids (history-store.js).
        try {
            const chatServer = require('./chat-server');
            const payload = { type: 'purge', streamId: effectiveStreamId, from, to, by: req.user.display_name };
            const ids = (result && result.ids) || [];
            const gone = { type: 'delete-messages', ids };
            if (effectiveStreamId) {
                await chatServer.broadcastToStream(effectiveStreamId, payload);
                if (ids.length) {
                    const ownerId = (await ctx.getStreamById(effectiveStreamId))?.user_id || null;
                    await chatServer.broadcastToChannelRoom(ownerId, effectiveStreamId, gone);
                    await chatServer.forwardToGlobal(effectiveStreamId, gone);
                }
            } else {
                await chatServer.broadcastGlobal(payload);
                if (ids.length) await chatServer.broadcastGlobal(gone);
            }
        } catch { /* chat server may not be initialized */ }

        console.log(`[Chat] Purged messages: stream=${effectiveStreamId || 'global'} from=${from} to=${to} by=${req.user.username} changes=${result?.changes || 0}`);
        res.json({ deleted: result?.changes || 0 });
    } catch (e) {
        console.error('[Chat] Purge error:', e.message);
        res.status(500).json({ error: 'Failed to purge messages' });
    }
});

// Get paginated chat logs with filters
router.get('/admin/logs', requireAuth, searchLimit, async (req, res) => {
    try {
        const { streamId, username, search, from, to, messageType, page, limit, includeDeleted } = req.query;

        // Must be admin or stream owner
        let effectiveStreamId = streamId ? parseInt(streamId) : undefined;
        if (!permissions.can(req.user, 'staff.moderation.purge')) {
            if (streamId) {
                const stream = await ctx.ensureStream(parseInt(streamId));
                if (!stream || stream.user_id !== req.user.id) {
                    return res.status(403).json({ error: 'Not authorized' });
                }
            } else {
                // Non-admin without streamId: scope to their most recent stream
                const userStreams = await ctx.getStreamsByUserId(req.user.id, 1);
                if (!userStreams?.length) {
                    return res.json({ rows: [], total: 0, page: 1, limit: 50, totalPages: 0 });
                }
                effectiveStreamId = userStreams[0].id;
            }
        }

        const pageNo = pageInt(page, 1) || 1;
        const result = await db.getChatLogs({
            streamId: effectiveStreamId,
            username, search, from, to, messageType,
            page: pageNo,
            limit: pageInt(limit, 50, 200) || 50,
            includeDeleted: includeDeleted === 'true' && permissions.can(req.user, 'staff.moderation.purge'),
        });
        // Staff browsing beyond their own stream: the first page of each view is recorded.
        if (permissions.can(req.user, 'staff.moderation.purge') && pageNo === 1) {
            const own = effectiveStreamId && (await ctx.getStreamsByUserId(req.user.id, 50) || []).some((st) => st.id === effectiveStreamId);
            if (!own) await auditLogAccess(req, 'chat_log_view', { scope_type: effectiveStreamId ? 'stream' : 'site', scope_id: effectiveStreamId || null,
                details: { username: username || null, search: search ? String(search).slice(0, 100) : null, from: from || null, to: to || null, include_deleted: includeDeleted === 'true', total: result.total } });
        }
        publicRows(await require('./reply-ref').hydrateRows(result.rows));
        res.json(result);
    } catch (e) {
        console.error('[Chat] Logs error:', e.message);
        res.status(500).json({ error: 'Failed to get chat logs' });
    }
});

// Export chat logs as CSV or JSON
router.get('/admin/logs/export', requireAuth, exportLimit, async (req, res) => {
    try {
        const { streamId, username, search, from, to, messageType, format } = req.query;

        if (!permissions.can(req.user, 'staff.moderation.purge')) {
            if (streamId) {
                const stream = await ctx.ensureStream(parseInt(streamId));
                if (!stream || stream.user_id !== req.user.id) {
                    return res.status(403).json({ error: 'Not authorized' });
                }
            } else {
                return res.status(403).json({ error: 'Only admins can export all chat logs' });
            }
        }

        // Get all matching rows (up to 50k)
        const result = await db.getChatLogs({
            streamId: streamId ? parseInt(streamId) : undefined,
            username, search, from, to, messageType,
            page: 1, limit: 50000,
        });
        if (permissions.can(req.user, 'staff.moderation.purge')) {
            const own = streamId && (await ctx.getStreamsByUserId(req.user.id, 50) || []).some((st) => st.id === parseInt(streamId));
            if (!own) await auditLogAccess(req, 'chat_log_export', { scope_type: streamId ? 'stream' : 'site', scope_id: streamId ? parseInt(streamId) : null,
                details: { format: format === 'csv' ? 'csv' : 'json', rows: result.rows.length, username: username || null, search: search ? String(search).slice(0, 100) : null, from: from || null, to: to || null } });
        }
        publicRows(await require('./reply-ref').hydrateRows(result.rows));

        if (format === 'csv') {
            const withRefs = result.rows.some(r => r.reply_to && r.reply_to.ref);
            const header = 'id,timestamp,username,message,message_type,stream_id,is_global,source_platform' + (withRefs ? ',reply_to' : '') + '\n';
            const csvRows = result.rows.map(r => [r.id, r.timestamp, r.username || '', r.message || '', r.message_type || '', r.stream_id || '', r.is_global || 0, r.source_platform || '', ...(withRefs ? [r.reply_to?.ref ? JSON.stringify(r.reply_to) : ''] : [])].map(csvCell).join(','));
            res.setHeader('Content-Type', 'text/csv');
            res.setHeader('Content-Disposition', `attachment; filename="chat-logs-${Date.now()}.csv"`);
            res.send(header + csvRows.join('\n'));
        } else {
            res.setHeader('Content-Type', 'application/json');
            res.setHeader('Content-Disposition', `attachment; filename="chat-logs-${Date.now()}.json"`);
            res.json(result.rows);
        }
    } catch (e) {
        console.error('[Chat] Export error:', e.message);
        res.status(500).json({ error: 'Failed to export chat logs' });
    }
});

// ── Your own chat, to keep (WS-I task 7) ─────────────────────────────────────
// Every message you sent that is still visible (not deleted, not expired), newest first, as JSON or
// CSV. Up to 100,000 lines; `truncated` says when there were more.
router.get('/me/export', requireAuth, exportLimit, async (req, res) => {
    try {
        const MAX = 100000, PAGE = 5000;
        const rows = [];
        let total = 0;
        for (let offset = 0; offset < MAX; offset += PAGE) {
            const r = await db.getUserChatHistory(req.user.id, PAGE, offset);
            total = r.total;
            rows.push(...r.messages);
            if (r.messages.length < PAGE) break;
        }
        const lines = (await require('./reply-ref').hydrateRows(rows.slice(0, MAX))).map((m) => { const ref = m.reply_to; return { id: m.id, timestamp: m.timestamp, message: m.message, message_type: m.message_type || 'chat', stream_id: m.stream_id || null, stream_title: m.stream_title || null, is_global: !!m.is_global, ...(ref ? { reply_to: ref } : {}) }; });
        const stamp = new Date().toISOString().slice(0, 10);
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        if (req.query.format === 'csv') {
            const withRefs = lines.some(l => l.reply_to);
            const header = 'id,timestamp,message,message_type,stream_id,stream_title,is_global' + (withRefs ? ',reply_to' : '') + '\n';
            res.set('Content-Disposition', `attachment; filename="my-chat-${stamp}.csv"`);
            return res.type('text/csv').send(header + lines.map((l) => [l.id, l.timestamp, l.message, l.message_type, l.stream_id || '', l.stream_title || '', l.is_global ? 1 : 0, ...(withRefs ? [l.reply_to ? JSON.stringify(l.reply_to) : ''] : [])].map(csvCell).join(',')).join('\n'));
        }
        res.set('Content-Disposition', `attachment; filename="my-chat-${stamp}.json"`);
        res.json({ username: req.user.username, exported_at: new Date().toISOString(), total, truncated: total > lines.length, messages: lines });
    } catch (e) {
        console.error('[Chat] Own export error:', e.message);
        res.status(500).json({ error: 'Failed to export your chat' });
    }
});

// ── Your own AI key, for the AI members you set up in rooms (server/ai/credentials.js) ─────────────────
// Kept in OpenVibe.AI, never shown again (only a four-character hint). With your own sign-in only, not an API token.
const aiKeyLimit = limits('chat.ai_key', { minute: 10, hour: 60 });
const aiKeyPersonOnly = (req, res, next) => (req.authSource === 'api_token' ? res.status(403).json({ error: 'Manage your AI key with your own sign-in, not an API token', code: 'credentials.person_only' }) : next());
function aiKeySend(res, err) {
    const credentials = require('../ai/credentials');
    if (err instanceof credentials.CredentialError) return res.status(err.status).json({ error: err.message, code: err.code });
    console.error('[Chat] AI key:', err && err.message);
    return res.status(500).json({ error: 'Could not reach your AI key right now' });
}
router.get('/me/ai-key', requireAuth, aiKeyPersonOnly, aiKeyLimit, async (req, res) => {
    try { res.set('Cache-Control', 'private, no-store').json({ key: await require('../ai/credentials').get(req.user.subject_id) }); } catch (err) { aiKeySend(res, err); }
});
router.put('/me/ai-key', requireAuth, aiKeyPersonOnly, aiKeyLimit, async (req, res) => {
    try {
        const credentials = require('../ai/credentials');
        const key = await credentials.put(req.user.subject_id, req.body || {});
        await require('../rooms/ai-members').relabelKey(req.user.subject_id, key, req.user);
        res.set('Cache-Control', 'private, no-store').json({ key });
    } catch (err) { aiKeySend(res, err); }
});
router.delete('/me/ai-key', requireAuth, aiKeyPersonOnly, aiKeyLimit, async (req, res) => {
    try {
        await require('../ai/credentials').remove(req.user.subject_id);
        const switched = await require('../rooms/ai-members').dropKey(req.user.subject_id);
        res.json({ ok: true, members_switched: switched });
    } catch (err) { aiKeySend(res, err); }
});

module.exports = router;
