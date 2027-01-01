/**
 * OpenVibe.Chat — WebSocket Chat Server (/ws/chat)
 *
 * Moved from OpenVibe.Live server/chat/chat-server.js (Wave 6) with the same protocol: every
 * message type, command, reply and broadcast is Live's. What changed is only where Live-owned
 * data comes from — accounts, streams, channels, bans, cosmetics and every side effect
 * (coins, AI viewers, arena, media queue, hardware, pastes, translation, PowerChat) go through
 * ../live-context.js — and that authentication is a cached call to Live, so a socket's
 * messages are processed in order behind its (async) connect and join.
 *
 * Features:
 * - Anonymous chat with sequential numbering (anon12345)
 * - Global chat + per-stream chat
 * - Word filtering (safe/unsafe mode)
 * - Anti-VPN approval queue
 * - Streamer moderation (ban, timeout, delete)
 * - Chat commands (/help, /tts, /color, etc.)
 * - Rate limiting
 */
const WebSocket = require('ws');
const fs = require('fs');
const crypto = require('crypto');
const db = require('../db/database');
const config = require('../config');
const ctx = require('../live-context');
const { extractWsToken, embedWsToken, authenticateWs, apiTokenAllowsSocket, apiTokenSocketCheck, isApiTokenUser } = require('../auth/auth');
const session = require('../auth/network-session');
const { clientIpOf } = require('../net/client-ip');
const permissions = require('../auth/permissions');
const wordFilter = require('./word-filter');
const globalStandard = require('./global-standard');
const heldLines = require('./held-lines');
const banOnce = require('./ban-once');
const helpNotice = require('./help-notice');
const ttsEngine = require('./tts-engine');
const soundboard = require('./soundboard-service');
const reservedCommands = require('./reserved-commands');
const audioQueue = require('./audio-queue');
const elementStates = require('./element-states');
const dm = require('./dm');
const linkCards = require('./link-cards');
const linkPreviews = require('./link-previews');
const networkBlocks = require('./network-blocks');
const presence = require('../presence');
const vipBadges = require('../vip/badges');
const syncClock = require('../rooms/sync-clock');
const controlLease = require('../rooms/control-lease');
// Cosmetics and tags are Live's (monetization/cosmetics, game/tags); read through live-context.
const cosmetics = { getCosmeticProfile: (userId) => ctx.getCosmeticProfile(userId) };
const tags = { getTagProfile: (userId) => ctx.getTagProfile(userId) };
// Concurrent chat sockets per address. Generous: one person has several tabs, a school or
// carrier NAT puts many people behind one address; this only stops one host opening thousands.
const MAX_CHAT_SOCKETS_PER_IP = 48;
const MAX_EARLY_MESSAGES = 200;       // pre-admission buffer cap; past it the socket is closed
// The hbt_ API token a socket signed in with (client → token), so its scopes are asked again before each join and send.
// Kept off the client object: nothing that lists or logs a client can carry it.
const API_TOKENS = new WeakMap();
// What each socket message needs of an API token (auth.js apiTokenAllowsSocket). Joins are checked after their token.
const TOKEN_SENDS = new Set(['chat', 'self-delete-history', 'room_message', 'sync', 'lease.request', 'lease.grant', 'lease.release', 'lease.take', 'lease.take_back', 'lease.revoke']);
const TOKEN_REFUSALS = {
    read: 'This API token cannot join chat. It needs the read or chat scope.',
    send: 'This API token cannot send messages. It needs the chat scope.',
    gone: 'This API token no longer works, so nothing was sent.',
};
// A socket whose API token may not read (no read or chat scope, revoked, or now another account) is closed with this.
const TOKEN_REFUSED_CLOSE = 4003;

const DEBUG_DM_DELIVERY = process.env.DEBUG_DM_DELIVERY === '1';

const WS_HEARTBEAT_MS = 30000;
const CHAT_AUTO_DELETE_SWEEP_MS = 30000;
const MIN_CHAT_AUTO_DELETE_MINUTES = 3;
const MAX_CHAT_AUTO_DELETE_MINUTES = 10080;
const MAX_SEND_BACKPRESSURE = 256 * 1024;
const RATE_LIMIT_CACHE_TTL_MS = 10 * 60 * 1000;
const SOUNDBOARD_RATE_LIMIT_MS = 8000;
const REPEAT_WINDOW_MS = 30 * 1000;   // the repeat guard (_repeats): the same line at most REPEAT_MAX times in it
const REPEAT_MAX = 3;
const SOUNDBOARD_STREAM_MAX_PER_WINDOW = 15;
const SOUNDBOARD_STREAM_WINDOW_MS = 60 * 1000;
/** What a requester is told when the room's audio queue refuses their TTS or sound as full (audioQueue.enqueue). */
function audioQueueRefusal(r) {
    if (r && r.limit === 'requester') return `You already have ${r.max} TTS/sound requests waiting here: try again when one has played.`;
    return 'The TTS/sound queue here is full: try again when it has played a few.';
}
const GOTTI_GIF_URL = 'https://media1.tenor.com/m/Y-GsLUQT9LQAAAAd/deez-something-came-in-the-mail-today.gif';
const GOTTI_CAPTION = 'Something came in the mail today... deez nuts. GOTTI!';
// Sub-only mode (WS-I task 6): who may chat is decided in _chatRulesBlock.
const SUB_ONLY_REFUSED = 'This chat is in sub-only mode: only subscribers of this channel can chat.';
const SUB_ONLY_ANON = 'This chat is in sub-only mode: sign in and subscribe to chat.';
// A person's own lines: what someone who blocked them on the network no longer gets (network-blocks.js).
const { publicFrameJson } = require('./public-rows');
const guestLabels = require('./guest-labels');
// Paste's public notice historically has no user ID. A symbol keeps its author available
// for the room's block check without serializing that identity onto the socket.
const pasteAuthor = Symbol('paste author');
const LINE_FRAMES = new Set(['chat', 'tts', 'tts-audio', 'gotti', 'decor-updated']);
const GLOBAL_WALL_REFUSED = 'That message was not sent: global chat does not allow walls of symbols or one thing repeated. Say it in words.';
// The sender's own short mark for one send (1 to 40 letters, digits, _ or -), or undefined.
function sendRef(msg) {
    return msg && typeof msg.ref === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(msg.ref) ? msg.ref : undefined;
}
// A refusal of a `chat` send (nothing was stored or shown) names the sender's ref, when the send carried one: Global's box
// on openvibe.chat then puts those words back. A send without one (Live's chat, bots) gets the same frame as before.
function refusalOf(msg, frame) {
    const ref = sendRef(msg);
    return ref ? { ...frame, ref } : frame;
}
// A channel named on join (the overlay page's `channel: '<username>'`) → its owner, for a minute.
const CHANNEL_NAME_TTL_MS = 60 * 1000;
const _channelByName = new Map();

// The robot line's chat words (Live's /internal/chat-effects/hardware takes them as button:<word> and answers in words).
const ROBOT_LINE_WORDS = new Set(['drive', 'join', 'line', 'turn', 'leave']);
// The robot camera's chat words (plan 177; Live's server/bot/chat-look.js WORDS, less Chat's own !headup/!headdown):
// Live points the head at one fixed spot for each, and its refusal is said to the viewer, as !headup's is.
const ROBOT_LOOK_WORDS = new Set(['lookup', 'lookdown', 'lookleft', 'lookright', 'lookcenter', 'lookcentre', 'headcenter', 'headcentre']);
// Said for a line or camera word when Live failed or answered nothing (Live's own words for a robot service that did not answer).
const ROBOT_NO_ANSWER = 'The robot service did not answer. Try again in a moment.';

// Live's media effect wraps both validation and post-queue errors in HTTP 400.
// Only recognized rejections that happened before queuing/payment are safe to retry.
const mediaRefusal = /^(?:Usage: !sr <media url>|Give me a link to queue\.|Only direct media URLs are supported right now|Only http and https links are supported|Unsupported media URL\. Supported: YouTube, Vimeo, direct audio\/video files|Media requests are disabled for this channel|(?:YouTube|Vimeo|Direct media|Live stream) requests are disabled for this channel|That media is already in the queue|You already have \d+ active request\(s\) in queue|Too long \(\d+m\d+s\)\. Max allowed: \d+m\.|Not enough Vibes — this costs (?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{2})?\.|Not enough OpenCoins — this costs \d+\.|Not enough channel points — this costs \d+, you have \d+\.)$/;
// The current Live wire does not distinguish known pre-write refusals from an ambiguous
// 400/502. Match only its fixed, pre-dispatch messages; never infer from the status alone.
const mediaPreChargeRefusals = new Set([
    'OpenCoins wallet unavailable — link your OpenVibe.Network account first.',
    'Payments, donations and cashouts are paused for maintenance. Nothing was charged — please try again later.',
    'That address is not reachable from here',
    'Could not resolve that host',
    'This channel charges per minute, and the length of that link could not be read.',
]);
const pasteNeedsSignIn = 'This account is not linked to an OpenVibe account yet — sign in again and retry.';
const deniedEffect = (err) => [401, 403, 404].includes(err?.status);
/** /mute as /timeout: the seconds typed after the name, else 300 there, so the words after them stay the reason. */
function muteArgs(args) {
    const [who, ...rest] = args.split(' ');
    return Number.isFinite(parseInt(rest[0])) ? args : [who, '300', ...rest].join(' ');
}

function pasteLink(slug) {
    if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,159}$/i.test(slug)) return null;
    try {
        const url = new URL(config.web.communityUrl + '/p/' + encodeURIComponent(slug));
        return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
    } catch { return null; }
}

/** The decor fields a chat renders; strip voice settings and inventory ids from a live update. */
function displayDecor(decor) {
    const d = decor && typeof decor === 'object' ? decor : {};
    const out = {};
    if (d.nameFX && typeof d.nameFX === 'object' && /^name-fx-[a-z]{2,24}$/.test(String(d.nameFX.cssClass || ''))) {
        out.nameFX = { cssClass: String(d.nameFX.cssClass) };
    }
    if (d.particleFX && typeof d.particleFX === 'object' && /^px-[a-z]{2,24}$/.test(String(d.particleFX.cssClass || ''))
        && typeof d.particleFX.chars === 'string' && d.particleFX.chars) {
        out.particleFX = { cssClass: String(d.particleFX.cssClass), chars: d.particleFX.chars.slice(0, 16) };
    }
    if (d.hatFX && typeof d.hatFX === 'object') {
        const hat = {};
        if (typeof d.hatFX.hatChar === 'string' && d.hatFX.hatChar) hat.hatChar = d.hatFX.hatChar.slice(0, 8);
        if (/^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(d.hatFX.mediaId || ''))) hat.mediaId = String(d.hatFX.mediaId);
        if (['float', 'pulse', 'warp'].includes(d.hatFX.animated)) hat.animated = d.hatFX.animated;
        if (hat.hatChar || hat.mediaId) out.hatFX = hat;
    }
    if (d.badgeFX && typeof d.badgeFX === 'object' && /^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(d.badgeFX.mediaId || ''))) {
        out.badgeFX = { mediaId: String(d.badgeFX.mediaId) };
    }
    return out;
}

class ChatServer {
    constructor() {
        this.wss = null;
        // Every line as it is said (global-standard.js): the words of its room, also spelled across one sender's short lines.
        this.globalRuns = globalStandard.createRunGuard();
        // Lines held back, so what follows one (its preview, its translation) goes where it went: id → { why, user_id, anon_id }.
        this.heldLines = new Map();
        this.heldSpeech = new Map();   // message id -> what reading it aloud needs, for a line that is let through later (speakShownLine)
        /** @type {Map<WebSocket, { user: object|null, anonId: string, streamId: number|null, ip: string }>} */
        this.clients = new Map();
        /** @type {Map<string, number>} ip → open sockets */
        this._ipSockets = new Map();
        /** @type {Map<string, number>} IP → unified anon number (warm cache, backed by openvibe.network) */
        this.anonMap = new Map();
        this.nextAnonId = 1;
        this._anonDbLoaded = false;
        /** @type {Map<string, number>} `${ip}:${streamId}` → last message time (rate limiting) */
        this.rateLimits = new Map();
        // Room messages this process told their room were deleted (broadcastToRoom), so a send still finishing
        // never shows one to the room again. Bounded: the window is a send's few seconds, not the message's life.
        /** @type {Set<string>} `${roomId}:${messageId}` */
        this._roomDeleted = new Set();
        this.DEFAULT_RATE_LIMIT_MS = 1000; // 1 message per second
        /** Injectable time source for rate/slow-mode decisions; tests advance it instead of waiting. */
        this._now = () => (process.env.NODE_ENV === 'test' && typeof this._testNow === 'function' ? this._testNow() : Date.now());
        this._testActive = 0;
        this._testWaiters = [];
        // A brake on anons' lines a day, off unless the service's settings name a number (guest-caps.js).
        this.guestCaps = require('./guest-caps').createGuestCaps();
        /** @type {Map<string, {t: number, k: string}[]>} `${ip}:${streamId}` → recent lines (repeat guard, _repeats) */
        this.recentLines = new Map();
        // Slow mode and sub-only mode are the channel's saved settings (slowModeMs, _chatRulesBlock);
        // channelId → { slow, sub } last announced to its room (_channelSettingsSeen).
        this._announcedModes = new Map();
        this._modeWrites = new Map();   // channelId → /slow or /subonly writes running
        /** @type {WeakMap<object, Set<string>|null>} frame → the subjects who blocked its author (_blockersOf) */
        this._blockMemo = new WeakMap();
        ctx.onChannelSettings(async (channelId, settings) => await this._channelSettingsSeen(channelId, settings));
        ctx.onStreamLive(async (stream) => await this._followNewStream(stream));
        // Global's go-live cards follow their stream: past when it ends, live again when it resumes (live-cards.js).
        ctx.onStreamLive(async (stream) => await require('./live-cards').streamChanged(this, stream && stream.id));
        ctx.onStreamEnded(async (streamId) => { await ctx.refreshStream(streamId); await require('./live-cards').streamChanged(this, streamId); });
        ctx.onStreamSync(async () => await this._refreshChannelEmbeds());
        this.heartbeatInterval = null;
        // TTS and sound requests queue in Chat's database (./audio-queue.js), one room at a time.
        /** @type {Map<string, number>} `${streamId}:${userKey}` → last soundboard trigger */
        this.soundboardRateLimits = new Map();
        /** @type {Map<number, {count: number, windowStart: number}>} streamId → stream-level soundboard rate window */
        this.soundboardStreamLimits = new Map();
        this._autoDeleteSweepInterval = null;
        this._inboxRetentionInterval = null;
    }

    normalizeIp(ip) {
        let normalized = String(ip || 'unknown').trim();
        if (!normalized) normalized = 'unknown';
        if (normalized === '::1') return '127.0.0.1';
        if (normalized.startsWith('::ffff:')) return normalized.slice(7);
        return normalized;
    }

    /**
     * Extract the real client IP from Express/WS request.
     * Prefers CF-Connecting-IP (set by Cloudflare, unforgeable through proxy),
     * then X-Forwarded-For first entry, then socket remote address.
     */
    /** Admins (the site owner) pass IP / network bans — they may share a home network with a banned person. */
    /**
     * Is this viewer new to OpenVibe.Live? True for an account under a day old — unless the same
     * address has had an anon identity for longer — and for an anon first seen under a day ago.
     * Drives the default of the viewer-side "Friendly global chat" setting only.
     */
    _isNewcomer(client) {
        const DAY = 24 * 3600 * 1000;
        const age = (ts) => { if (!ts) return null; const t = Date.parse(String(ts).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(ts)) ? '' : 'Z')); return Number.isFinite(t) ? Date.now() - t : null; };
        let anonAge = null;
        try { anonAge = age(ctx.getAnonFirstSeen(this.normalizeIp(client.ip))); } catch { /* */ }
        if (client.user) {
            const userAge = age(client.user.created_at);
            if (userAge == null || userAge >= DAY) return false;
            return !(anonAge != null && anonAge >= DAY);
        }
        return anonAge == null ? false : anonAge < DAY;
    }

    _isBanExemptAdmin(client) { return !!(client && client.user && !client.user.is_banned && permissions.can(client.user, 'staff.limits.exempt')); }

    getClientIp(req) {
        // CF-Connecting-IP / X-Forwarded-For only when nginx's peer is Cloudflare (net/client-ip.js).
        return this.normalizeIp(clientIpOf(req));
    }

    /**
     * Resolve the anon number for an address. Live allocates it exactly as it did in-process
     * (openvibe.network's unified /internal/resolve-anon, falling back to its local
     * anon_ip_mappings), so a person keeps one number across chat, calls and every Live page.
     * Returns a Promise<number>; cached in memory.
     */
    async _resolveUnifiedAnonNum(ip) {
        if (this.anonMap.has(ip)) return this.anonMap.get(ip);
        const r = await ctx.resolveAnon(ip);
        if (!r.temporary) this.anonMap.set(ip, r.num);
        return r.num;
    }

    getAnonIdForIp(ip) {
        const anonKey = this.normalizeIp(ip);
        if (this.anonMap.has(anonKey)) {
            return `anon${this.anonMap.get(anonKey)}`;
        }
        // Connections resolve their number before they are registered (handleConnection), so
        // this is only reached for an address Live could not answer for: use its temporary number.
        const r = ctx.peekAnon(anonKey);
        if (r) { this.anonMap.set(anonKey, r.num); return `anon${r.num}`; }
        const num = 900000000 + (crypto.createHash('sha256').update(anonKey).digest().readUInt32BE(0) % 99999999);
        return `anon${num}`;
    }

    getAnonIdForConnection(ip, streamId = null) {
        const anonKey = this.normalizeIp(ip);
        for (const [, info] of this.clients) {
            if (info.ip !== anonKey || !info.anonId) continue;
            if (streamId == null || info.streamId === streamId) {
                return info.anonId;
            }
        }
        return this.getAnonIdForIp(anonKey);
    }

    /**
     * Attach to an existing HTTP server for WebSocket upgrade
     */
    async init(server) {
        this.wss = new WebSocket.Server({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false });

        // A room's control lease that runs out announces itself even if nobody is typing.
        controlLease.setExpiryHandler(({ room, state }) => {
            if (room && room.slug) this.broadcastToRoom(room.id, { type: 'lease', room: room.slug, state, reason: 'expired' });
        });

        // Word filter
        wordFilter.load();

        if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
        this.heartbeatInterval = setInterval(() => {
            if (!this.wss) return;

            const now = Date.now();
            for (const [ip, lastSeen] of this.rateLimits.entries()) {
                if ((now - lastSeen) > RATE_LIMIT_CACHE_TTL_MS) {
                    this.rateLimits.delete(ip);
                }
            }
            for (const [key, lines] of this.recentLines.entries()) {
                if (!lines.length || now - lines[lines.length - 1].t > REPEAT_WINDOW_MS) this.recentLines.delete(key);
            }

            this.wss.clients.forEach((ws) => {
                if (ws.isAlive === false) {
                    try { ws.terminate(); } catch {}
                    return;
                }
                ws.isAlive = false;
                try { ws.ping(); } catch {}
            });
        }, WS_HEARTBEAT_MS);

        // ── Viewer snapshot recording (every 60s) ────────────
        if (this._snapshotInterval) clearInterval(this._snapshotInterval);
        this._snapshotInterval = setInterval(async () => {
            await this._recordViewerSnapshots();
        }, 60_000);

        if (this._autoDeleteSweepInterval) clearInterval(this._autoDeleteSweepInterval);
        this._autoDeleteSweepInterval = setInterval(async () => {
            await this._sweepExpiredChatMessages();
        }, CHAT_AUTO_DELETE_SWEEP_MS);
        await this._sweepExpiredChatMessages();
        // Support inboxes keep finished conversations as long as their owners say (server/inbox/records.js): hourly.
        if (this._inboxRetentionInterval) clearInterval(this._inboxRetentionInterval);
        this._inboxRetentionInterval = setInterval(() => {
            require('../inbox/records').sweep().then((r) => { if (r.deleted) console.log(`[Inbox] retention: ${r.deleted} finished conversations removed`); }).catch((e) => console.warn('[Inbox] retention sweep:', e && e.message));
        }, 60 * 60 * 1000);
        if (this._inboxRetentionInterval.unref) this._inboxRetentionInterval.unref();

        this.wss.on('connection', (ws, req) => {
            this.handleConnection(ws, req);
        });

        // The TTS and sound queue: how each kind of request is made when its turn comes, and
        // where its frame goes. recover() resumes what a restart interrupted.
        audioQueue.init({
            performers: {
                tts: async (row, p) => await this._makeTtsAudio(await this._relabelQueuedGuest(row, p)),
                'channel-sound': async (row, p) => await this._makeChannelSoundAudio(await this._relabelQueuedGuest(row, p)),
                soundboard: async (row, p) => await this._makeSoundboardAudio(await this._relabelQueuedGuest(row, p)),
            },
            deliver: async (row, frame) => await this._broadcastTtsPayload(row.stream_id, row.channel_user_id, frame),
            // One pending policy for every kind (TTS, channel !sounds, soundboard clips): the TTS settings' room limit
            // (tts_max_queue_global) and per-requester limit (tts_max_queue_per_user), read at each request, so
            // whichever arrives first a room never holds more than its limit and a person never more than theirs.
            limits: () => {
                const l = ttsEngine.getQueueLimits();
                return { maxRoom: l.maxGlobal, maxPerRequester: l.maxPerUser };
            },
        });
        try { await audioQueue.recover(); } catch (err) { console.warn('[AudioQueue] recover failed:', err.message); }

        console.log('[Chat] WebSocket chat server initialized');
        return this.wss;
    }

    /**
     * Handle WebSocket upgrade for chat connections
     */
    handleUpgrade(req, socket, head) {
        if (req.url.startsWith('/ws/chat')) {
            this.wss.handleUpgrade(req, socket, head, (ws) => {
                this.wss.emit('connection', ws, req);
            });
            return true;
        }
        return false;
    }

    /**
     * Handle a new chat connection
     */
    handleConnection(ws, req) {
        const ip = this.getClientIp(req);

        // Diagnostic, on demand only (CHAT_LOG_IP_RESOLUTION=1): the header chain behind the resolved address. It used to
        // log every connection's addresses (its "first few" test was anonMap.size < 20, which stays small), putting
        // visitors' IPs in the journal for nothing (2026-10-17).
        if (process.env.CHAT_LOG_IP_RESOLUTION === '1') {
            console.log('[Chat] IP resolution — cf-connecting-ip:', req.headers?.['cf-connecting-ip'] || '(none)',
                '| x-forwarded-for:', req.headers?.['x-forwarded-for'] || '(none)',
                '| x-real-ip:', req.headers?.['x-real-ip'] || '(none)',
                '| socket:', req.socket?.remoteAddress || '(none)',
                '| resolved:', ip);
        }

        const urlParams = new URL(req.url, 'http://localhost').searchParams;
        // A bot's bearer; a browser's socket starts anonymous and signs in with its join, except Chat's own page in
        // another site's frame, whose session cookie it cannot read: the upgrade's cookie signs that one in (12-13).
        const token = extractWsToken(req) || embedWsToken(req);
        const streamId = parseInt(urlParams.get('stream')) || null;
        // A token in the address is never read (addresses land in logs and proxies); a bot that put one there used to
        // sit anonymous with no word why (Maticus, 2026-10-26). It is told how, once the socket is set up.
        const tokenInUrl = !token && (urlParams.has('token') || urlParams.has('access_token'));

        ws.isAlive = true;
        ws.on('pong', () => {
            ws.isAlive = true;
        });
        try { ws._socket?.setNoDelay(true); } catch {}

        // Authentication (and the anon number) is a cached call to Live now. Messages that arrive
        // meanwhile wait, in order, and are handled once the connection is registered.
        const early = [];
        let closedEarly = false;
        const onEarlyMessage = (data) => { if (process.env.NODE_ENV === 'test') this._testReceived = (this._testReceived || 0) + 1; if (early.length >= MAX_EARLY_MESSAGES) { try { ws.close(1008, 'Too many messages'); } catch {} return; } early.push(data); };
        const onEarlyClose = () => { closedEarly = true; };
        ws.on('message', onEarlyMessage);
        ws.on('close', onEarlyClose);
        ws.on('error', onEarlyClose);
        (async () => {
            // Authenticate (optional — anon if no token)
            const user = await authenticateWs(token).catch(() => null);
            if (!user) await this._resolveUnifiedAnonNum(this.normalizeIp(ip)).catch(() => {});
            await ctx.warm({ user, streamId, ip }).catch(() => {});
            ws.off('message', onEarlyMessage);
            ws.off('close', onEarlyClose);
            ws.off('error', onEarlyClose);
            if (closedEarly || ws.readyState !== WebSocket.OPEN) return;
            // The address's ?stream= (and, without one, the global feed) is a join: a token that may not read is
            // refused here, before it is in any room or receives anything of the account (apiTokenAllowsSocket).
            if (isApiTokenUser(user) && !apiTokenAllowsSocket(user.scopes, 'read')) {
                try { ws.send(JSON.stringify({ type: 'error', code: 'token.scope', message: TOKEN_REFUSALS.read, for: 'connect' })); } catch { /* closing anyway */ }
                try { ws.close(TOKEN_REFUSED_CLOSE, 'API token scope'); } catch { /* already gone */ }
                return;
            }
            this._registerConnection(ws, req, { ip, streamId, user, early, tokenIat: user ? session.tokenIat(token) : null, apiToken: isApiTokenUser(user) ? token : null });
            if (tokenInUrl) {
                this.sendTo(ws, { type: 'system', code: 'token_in_url', message: 'A token in the address is ignored, so this socket is not signed in. Send it as an "Authorization: Bearer" header when connecting, or as "token" in your join message: https://openvibe.live/docs/api-tokens#websocket-chat' });
            }
        })().catch((err) => {
            console.warn('[Chat] connection setup failed:', err.message);
            try { ws.close(1011, 'setup failed'); } catch {}
        });
    }

    /** The rest of Live's handleConnection, once the socket's identity is known. */
    _registerConnection(ws, req, { ip, streamId, user, early, tokenIat = null, apiToken = null }) {
        const perIp = this._ipSockets.get(ip) || 0;
        if (ip && ip !== 'unknown' && perIp >= MAX_CHAT_SOCKETS_PER_IP && !permissions.can(user, 'staff.limits.exempt')) {
            ws.close(4029, 'Too many connections');
            return;
        }
        this._ipSockets.set(ip, perIp + 1);
        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            const n = (this._ipSockets.get(ip) || 1) - 1;
            if (n > 0) this._ipSockets.set(ip, n); else this._ipSockets.delete(ip);
        };

        // Generate or reuse anon ID for this IP
        const anonId = user ? null : this.getAnonIdForConnection(ip, streamId);

        const clientInfo = {
            user,
            anonId,
            streamId,
            ip,
            joinedAt: Date.now(),
            // Handle Live can address replies to (arena commands) through the bridge.
            connId: crypto.randomUUID(),
            // When the socket's token was issued (seconds), so a sign-out everywhere can close it.
            tokenIat,
        };
        this.clients.set(ws, clientInfo);
        if (apiToken) API_TOKENS.set(clientInfo, apiToken);

        // Log IP for tracking (Live's ip_log; Live adds the geo enrichment)
        try {
            ctx.effects.logIp({ userId: user?.id, anonId, ip, action: 'chat' });
        } catch (e) { /* non-critical */ }

        // (No verbose welcome message — the client shows a concise "Connected to
        // chat" / "Chatting as X" instead.)

        // Send user count + users list update
        this.broadcastUserCount(streamId);
        this.broadcastUsersList(streamId);

        // ── Message handler ──────────────────────────────────
        // One socket's messages run strictly in order: a join (which may wait on Live for a
        // token or a cold stream) finishes before the chat line typed right after it.
        let chain = Promise.resolve();
        const onData = (data) => {
            if (process.env.NODE_ENV === 'test') this._testReceived = (this._testReceived || 0) + 1;
            let msg;
            try {
                msg = JSON.parse(data.toString());
            } catch (err) {
                console.warn('[Chat] Malformed message from', ws._clientIp || 'unknown', ':', err.message);
                return;
            }
            const step = chain.then(async () => await this.handleMessage(ws, msg)).catch((err) => {
                console.warn('[Chat] message handling failed:', err.message);
            });
            if (process.env.NODE_ENV === 'test') this._testTrack(step);
            chain = step;
        };
        ws.on('message', onData);
        for (const data of early || []) onData(data);

        ws.on('close', () => {
            release();
            const room = clientInfo.roomId ? { id: clientInfo.roomId, slug: clientInfo.roomSlug } : null;
            this.clients.delete(ws);
            this.broadcastUserCount(streamId);
            this.broadcastUsersList(streamId);
            if (room) this._afterPresence(room.id, room.slug).catch(() => {});
        });

        ws.on('error', (err) => {
            console.warn('[Chat] WebSocket error for', ws._clientIp || 'unknown', ':', err.message);
            release();
            const room = clientInfo.roomId ? { id: clientInfo.roomId, slug: clientInfo.roomSlug } : null;
            this.clients.delete(ws);
            if (room) this._afterPresence(room.id, room.slug).catch(() => {});
        });
    }

    /**
     * Re-authenticate a socket from a token in a join message, so an anonymous or guest socket can
     * become the signed-in member without reconnecting. A token for a different account than the one
     * the socket already carries is ignored: a socket cannot change identity mid-session.
     */
    async _applyJoinToken(client, msg) {
        if (!msg.token) return false;
        const user = await authenticateWs(msg.token).catch(() => null);
        if (!user) return false;
        if (client.user && client.user.id !== user.id) {
            console.warn(`[Chat] Ignoring token identity mismatch for ${client.user.username} -> ${user.username}`);
            return false;
        }
        const wasAnonymous = !client.user;
        client.user = user;
        if (isApiTokenUser(user)) API_TOKENS.set(client, String(msg.token)); else API_TOKENS.delete(client);
        await this._hiddenFromUserList(user);   // warm chat.presence_prefs before the next user list
        client.tokenIat = session.tokenIat(msg.token);
        client.anonId = null; // no longer anonymous
        // What they wear, warmed now (not waited for): a browser's socket signs in here, not at the upgrade's warm(), and
        // its lines go out without waiting on Live (rooms.js decorateRows).
        ctx.ensureDecor([user.id]).catch(() => {});
        if (wasAnonymous) {
            // A browser's socket arrives anonymous (the upgrade carries no token): the IP log names the
            // account and the room's list shows the member as soon as the join signs it in.
            try { ctx.effects.logIp({ userId: user.id, anonId: null, ip: client.ip, action: 'chat' }); } catch { /* non-critical */ }
            this.broadcastUsersList(client.streamId);
        }
        return true;
    }

    /**
     * Whether an hbt_ API token on this socket is refused `action` ('read' or 'send'); a refusal is answered with one
     * plain error frame and nothing is joined or sent. The token is resolved again each time (Live's answer, cached at
     * most a minute), so a token revoked while connected stops at its next line; one that no longer resolves, or now
     * names another account, is refused. People signed in with a session, and anonymous sockets, are never refused here.
     */
    async _tokenRefuses(ws, client, action, msg) {
        if (!isApiTokenUser(client.user)) return false;
        const check = await apiTokenSocketCheck(client.user, API_TOKENS.get(client), action);
        if (check.scopes !== undefined) client.user = { ...client.user, scopes: check.scopes };
        if (check.ok) return false;
        const ref = sendRef(msg);
        this.sendTo(ws, { type: 'error', code: check.code, message: check.code === 'token.scope' ? TOKEN_REFUSALS[action] : TOKEN_REFUSALS.gone, for: msg && msg.type, ref });
        // A token that may not read any more (revoked, another account, cut to `control`) must not keep the stream, the
        // room or the account's DMs this socket already receives: it is closed. Only when Live answered so: while Live
        // cannot be reached the send is refused, and the socket stays as it was.
        if (check.close) {
            client.tokenRefused = true;
            try { ws.close(TOKEN_REFUSED_CLOSE, 'API token scope'); } catch { /* already gone */ }
        }
        return true;
    }

    /**
     * Repeat guard: whether this line is the (REPEAT_MAX + 1)th of the same within REPEAT_WINDOW_MS from one sender in
     * one room. Lines compare without case or extra spaces, and every line with no letter, digit or emoji ("." "..")
     * counts as the same one. Commands ("!forward", "/slow") are never counted: a robot's driver repeats them. A
     * refused line is not remembered, so the sender is free again once the window moves on.
     */
    _repeats(key, text, now = Date.now()) {
        const line = String(text == null ? '' : text).trim().toLowerCase().replace(/\s+/g, ' ');
        if (!line || /^[!/]/.test(line)) return false;
        const k = /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(line) ? line : '·';
        const lines = (this.recentLines.get(key) || []).filter((x) => now - x.t < REPEAT_WINDOW_MS);
        if (lines.filter((x) => x.k === k).length >= REPEAT_MAX) { this.recentLines.set(key, lines); return true; }
        lines.push({ t: now, k });
        this.recentLines.set(key, lines.slice(-20));
        return false;
    }

    /**
     * Handle incoming chat message
     */
    _isChannelSendId(id) {
        return typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
    }

    _channelReceipt(channel, user, id) {
        return db.get('SELECT message_id::text AS id FROM channel_send_receipts WHERE channel_user_id = ? AND user_id = ? AND send_id = ?',
            [channel, user, id]);
    }

    _channelSendResult(ws, id, fields) {
        this.sendTo(ws, { type: 'channel_send_result', send_id: id, ...fields });
    }

    async handleMessage(ws, msg) {
        if (process.env.NODE_ENV === 'test' && msg && msg.type === '__test_barrier_probe') {
            this.sendTo(ws, { type: '__test_barrier', id: msg.id });
            return;
        }
        const client = this.clients.get(ws);
        if (!client || client.tokenRefused) return;
        // An API token sends only with the chat scope, asked again before every send.
        if (TOKEN_SENDS.has(msg.type) && await this._tokenRefuses(ws, client, 'send', msg)) return;

        // This opt-in socket uses one private receipt per send, separate from chat broadcasts.
        // Scope it to the identity and channel established by the existing authenticated join.
        let channelSend = null;
        if (client.channelEmbed && (msg.type === 'chat' || msg.type === 'channel_receipt')) {
            const id = msg.send_id;
            const channel = client.channelUserId;
            const user = client.user?.id;
            if (!this._isChannelSendId(id)) return;
            if (!user || !channel || Number(msg.channel_user_id) !== Number(channel)) {
                return this._channelSendResult(ws, id, { status: 'refused', message: 'Sign in to this channel before sending.' });
            }
            const saved = await this._channelReceipt(channel, user, id);
            if (saved) return this._channelSendResult(ws, id, { status: 'sent', id: saved.id });
            if (msg.type === 'channel_receipt') return;  // a save may still be in flight on the old socket
            const live = await require('./channel-history').channelStream(channel);
            const current = live ? Number(live.id) : null;
            if (current !== (Number(client.streamId) || null) || current !== (Number(msg.stream_id) || null)) {
                this.sendTo(ws, { type: 'stream_changed', stream_id: current, channel_user_id: channel });
                return this._channelSendResult(ws, id, { status: 'refused', message: 'The live stream changed. Try again when the channel reconnects.' });
            }
            channelSend = { id, channel, user, finished: false };
        }
        const refuseChannel = (message) => {
            if (channelSend) {
                channelSend.finished = true;
                this._channelSendResult(ws, channelSend.id, { status: 'refused', message });
            } else this.sendTo(ws, refusalOf(msg, { type: 'system', message }));
        };

        // Rate limiting (only for chat messages, not join/leave)
        if (msg.type === 'chat') {
            const now = this._now();
            const rateKey = `${client.ip}:${client.streamId || 'global'}`;
            const lastMsg = this.rateLimits.get(rateKey) || 0;
            // Slow mode of the stream that governs the room (an offline/channel-room join has no
            // stream id of its own but posts into the live room).
            const slowStreamId = client.streamId || (client.channelUserId ? await this._moderationStreamFor(client) : null);
            const streamSlowMs = await this.slowModeMs(slowStreamId);
            // The room's moderators (broadcaster, channel mods, chat staff) are not slowed: they keep
            // the flood limit only, so they can moderate and turn slow mode off again at once.
            const slowExempt = streamSlowMs > 0 && !!client.user && await permissions.canModerateStream(client.user, slowStreamId);
            const effectiveLimit = slowExempt ? this.DEFAULT_RATE_LIMIT_MS : Math.max(this.DEFAULT_RATE_LIMIT_MS, streamSlowMs);
            if (now - lastMsg < effectiveLimit) {
                refuseChannel('Slow down! You are sending messages too fast.');
                return;
            }
            this.rateLimits.set(rateKey, now);
            // The same line again and again (2026-10-23: one viewer posted "." 170 times, 36 a minute, under
            // the flood limit): the room's moderators may, everyone else is told once it repeats.
            if (this._repeats(rateKey, msg.message, now) && !(client.user && await permissions.canModerateStream(client.user, slowStreamId))) {
                refuseChannel('You already said that. Try something new.');
                return;
            }
        }

        switch (msg.type) {
            case 'chat':
                await this._warmSubOnly(client).catch(() => {});
                await this.handleChatMessage(ws, client, msg, channelSend);
                // A command may be awaiting a separate service response. A missing durable
                // chat row is not a refusal; its own callback confirms, or the client times out.
                if (channelSend && !channelSend.finished && !channelSend.command) refuseChannel('This did not add a message to the channel.');
                break;
            case 'self-delete-history':
                await this.handleSelfDeleteHistory(ws, client);
                break;
            case 'join':
            case 'join_stream': {
                // (Re-)authenticate if a token is provided
                await this._applyJoinToken(client, msg);
                if (await this._tokenRefuses(ws, client, 'read', msg)) break;
                const oldStream = client.streamId;
                let nextStreamId = parseInt(msg.streamId || msg.stream_id) || null;
                let requestedChannel = parseInt(msg.channelUserId || msg.channel_user_id) || null;
                // A room can also be named by its channel's username: the overlay page joins with
                // `channel: '<username>'` (it may be offline, so it has no stream id to join with).
                // The same channel room as `channelUserId` — with no more rights than an anonymous
                // viewer in that room has.
                if (!requestedChannel && typeof msg.channel === 'string') {
                    const named = String(msg.channel).trim();
                    if (/^[A-Za-z0-9._-]{1,80}$/.test(named)) requestedChannel = await this._channelOwnerByName(named);
                }
                client.channelEmbed = msg.channel_embed === true;
                client.channelEmbedPendingStream = undefined;
                if (client.channelEmbed) {
                    // The frame is about the channel, not a particular playback slot. Do not trust a
                    // stale stream id from its HTML, or allow it to override the intended room.
                    const active = await require('./channel-history').channelStream(requestedChannel);
                    nextStreamId = active ? Number(active.id) : null;
                }
                // Load what this room's messages will read (stream, channel policy, the viewer's
                // follows and decor, the channel's latest stream) before the socket is moved.
                await ctx.warm({ user: client.user, streamId: nextStreamId, channelUserId: requestedChannel, ip: client.ip }).catch(() => {});
                if (!nextStreamId && requestedChannel) {
                    // Offline channel room: its moderation comes from the channel's latest stream.
                    await ctx.warm({ user: null, streamId: await ctx.latestStreamIdForUser(requestedChannel), channelUserId: requestedChannel }).catch(() => {});
                }
                client.streamId = nextStreamId;
                // Channel room: the streamer's stable user id. Lets a viewer stay in
                // the SAME chat room across live-slot switches AND while the streamer
                // is offline. Prefer an explicit channelUserId from the client; else
                // derive it from the live stream's owner.
                let channelUserId = requestedChannel;
                // With a stream, the room is that stream's owner — whatever the client says. Taking the
                // client's value let a viewer join stream A's session while posting into channel B's
                // room, where B's bans and chat rules (checked against the stream) never applied.
                // A channel embed's stream was resolved from its channel above (channelStream), so its room stays
                // that channel. It does not draw element states, so it takes no element-state replay either.
                let streamIsLive = false;
                if (client.streamId && !client.channelEmbed) {
                    channelUserId = null;
                    try { const s = await ctx.getStreamById(client.streamId); if (s) { channelUserId = s.user_id; streamIsLive = !!Number(s.is_live); } } catch { /* ignore */ }
                }
                client.channelUserId = channelUserId;
                client._modStream = null;
                // Look up this member's VIP badge for the room now, so their first message has it.
                if (client.user && channelUserId) { try { vipBadges.warm(await this._subjectOfUser(client.user), await db.subjectFor(channelUserId)); } catch { /* */ } }
                // A TTS/sound queue held since a restart plays once its room has listeners again.
                audioQueue.roomJoined(audioQueue.roomKey({ streamId: client.streamId, channelUserId: client.streamId ? null : channelUserId }));
                // Update viewer counts for old and new streams
                if (oldStream !== client.streamId) {
                    if (oldStream) this.broadcastUserCount(oldStream);
                    this.broadcastUserCount(client.streamId);
                }
                // A deploy notice from this boot reaches late joiners too (once per socket; see deploy-notice.js).
                setTimeout(() => { try { require('./deploy-notice').replayTo(ws); } catch { /* optional */ } }, 1200);
                // Send identity confirmation so the client knows who it is
                const displayName = client.user ? (client.user.display_name || client.user.username) : guestLabels.nameOf(client);
                const roomStreamId = client.streamId || await this._moderationStreamFor(client);
                const streamSlowSec = Math.round(await this.slowModeMs(roomStreamId) / 1000);
                const streamSettings = await this._getChannelChatSettings(client.streamId);
                this.sendTo(ws, {
                    type: 'auth',
                    reply_ref_supported: true,
                    authenticated: !!client.user,
                    newcomer: this._isNewcomer(client),
                    username: displayName,
                    core_username: client.user?.username || null,
                    subject: client.user?.subject_id || null,
                    role: client.user ? client.user.role : 'anon',
                    user_id: client.user?.id || null,
                    ...(client.channelEmbed ? { channel_user_id: client.channelUserId, stream_id: client.streamId,
                        join_id: Number.isSafeInteger(msg.join_id) ? msg.join_id : null } : {}),
                    slowmode_seconds: streamSlowSec,
                    sub_only: !!(roomStreamId && (await this._getChannelChatSettings(roomStreamId)).sub_only),
                    allow_auto_delete: !client.streamId || streamSettings.viewer_auto_delete_enabled !== 0,
                    allow_self_delete_all: !client.streamId || streamSettings.viewer_delete_all_enabled !== 0,
                    gifs_enabled: !client.streamId || streamSettings.gifs_enabled !== 0,
                    custom_emotes_enabled: !client.streamId || streamSettings.custom_emotes_enabled !== 0,
                    custom_sounds_enabled: !client.streamId || streamSettings.custom_sounds_enabled !== 0,
                    uploads_mods_only: !!(client.streamId && streamSettings.uploads_mods_only),
                    max_sound_seconds: client.streamId ? (streamSettings.max_sound_seconds || 10) : 10,
                    emote_scale: client.streamId ? (streamSettings.emote_scale || 100) : 100,
                    soundboard_enabled: !client.streamId || streamSettings.soundboard_enabled !== 0,
                    soundboard_allow_pitch: !client.streamId || streamSettings.soundboard_allow_pitch !== 0,
                    soundboard_allow_speed: !client.streamId || streamSettings.soundboard_allow_speed !== 0,
                    // Anti-Slur Nudge says nothing to anybody (held-lines.js; the owner, 12-29: "instead of having the pop up"), and
                    // a streamer's own words are theirs. The fields stay for pages that read them: off, and empty.
                    slur_filter_enabled: false,
                    slur_filter_use_builtin: true,
                    slur_filter_disabled_categories: [],
                    slur_filter_terms: [],
                    slur_filter_regexes: [],
                    slur_filter_nudge_message: '',
                    min_auto_delete_minutes: MIN_CHAT_AUTO_DELETE_MINUTES,
                    // Language the channel lives in — the client shows "auto-translated for the
                    // streamer" when it isn't English (see server/i18n/translate.js).
                    channel_language: await this._channelLanguage(client.channelUserId),
                });
                // The element-state frames of the last moments: the Viewer Deck re-joins after every refresh of its
                // element list, and that list may be older than a frame it already drew (element-states.js). Only a
                // socket in the channel's live stream gets them, as the deck listens only then.
                if (client.channelUserId && streamIsLive) this._replayElementStates(ws, client.channelUserId);
                break;
            }
            case 'leave_stream':
                client.streamId = null;
                break;
            // Chat rooms (server/rooms/, openvibe.chat): a socket follows one room at a time.
            case 'join_room': {
                // A room socket can still arrive anonymous or as a guest: authenticate a token the
                // same way as join, so room access is resolved with the member's identity.
                await this._applyJoinToken(client, msg);
                if (await this._tokenRefuses(ws, client, 'read', msg)) break;
                const rooms = require('../rooms/rooms');
                const notFound = () => this.sendTo(ws, { type: 'room_error', room: msg.room || null, code: 'rooms.not_found', message: 'No such room' });
                const found = await rooms.bySlug(msg.room);
                const first = found ? await rooms.access(found, client.user) : null;
                if (!found || !first.read) { notFound(); break; }
                const previous = client.roomId && Number(client.roomId) !== Number(found.id) ? { id: client.roomId, slug: client.roomSlug } : null;
                client.roomId = found.id;
                client.roomSlug = found.slug;
                // Subscribed first, then read again: a deletion (closeRoom) or a private switch (refreshRoomAccess) that
                // ran while the lookups above were waiting missed this socket, as it followed no room yet. Read after
                // subscribing, the room is either seen archived or changed here, or its change comes later and reaches
                // this socket; never a channel archived meanwhile joined and counted from the old row.
                const room = await rooms.byId(found.id);
                const a = room ? await rooms.access(room, client.user) : null;
                if (!room || !a.read) {
                    if (client.roomId === found.id) { client.roomId = null; client.roomSlug = null; }
                    notFound();
                    if (previous) await this._afterPresence(previous.id, previous.slug);
                    break;
                }
                if (previous) await this._afterPresence(previous.id, previous.slug);
                // answers_by_ref: this release answers every room_message that carries a ref (room_sent or room_error with
                // the ref), so the page may keep a send until its answer. The previous release does not say it and never
                // answers by ref; a page keeping sends for it would list every stored one as not confirmed.
                // counted: whether the room's page still reports its opens to Media (rooms.viewsCounted); a page that
                // comes back to a room or server made private while it was away stops its view markers.
                this.sendTo(ws, { type: 'room_joined', room: room.slug, kind: a.kind, role: a.role, subject: client.user?.subject_id || null, can: { post: a.post, moderate: a.moderate, manage: a.manage, join: a.join, talk: a.talk }, answers_by_ref: true, reply_ref_supported: true, counted: await rooms.viewsCounted(room) });
                // An ended party has no timeline or remote to follow: a page that (re)joins one, such as a tab left
                // open whose socket came back after End, is told so and stops offering controls.
                const endedAt = room.kind === 'party' ? await this._partyEndedAt(room.id) : null;
                if (endedAt) { this.sendTo(ws, { type: 'party_ended', room: room.slug, ended_at: endedAt }); break; }
                // The shared clock and the control lease are the room's, not the socket's: a member joining
                // gets the current timeline and the current holder (common.sync-clock@1, common.control-lease@1).
                await this.sendRoomState(room, ws);
                break;
            }
            case 'leave_room': {
                const left = client.roomId ? { id: client.roomId, slug: client.roomSlug } : null;
                client.roomId = null;
                client.roomSlug = null;
                if (left) await this._afterPresence(left.id, left.slug);
                break;
            }
            // ── The shared clock (B4) ───────────────────────────────────────
            // Only the current B3 holder may set it. Chat stamps at_ms and seq, keeps the state in
            // server/rooms/sync-clock.js (memory + room_sync_clocks) and fans it out to the room.
            case 'sync': {
                if (!this._withinRate(client, 'sync', 20, 1000)) { this.sendTo(ws, { type: 'sync_error', room: client.roomSlug || null, code: 'rate', message: 'Too many clock changes; slow down.' }); break; }
                const room = await this._joinedRoom(client);
                if (!room) { this.sendTo(ws, { type: 'sync_error', room: client.roomSlug || null, code: 'sync.not_joined', message: 'Open a room first' }); break; }
                if (!client.user) { this.sendTo(ws, { type: 'sync_error', room: room.slug, code: 'sync.sign_in', message: 'Sign in to change the room\'s clock' }); break; }
                const rooms = require('../rooms/rooms');
                const access = await rooms.access(room, client.user);
                const subject = client.user.subject_id;
                if (!access.read || !subject) { this.sendTo(ws, { type: 'sync_error', room: room.slug, code: 'sync.sign_in', message: 'Sign in to change the room\'s clock' }); break; }
                if (await this._partyEnded(room.id)) { this.sendTo(ws, { type: 'sync_error', room: room.slug, code: 'party.ended', message: 'This party has ended' }); break; }
                const radioParty = await db.get("SELECT party_kind, radio_track FROM room_parties WHERE room_id = ? AND party_kind = 'radio'", [room.id]);
                if (radioParty) {
                    const track = typeof radioParty.radio_track === 'string' ? JSON.parse(radioParty.radio_track) : radioParty.radio_track;
                    if (!track || (msg.media !== undefined && msg.media !== track.audio_url)) {
                        this.sendTo(ws, { type: 'sync_error', room: room.slug, code: 'radio.licence', message: 'Choose a licensed Radio track from the queue' }); break;
                    }
                }
                let holder;
                try { holder = (await controlLease.state(room, this.roomWatchers(room.id))).holder; } catch (err) { this.sendTo(ws, { type: 'sync_error', room: room.slug, code: 'sync.lease', message: 'The room\'s remote could not be read' }); break; }
                if (holder.kind !== 'person' || holder.subject !== subject) {
                    this.sendTo(ws, { type: 'sync_error', room: room.slug, code: 'sync.not_holder', message: 'Only the person with the remote can move the room' });
                    break;
                }
                try {
                    const state = await syncClock.set(room, subject, msg);
                    this.broadcastToRoom(room.id, { type: 'sync', room: room.slug, state });
                } catch (err) {
                    this.sendTo(ws, { type: 'sync_error', room: room.slug, code: err.code || 'sync.error', message: err.code ? err.message : 'The room\'s clock did not change' });
                }
                break;
            }
            // NTP-style clock measurement on the same socket: the client sends t0, Chat answers with its
            // own clock at the same instant. Five samples and the smallest round trip give the offset.
            case 'time': {
                if (!this._withinRate(client, 'time', 60, 1000)) break;
                const id = typeof msg.id === 'string' ? msg.id.slice(0, 80) : (Number.isFinite(Number(msg.id)) ? Number(msg.id) : null);
                const t0 = Number.isFinite(Number(msg.t0)) ? Number(msg.t0) : null;
                this.sendTo(ws, { type: 'time', id, t0, t_server: Date.now() });
                break;
            }
            // ── The control lease (B3) ──────────────────────────────────────
            case 'lease.request':
            case 'lease.grant':
            case 'lease.release':
            case 'lease.take':
            case 'lease.take_back':
            case 'lease.revoke': {
                if (!this._withinRate(client, 'lease', 10, 1000)) { this.sendTo(ws, { type: 'lease_error', room: client.roomSlug || null, code: 'rate', message: 'Too many remote changes; slow down.' }); break; }
                const room = await this._joinedRoom(client);
                if (!room) { this.sendTo(ws, { type: 'lease_error', room: client.roomSlug || null, code: 'lease.not_joined', message: 'Open a room first' }); break; }
                if (!client.user) { this.sendTo(ws, { type: 'lease_error', room: room.slug, code: 'lease.sign_in', message: 'Sign in to use the room\'s remote' }); break; }
                const rooms = require('../rooms/rooms');
                const access = await rooms.access(room, client.user);
                const subject = client.user.subject_id;
                if (!access.read || !subject) { this.sendTo(ws, { type: 'lease_error', room: room.slug, code: 'lease.sign_in', message: 'Sign in to use the room\'s remote' }); break; }
                if (await this._partyEnded(room.id)) { this.sendTo(ws, { type: 'lease_error', room: room.slug, code: 'party.ended', message: 'This party has ended' }); break; }
                const watchers = this.roomWatchers(room.id);
                try {
                    if (msg.type === 'lease.request') {
                        const result = await controlLease.request(room, subject, { watchers, expires_ms: msg.expires_ms });
                        if (result.granted && result.already) this.sendTo(ws, { type: 'lease', room: room.slug, state: result.state });
                        else if (result.granted) this.broadcastToRoom(room.id, { type: 'lease', room: room.slug, state: result.state, granted: true });
                        else this.broadcastToRoom(room.id, { type: 'lease.request', room: room.slug, request: result.request });
                    } else if (msg.type === 'lease.grant') {
                        const to = msg.to || msg.holder;
                        // An AI holder acts with the room's authority, so only the owner (or chat staff) hands it the remote.
                        if (to && to.kind === 'ai' && !access.manage) { this.sendTo(ws, { type: 'lease_error', room: room.slug, code: 'lease.not_owner', message: 'Only the room\'s owner can hand the remote to an AI' }); break; }
                        const result = await controlLease.grant(room, subject, to, { watchers, expires_ms: msg.expires_ms });
                        this.broadcastToRoom(room.id, { type: 'lease', room: room.slug, state: result.state, granted: true });
                    } else if (msg.type === 'lease.release') {
                        const result = await controlLease.release(room, subject, { watchers });
                        this.broadcastToRoom(room.id, { type: 'lease', room: room.slug, state: result.state, granted: true });
                    } else {
                        // Take-back always wins: the room's owner (or chat staff) needs no holder's consent.
                        if (!access.manage) { this.sendTo(ws, { type: 'lease_error', room: room.slug, code: 'lease.not_owner', message: 'Only the room\'s owner can take the remote back' }); break; }
                        const result = await controlLease.take(room, subject, { watchers, expires_ms: msg.expires_ms });
                        this.broadcastToRoom(room.id, { type: 'lease', room: room.slug, state: result.state, taken: true });
                    }
                } catch (err) {
                    this.sendTo(ws, { type: 'lease_error', room: room.slug, code: err.code || 'lease.error', message: err.code ? err.message : 'The remote did not change' });
                }
                break;
            }
            // Support inboxes (server/inbox/inbox.js): a visitor follows their own conversation (its id and their visitor
            // token), one of the inbox's people follows the whole inbox.
            case 'inbox_watch': {
                const inboxes = require('../inbox/inbox');
                const inbox = await inboxes.get(msg.inbox);
                if (!inbox) { this.sendTo(ws, { type: 'inbox_error', code: 'inbox.not_found', message: 'No such inbox' }); break; }
                if (msg.visitor_token) {
                    const conv = await inboxes.conversation(inbox, msg.conversation);
                    if (!conv || conv.visitor_token_hash !== inboxes.hashToken(msg.visitor_token)) { this.sendTo(ws, { type: 'inbox_error', code: 'inbox.no_conversation', message: 'No such conversation' }); break; }
                    client.inboxConv = conv.id;
                    client.inboxAgent = null;
                } else {
                    await this._applyJoinToken(client, msg);
                    if (await this._tokenRefuses(ws, client, 'read', msg)) break;
                    // A visitor signed in to OpenVibe follows a conversation of their own (their openvibe.chat Messages).
                    const mine = msg.conversation && client.user ? await inboxes.conversation(inbox, msg.conversation) : null;
                    if (mine && mine.visitor_user_id != null && Number(mine.visitor_user_id) === Number(client.user.id)) {
                        client.inboxConv = mine.id;
                        client.inboxAgent = null;
                        this.sendTo(ws, { type: 'inbox_watching', inbox: inbox.id, conversation: mine.id });
                        break;
                    }
                    if (!(await inboxes.access(inbox, client.user)).role) { this.sendTo(ws, { type: 'inbox_error', code: 'inbox.not_agent', message: 'Only the inbox\'s people follow it' }); break; }
                    client.inboxAgent = inbox.id;
                    client.inboxConv = null;
                    // Removed from the inbox while this watch was being checked (removeMember drops only the watches
                    // already in place): asked again now this one is, and a lookup that fails counts as not one of them.
                    const still = await inboxes.access(inbox, client.user).then((a) => a.role, () => null);
                    if (!still) {
                        if (client.inboxAgent === inbox.id) client.inboxAgent = null;
                        this.sendTo(ws, { type: 'inbox_error', code: 'inbox.not_agent', message: 'Only the inbox\'s people follow it' });
                        break;
                    }
                }
                this.sendTo(ws, { type: 'inbox_watching', inbox: inbox.id, conversation: client.inboxConv || null });
                break;
            }
            // Feeds (server/feeds/feeds.js): anyone follows a feed's card; what reaches them is already projected.
            case 'feed_watch': {
                const feed = await require('../feeds/feeds').get(msg.feed);
                if (!feed) { this.sendTo(ws, { type: 'feed_error', code: 'feeds.not_found', message: 'No such feed' }); break; }
                client.feedId = feed.id;
                this.sendTo(ws, { type: 'feed_watching', feed: feed.id });
                break;
            }
            case 'room_message': {
                const rooms = require('../rooms/rooms');
                // The sender's own mark for this send (a short word), handed back with a refusal so the box gets these words back.
                const ref = typeof msg.ref === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(msg.ref) ? msg.ref : undefined;
                // The room is read before anything is written: if that read fails the send is answered (refused, nothing
                // stored) rather than left unanswered, so the sender's words never wait unseen for an answer that never comes.
                let room;
                try { room = client.roomId ? await rooms.bySlug(client.roomSlug) : null; }
                catch (err) {
                    console.warn('[Chat] the room could not be read for a send: ' + (err && err.message));
                    this.sendTo(ws, { type: 'room_error', code: 'rooms.not_sent', message: 'Your message was not sent. Try again.', outcome: 'refused', ref });
                    break;
                }
                // Every answer to a send with a ref says which of three it was: `room_sent` (accepted: it is stored),
                // `room_error` with outcome 'refused' (a rule of the room said no and nothing was stored, so the box may
                // offer the words again), or outcome 'unknown' (something failed and it may be stored: the box must not
                // offer it as unsent). The server never sends it again by itself.
                if (!room || room.id !== client.roomId) { this.sendTo(ws, { type: 'room_error', code: 'rooms.not_joined', message: 'Open a room first', outcome: 'refused', ref }); break; }
                let message;
                try {
                    const command = await require('./room-slash').parse(room, client.user, msg.message);
                    if (command.handled && !command.text) { this.sendTo(ws, { type: 'system', message: command.reply }); if (ref) this.sendTo(ws, { type: 'room_sent', room: room.slug, ref }); break; }
                    message = await rooms.post(room, client.user, command.handled ? command.text : msg.message, {
                        // The files Media stored for the sender (the room's box): at most four, each one theirs.
                        attachments: require('../rooms/attachments').namedAttachments(msg.attachments),
                        reply_to_id: msg.reply_to_id, reply_ref: msg.reply_ref,
                    });
                } catch (err) {
                    if (err && err.stored) {
                        // Stored, then a read or the activity failed: it is sent. The room gets it if it can be read now,
                        // and only while it is still a live message of this room: one deleted meanwhile is never sent out.
                        console.warn('[Chat] room message ' + err.stored + ' was stored; what followed failed: ' + (err && err.message));
                        try { message = await rooms.messageById(err.stored); } catch { message = null; }
                        if (message && !message.is_deleted && Number(message.room_id) === Number(room.id)) this.broadcastToRoom(room.id, { type: 'room_message', room: room.slug, message });
                        if (ref) this.sendTo(ws, { type: 'room_sent', room: room.slug, ref, id: err.stored });
                    } else if (err instanceof rooms.RoomError) {
                        this.sendTo(ws, { type: 'room_error', room: room.slug, code: err.code, message: err.message, outcome: 'refused', ref });
                    } else if (err && err.unsent) {
                        // It failed before anything was written (a read of the room's rules, the files, the names): refused.
                        console.warn('[Chat] a room send failed before it was stored: ' + err.message);
                        this.sendTo(ws, { type: 'room_error', room: room.slug, code: 'rooms.not_sent', message: 'Your message was not sent. Try again.', outcome: 'refused', ref });
                    } else {
                        this.sendTo(ws, { type: 'room_error', room: room.slug, code: 'rooms.unconfirmed', message: 'Your message may not have been sent. Check the room before you send it again.', outcome: 'unknown', ref });
                    }
                    break;
                }
                this.broadcastToRoom(room.id, { type: 'room_message', room: room.slug, message });
                if (ref) this.sendTo(ws, { type: 'room_sent', room: room.slug, ref, id: message.id });
                break;
            }
            case 'get-users':
                this.sendTo(ws, { type: 'users-list', users: await this.getUserList(client.streamId, client.user && client.user.subject_id) });
                break;
            default:
                break;
        }
    }

    /** The stream whose bans and chat settings govern an offline channel-room chatter (cached 30s). */
    async _moderationStreamFor(client) {
        if (!client || !client.channelUserId) return null;
        const now = Date.now();
        if (client._modStream && now - client._modStream.at < 30000) return client._modStream.id;
        let id = null;
        try { id = await ctx.latestStreamIdForUser(client.channelUserId); } catch { id = null; }
        client._modStream = { id, at: now };
        return id;
    }

    async handleSelfDeleteHistory(ws, client) {
        if (!client) return;

        const canBypass = client.streamId ? await permissions.canModerateStream(client.user, client.streamId) : false;
        const chatSettings = await this._getChannelChatSettings(client.streamId);
        if (client.streamId && !canBypass && chatSettings.viewer_delete_all_enabled === 0) {
            this.sendTo(ws, { type: 'error', message: 'This streamer has disabled viewer self-delete for this chat.' });
            return;
        }

        let ids = [];
        if (client.user?.id) {
            ids = await db.deleteUserChatMessages(client.user.id, {
                streamId: client.streamId || null,
                deletedBy: client.user.id,
            });
        } else if (client.anonId) {
            ids = await db.deleteAnonChatMessages(client.anonId, {
                streamId: client.streamId || null,
                deletedBy: null,
            });
        } else {
            this.sendTo(ws, { type: 'error', message: 'Join chat first before deleting history.' });
            return;
        }

        await this._broadcastDeletedMessages(client.streamId || null, ids);

        try {
            await db.logModerationAction({
                scope_type: client.streamId ? 'stream' : 'site',
                scope_id: client.streamId || undefined,
                actor_user_id: client.user?.id || undefined,
                action_type: 'self_message_delete_all',
                details: {
                    count: ids.length,
                    stream_id: client.streamId || null,
                    anon_id: client.user ? null : client.anonId,
                },
            });
        } catch { /* non-critical */ }

        this.sendTo(ws, {
            type: 'self-delete-result',
            count: ids.length,
            scope: client.streamId ? 'stream' : 'global',
        });
    }

    /**
     * Build a deduplicated list of users in a given stream (or global if null).
     * Returns { logged: [{username, display_name, avatar_url, role, presence}], anonCount: N,
     *           hiddenCount: N, online: N } (online counts the named people who are online or live).
     */
    async getUserList(streamId, viewerSubject = null) {
        return this._userListFor(await this._userListMembers(streamId), viewerSubject);
    }

    /** The people in a stream (or global), without presence: built once and shared by every viewer's list. */
    async _userListMembers(streamId) {
        const seen = new Set();
        const logged = [];
        let anonCount = 0, hiddenCount = 0;
        for (const [, c] of this.clients) {
            if (c.streamId !== streamId) continue;
            if (c.user) {
                if (seen.has(c.user.id)) continue;
                seen.add(c.user.id);
                // chat.presence_prefs: someone who turned off "show my name in user lists" is counted, not named.
                if (await this._hiddenFromUserList(c.user)) { hiddenCount++; continue; }
                const subject = c.user.subject_id || await db.subjectFor(c.user.id);
                logged.push({
                    username: c.user.username,
                    display_name: c.user.display_name || c.user.username,
                    avatar_url: c.user.avatar_url || null,
                    role: c.user.role,
                    subject: subject || null,
                });
            } else if (c.anonId) {
                if (seen.has(c.anonId)) continue;
                seen.add(c.anonId);
                anonCount++;
            }
        }
        return { logged, anonCount, hiddenCount };
    }

    /** One viewer's copy of the member list, with the presence the Network lets this viewer see. */
    async _userListFor(members, viewerSubject) {
        // The Network answers each viewer separately (a stranger's state is never disclosed), so presence is read for
        // the person who asked; it is cached 30 s per viewer and person.
        const seenPresence = await presence.forViewer(viewerSubject, members.logged.map((u) => u.subject).filter(Boolean));
        const logged = members.logged.map((u) => ({ ...u, presence: (u.subject && seenPresence.get(u.subject)) || null }));
        const { anonCount, hiddenCount } = members;
        // Online and live first, then away/dnd, then everyone else; roles and names keep the order inside a group.
        const stateRank = (u) => {
            const state = u.presence ? (u.presence.live ? 'live' : u.presence.state) : null;
            return state === 'online' || state === 'live' ? 0 : state === 'away' || state === 'dnd' ? 1 : 2;
        };
        const rolePriority = { admin: 0, global_mod: 1, streamer: 2, user: 3 };
        logged.sort((a, b) => stateRank(a) - stateRank(b) || (rolePriority[a.role] ?? 9) - (rolePriority[b.role] ?? 9) || a.display_name.localeCompare(b.display_name));
        const online = logged.filter((u) => stateRank(u) === 0).length;
        return { logged, anonCount, hiddenCount, online };
    }

    /**
     * Whether a signed-in user asked not to be named in user lists (Network user module
     * chat.presence_prefs). Synchronous: the cached record, fetched at join; not cached yet → fetch it
     * in the background and name them until it arrives.
     */
    async _hiddenFromUserList(user) {
        const subject = await this._subjectOfUser(user);
        if (!subject) return false;
        const { presence } = require('../prefs/stores');
        const cached = presence.peek(subject);
        if (cached) return cached.show_in_user_list === false;
        presence.get(subject).catch(() => {});
        return false;
    }

    /**
     * Who of `usernames` is connected to Chat right now, anywhere (global chat, a room, a DM tab):
     * { name: 'online' | 'offline' }. Presence is ephemeral and lives here, in Chat's delivery plane
     * (ADR-005 amendment 1): nothing is stored and no Events topic carries it. Someone who turned off
     * "show my name in user lists" (chat.presence_prefs) reads as offline, and so does anyone whose
     * preference cannot be read within a second: never shown when they may have asked not to be.
     */
    async presenceOf(usernames) {
        const connected = new Map();
        for (const [, c] of this.clients) if (c.user && c.user.username) connected.set(String(c.user.username).toLowerCase(), c.user);
        const { presence } = require('../prefs/stores');
        const out = {};
        for (const name of usernames) {
            const user = connected.get(String(name).toLowerCase());
            let state = 'offline';
            if (user) {
                const subject = await this._subjectOfUser(user);
                if (!subject) state = 'online';
                else {
                    let prefs = presence.peek(subject);
                    if (!prefs) {
                        await Promise.race([presence.get(subject).catch(() => {}), new Promise((r) => setTimeout(r, 1000).unref())]);
                        prefs = presence.peek(subject);
                    }
                    if (prefs && prefs.show_in_user_list !== false) state = 'online';
                }
            }
            out[name] = state;
        }
        return out;
    }

    /** Someone changed chat.presence_prefs elsewhere: read it again, then refresh the user lists they are in. */
    presenceChanged(subject) {
        if (!subject) return;
        const { presence } = require('../prefs/stores');
        presence.get(subject).catch(() => {}).then(async () => {
            const streams = new Set();
            for (const [, c] of this.clients) if (c.user && await this._subjectOfUser(c.user) === subject) streams.add(c.streamId ?? null);
            for (const sid of streams) this.broadcastUsersList(sid);
        });
    }

    /**
     * The owner of a channel named by its username (the overlay page's join: `channel: '<username>'`).
     * The answer is cached for a minute — including "no such channel" — so a socket cannot turn
     * every join into a Live lookup.
     */
    async _channelOwnerByName(name) {
        const hit = _channelByName.get(name);
        if (hit && Date.now() - hit.at < CHANNEL_NAME_TTL_MS) return hit.id;
        let id = null;
        try {
            const owner = await ctx.ensureUserByUsername(name);
            if (owner && owner.id) id = owner.id;
        } catch (e) { console.warn('[Chat] channel name not resolved:', e.message); }
        if (_channelByName.size > 500) _channelByName.clear();
        _channelByName.set(name, { id, at: Date.now() });
        return id;
    }

    /**
     * Handle a chat message. Every line goes past the help check first, whatever becomes of it (server/chat/help-notice.js):
     * text only; a hit tells the room's owner and its moderators once the line has gone where it goes.
     */
    async handleChatMessage(ws, client, msg, channelSend = null) {
        const hit = helpNotice.arrived(client, msg && msg.message, msg, this._now());
        try { return await this._handleChatLine(ws, client, msg, channelSend); }
        finally { if (hit) await helpNotice.tell(this, hit).catch(() => console.warn('[HelpNotice] not told')); }
    }

    async _handleChatLine(ws, client, msg, channelSend) {
        const privateReply = (frame) => {
            if (channelSend && !channelSend.finished) {
                channelSend.finished = true;
                this._channelSendResult(ws, channelSend.id, { status: 'refused', message: frame.message });
            } else this.sendTo(ws, frame);
        };
        // A rule said no to this line: nothing is stored or shown, and the sender's ref comes back with the reason.
        const refuse = (frame) => privateReply(refusalOf(msg, frame));
        let text = (typeof msg.message === 'string' ? msg.message : '').trim();
        // Absolute upper bound (DoS guard) = the highest value any channel/admin can configure
        // (admins can set a channel up to 6000). The REAL per-channel limit is enforced below at
        // the `max_message_length` check — this must never be lower than that or it silently
        // swallows long messages the channel actually allows.
        if (!text || text.length > 6000) {
            if (channelSend) privateReply({ type: 'error', message: 'A message has 1 to 6000 characters.' });
            return;
        }

        // ── Ban check ────────────────────────────────────────
        // This has to come before the command dispatch below, not after it. Both command paths
        // return early, so a banned viewer could still run every "!" utility command — queueing
        // and skipping media on the stream they were banned from — and every "/" command,
        // including /me, which puts their text back in the chat they are banned from. A ban means
        // no input of any kind.
        // Offline channel chat has no stream of its own; bans and chat rules come from the channel's
        // most recent stream, so a ban does not stop at the end of a broadcast.
        const modStreamId = client.streamId || await this._moderationStreamFor(client);
        if (client.user && ctx.isUserBanned(client.user.id, modStreamId)) {
            refuse({ type: 'system', message: 'You are banned from this chat.' });
            return;
        }
        if (!this._isBanExemptAdmin(client) && ctx.isIpBanned(client.ip, modStreamId)) {
            refuse({ type: 'system', message: 'You are banned from this chat.' });
            return;
        }

        // Commands are not durable chat rows. Only a correlated outcome can complete the
        // composer; a room broadcast is not evidence of delivery.
        const commandReply = channelSend && ((status, message, href) => {
            if (channelSend.finished || this.clients.get(ws) !== client || client.user?.id !== channelSend.user
                || client.channelUserId !== channelSend.channel) return;
            channelSend.finished = true;
            this._channelSendResult(ws, channelSend.id, { status, ...(message ? { message } : {}), ...(href ? { href } : {}) });
        });
        // ── Stream utility commands (!sr, !queue, !nowplaying, !skip) ──
        if (text.startsWith('!')) {
            if (channelSend) channelSend.command = true;
            try { await this.handleBangCommand(ws, client, text, commandReply); }
            catch (err) { if (commandReply) commandReply('uncertain', 'The command was not confirmed.'); else throw err; }
            return;
        }

        // ── /spoiler <text>: Discord's shorthand for a message hidden until clicked. It is sent as ||text|| (the
        // markup works anywhere in a message), so it takes the ordinary path below: filters, limits, history.
        const spoiler = /^\/spoiler(?:\s+([\s\S]*))?$/i.exec(text);
        if (spoiler) {
            const hidden = (spoiler[1] || '').replace(/\|\|/g, '').trim();
            if (!hidden) { privateReply({ type: 'system', message: 'Usage: /spoiler <text> (or ||text|| anywhere in a message)' }); return; }
            text = `||${hidden}||`;
        }

        // ── Chat commands ────────────────────────────────────
        if (text.startsWith('/')) {
            if (channelSend) channelSend.command = true;
            let performed;
            try { performed = await this.handleCommand(ws, client, text, privateReply, commandReply, refuse); }
            catch (err) { if (commandReply) commandReply('uncertain', 'The command was not confirmed.'); else throw err; }
            // /me and /shrug are transient room events, not persisted messages. Acknowledge
            // successful dispatch privately, without inventing a history ID or saving the action.
            if (performed === 'room-action' && commandReply) commandReply('performed');
            return;
        }

        // ── One GIF link plays as the GIF (server/chat/gif-links.js, 12-11): a Tenor or Giphy page, or a GIF file on
        // Tenor, Giphy or KLIPY (the shared composer sends a picked GIF as its bare address), becomes the [gif:] tag
        // every chat draws. The channel's rules below check it like a picked GIF.
        if (/^https:\/\/\S+$/i.test(text)) {
            try { text = await require('./gif-links').asGifTag(text); } catch { /* the link stays a link */ }
        }

        // ── IP Approval Mode (Anti-VPN) ─────────────────────
        // modStreamId, not client.streamId: a viewer who joins the channel room without the
        // stream id still posts into the live room (broadcastToChannelRoom).
        if (modStreamId && client.ip) {
            try {
                const stream = await ctx.getStreamById(modStreamId);
                const channel = stream?.channel_id ? await ctx.getChannelById(stream.channel_id) : (stream ? await ctx.getChannelByUserId(stream.user_id) : null);
                if (channel) {
                    const settings = await ctx.getChannelModerationSettings(channel.id);
                    if (settings?.ip_approval_mode) {
                        const isStaffBypass = permissions.can(client.user, 'staff.moderation.bypass');
                        const isOwner = client.user && stream && stream.user_id === client.user.id;
                        if (!isStaffBypass && !isOwner) {
                            if (!ctx.isIpApproved(channel.id, client.ip)) {
                                // Auto-approve IPs that have existing non-deleted chat messages in this channel's streams
                                const existing = await db.get(
                                    `SELECT 1 FROM chat_messages cm
                                     JOIN ctx_streams s ON cm.stream_id = s.id
                                     WHERE s.channel_id = ? AND cm.is_deleted = 0
                                     AND (cm.user_id = ? OR cm.anon_id = ?)
                                     LIMIT 1`,
                                    [channel.id, client.user?.id || -1, client.anonId || '']
                                );
                                if (existing) {
                                    // This user has chatted before — auto-approve their IP
                                    ctx.approveIp(channel.id, client.ip, null, 'auto_existing');
                                } else {
                                    // Hold the message for streamer approval
                                    const username = client.user ? client.user.display_name : guestLabels.nameOf(client);
                                    const waiting = await db.holdMessageForApproval({
                                        channelId: channel.id,
                                        streamId: modStreamId,
                                        ip: client.ip,
                                        userId: client.user?.id || null,
                                        anonId: client.anonId || null,
                                        username,
                                        message: text,
                                    });
                                    helpNotice.saw(msg, { pendingId: Number(waiting && waiting.lastInsertRowid) || null });
                                    privateReply({
                                        type: 'system',
                                        message: 'This channel has IP approval mode enabled. Your message is being held for review by the streamer.',
                                    });
                                    // Notify the streamer that a new IP needs approval
                                    this._notifyStreamerPendingIp(modStreamId, stream.user_id, username, client.ip);
                                    return;
                                }
                            }
                        }
                    }
                }
            } catch { /* non-critical — don't block chat for IP approval errors */ }
        }

        // ── Channel moderation settings ──────────────────────
        if (await this._chatRulesBlock(ws, client, text, modStreamId, refuse)) return;

        // The brake, when one is set (guest-caps.js), counts what every other rule let through.
        if (!client.user) {
            const refused = this.guestCaps.take(client.ip, text);
            if (refused) { refuse({ type: 'system', message: refused }); return; }
        }

        const username = client.user ? client.user.display_name : guestLabels.nameOf(client);
        const coreUsername = client.user ? client.user.username : null;
        const role = client.user ? client.user.role : 'anon';

        // Voice channel tagging — clients can tag messages with the voice channel they're in
        const voiceChannelId = (typeof msg.voiceChannelId === 'string' && msg.voiceChannelId) ? msg.voiceChannelId : null;

        // Reply-to support — client sends reply_to_id, we look up the parent message
        const replyToId = !msg.reply_ref && msg.reply_to_id ? parseInt(msg.reply_to_id) : null;
        const replyRef = msg.reply_ref ? await require('./reply-ref').resolveChat(msg.reply_ref, { streamId: client.streamId, channelUserId: client.channelUserId }) : null;
        let replyTo = null, foreignParent = false;
        if (replyToId) {
            try {
                // A line said in Global quotes only what Global shows (history-store shownInGlobal), as the REST send does.
                const inGlobal = !client.streamId && !client.channelUserId;
                const parent = inGlobal ? await require('./history-store').shownInGlobal(replyToId) : await db.getChatMessageById(replyToId);
                // A channel or stream line quotes only a line of its own room: never another channel's words by their id.
                if (parent && !require('./reply-ref').sameChatRoom(parent, { channel_user_id: client.channelUserId, stream_id: client.streamId })) foreignParent = true;
                const parentStillVisible = parent && !foreignParent && !parent.is_deleted && (await require('./relay-visibility').filter([parent])).length
                    && !require('./expiry').expired(parent.auto_delete_at);
                if (parentStillVisible) {
                    replyTo = {
                        id: parent.id,
                        username: parent.username,
                        user_id: parent.user_id,
                        ...(parent.source_platform === 'ai' ? { source_platform: 'ai' } : {}),
                        message: parent.message.length > 100 ? parent.message.slice(0, 100) + '…' : parent.message,
                    };
                }
            } catch { /* non-critical */ }
        }

        const requestedAutoDeleteMinutes = parseInt(msg.auto_delete_minutes, 10);
        const allowViewerAutoDelete = !client.streamId
            || (await this._getChannelChatSettings(client.streamId)).viewer_auto_delete_enabled !== 0
            || await permissions.canModerateStream(client.user, client.streamId);
        const autoDeleteAt = Number.isFinite(requestedAutoDeleteMinutes)
            && requestedAutoDeleteMinutes >= MIN_CHAT_AUTO_DELETE_MINUTES
            && allowViewerAutoDelete
            ? new Date(Date.now() + Math.min(MAX_CHAT_AUTO_DELETE_MINUTES, requestedAutoDeleteMinutes) * 60 * 1000).toISOString()
            : null;

        const chatMsg = {
            type: 'chat',
            username,
            core_username: coreUsername,
            user_id: client.user?.id || null,
            subject: client.user?.subject_id || null,
            anon_id: client.anonId,
            role,
            message: text,
            stream_id: client.streamId,
            channel_user_id: client.channelUserId || null,
            is_global: !client.streamId && !client.channelUserId,
            avatar_url: client.user?.avatar_url || null,
            profile_color: client.user?.profile_color || '#999',
            filtered: false,
            timestamp: new Date().toISOString(),
            auto_delete_at: autoDeleteAt,
        };

        // Preserve voice channel tag so clients can filter voice-call messages
        if (voiceChannelId) chatMsg.voiceChannelId = voiceChannelId;

        // Attach cosmetic data for chat rendering
        if (client.user?.id) {
            try {
                const cosmeticProfile = cosmetics.getCosmeticProfile(client.user.id);
                if (cosmeticProfile.nameFX) chatMsg.nameFX = cosmeticProfile.nameFX;
                if (cosmeticProfile.particleFX) chatMsg.particleFX = cosmeticProfile.particleFX;
                if (cosmeticProfile.hatFX) chatMsg.hatFX = cosmeticProfile.hatFX;
                if (cosmeticProfile.badgeFX) chatMsg.badgeFX = cosmeticProfile.badgeFX;
                if (cosmeticProfile.voiceFX) chatMsg.voiceFX = cosmeticProfile.voiceFX;
            } catch { /* non-critical */ }

            // Attach equipped tag for chat rendering
            try {
                const tagProfile = tags.getTagProfile(client.user.id);
                if (tagProfile) chatMsg.tag = tagProfile;
            } catch { /* non-critical */ }
        }

        // The creator's VIP member badge (a perk bound to `chat badge`). From the cache only: the
        // message never waits on VIP, and a miss is sent without a badge while the lookup runs; a
        // badge found then follows as a chat_vip_badge frame for this message (below).
        let vipBadgePending = null;
        if (client.user?.id && client.channelUserId) {
            try {
                const r = vipBadges.forMessage(await this._subjectOfUser(client.user), await db.subjectFor(client.channelUserId));
                if (r.badge) chatMsg.vip_badge = r.badge;
                else vipBadgePending = r.pending;
            } catch { /* no badge */ }
        }

        // A known OpenVibe link gets its card resolved now, with a second's budget: the line never waits on another
        // site. A card that arrives later is filled into the saved row (server/chat/link-cards.js).
        const refs = require('./references');
        const [{ card, pending }, recipients] = await Promise.all([
            linkCards.forSend(text), refs.bind(text, client.user?.id),
        ]);
        if (recipients.length) chatMsg.mentions = refs.publicRefs(recipients);
        if (card) chatMsg.card = card;

        // Held by its room's words, or shown there, and in Global as walls go (held-lines.js, global-standard.js).
        const inGlobal = !client.streamId && !client.channelUserId;
        const roomOwner = client.channelUserId || (client.streamId ? (await ctx.getStreamById(client.streamId).catch(() => null))?.user_id : null) || null;
        const line = { id: null, message: text, user_id: client.user?.id, anon_id: client.anonId, username, display_name: coreUsername, mirrored: !inGlobal, room: roomOwner };
        const shown = this.globalRuns.check(line, await heldLines.wordsOf(roomOwner, client.user));
        const held = shown.why ? { why: shown.why, user_id: client.user?.id || null, anon_id: client.user ? null : client.anonId } : null;

        // Save to database. The save also records the first chat in the resolved channel
        // (channel_user_id, or the stream owner), so a channel-only line counts too.
        let firstChat = false;
        try {
            if (channelSend) {
                const active = await require('./channel-history').channelStream(channelSend.channel);
                const current = active ? Number(active.id) : null;
                if (current !== (Number(client.streamId) || null)) {
                    this.sendTo(ws, { type: 'stream_changed', stream_id: current, channel_user_id: channelSend.channel });
                    privateReply({ type: 'system', message: 'The live stream changed. Try again when the channel reconnects.' });
                    return;
                }
            }
            const result = await db.saveChatMessage({
                stream_id: client.streamId || null,
                channel_user_id: client.channelUserId || null,
                user_id: client.user?.id,
                anon_id: client.anonId,
                username,
                message: text,
                message_type: 'chat',
                is_global: !client.streamId && !client.channelUserId,
                // In Global, kept only for a line it quotes: Global's history hydrates replies from this id.
                reply_to_id: (client.streamId || client.channelUserId || replyTo) && !foreignParent ? replyToId : null,
                reply_ref: replyRef,
                auto_delete_at: autoDeleteAt,
                metadata: chatMsg.vip_badge ? { vip_badge: chatMsg.vip_badge } : undefined,
                mentions: chatMsg.mentions,
                card,
                channelSendId: channelSend?.id,
                held: held && { why: held.why, hide: true },
            });
            if (result.lastInsertRowid) { chatMsg.id = Number(result.lastInsertRowid); line.id = chatMsg.id; if (held) this._rememberHeld([chatMsg.id], held); helpNotice.saw(msg, { lineId: chatMsg.id }); }
            if (channelSend && result.lastInsertRowid) {
                channelSend.finished = true;
                this._channelSendResult(ws, channelSend.id, { status: 'sent', id: String(result.lastInsertRowid) });
            }
            if (pending && result.lastInsertRowid) linkCards.fillLater('chat_messages', Number(result.lastInsertRowid), pending, text);
            // General address previews run after the line is out (server/chat/link-previews.js): the saved message
            // carries embeds: [] and a later frame carries the filled list. Channel/global viewers get the same frame.
            if (result.lastInsertRowid) {
                const id = Number(result.lastInsertRowid);
                linkPreviews.schedule({ scope: 'chat', messageId: id, text, place: client.channelUserId ? `c${client.channelUserId}` : client.streamId ? `s${client.streamId}` : 'global', onReady: (embeds) => {
                    const frame = { type: 'chat_embeds', id, embeds };
                    if (client.streamId || client.channelUserId) this.broadcastToChannelRoom(client.channelUserId, client.streamId, frame).catch(() => {});
                    else this.broadcastGlobal(frame).catch(() => {});
                } });
            }
            firstChat = !!result.first_chat;
        } catch (err) {
            if (channelSend && err?.code === 'CHAT_SEND_DUPLICATE') {
                const original = await this._channelReceipt(channelSend.channel, channelSend.user, channelSend.id);
                if (original) {
                    channelSend.finished = true;
                    this._channelSendResult(ws, channelSend.id, { status: 'sent', id: original.id });
                    return;
                }
            }
            // Not saved means not sent: a line everyone saw but history, moderation and replays never
            // have would be a ghost. Tell the sender and stop here.
            console.warn('[Chat] message not saved, not broadcast:', err && err.message);
            refuse({ type: 'error', message: 'Your message could not be sent. Please try again.' });
            return;
        }

        // Attach reply context to broadcast
        if (replyTo) chatMsg.reply_to = replyTo;
        else if (replyRef) {
            const [quoted] = await require('./reply-ref').hydrateRows([{ reply_ref: replyRef, stream_id: client.streamId, channel_user_id: client.channelUserId }]);
            chatMsg.reply_to = quoted.reply_to;
        }

        // Activity (server/chat/activity.js): the person this answers, and anyone @named. A chat line is never
        // held up by its activity; every write there is best effort.
        // Held in its own room: its writer sees it said, who moderates sees it in red, and nothing else comes of it: no
        // notification, no coins, no voice, no AI viewer that answers it.
        if (held && !inGlobal) {
            if (shown.retract.length) { await heldLines.hold(shown.retract, held.why); await this.takeOff(shown.retract, held, { channelUserId: roomOwner, streamId: client.streamId }); }
            await this.broadcastToChannelRoom(roomOwner, client.streamId, chatMsg, { held });
            if (client.streamId) await this.forwardToGlobal(client.streamId, chatMsg, { held });
            else await this.forwardToGlobalByChannel(roomOwner, chatMsg, { held });
            return;
        }

        if (client.user && client.user.id && !held) {
            const activity = require('./activity');
            if (replyTo) await activity.replyInChat({ client, message: chatMsg, parent: replyTo });
            await activity.mentionsInChat({ client, message: chatMsg, recipients });
        }

        // Live's reactions to a real chat line — OpenCoins chat bonus (logged-in users in a
        // stream), AI chat viewers (stream chat), the PowerChat overlay relay (any channel chat) —
        // are ONE call to Live per message; the coin result comes back for this socket.
        let isChannelMod = false;
        try { isChannelMod = !!(client.user && client.channelUserId && await permissions.canModerateChannel(client.user, client.channelUserId)); } catch { /* */ }
        const liveReactions = {
            award: !!(client.user?.id && client.streamId),
            ai: !!client.streamId,
            powerchat: !!client.channelUserId,
        };

        // Welcome first-time chatters in this streamer's channel. The save answered firstChat
        // (it recorded it for the resolved channel), so there is nothing left to check here.
        if (client.streamId && firstChat) {
            try {
                const welcomeName = client.user?.display_name || client.user?.username || guestLabels.nameOf(client) || 'stranger';
                await this.broadcastToStream(client.streamId, {
                    type: 'system',
                    message: `Welcome ${welcomeName} to the chat! 👋`,
                    timestamp: new Date().toISOString(),
                });
            } catch { /* non-critical */ }
        }

        // Broadcast to appropriate audience
        if (client.streamId || client.channelUserId) {
            // Deliver to the streamer's whole channel room (every live slot + offline
            // viewers) plus the specific stream room. This subsumes cross-slot
            // forwarding so a viewer isn't interrupted when the streamer switches
            // slots or briefly drops offline.
            await this.broadcastToChannelRoom(client.channelUserId, client.streamId, chatMsg);
            // Surface on the homepage global feed (tagged with the channel), unless it is a wall (global-standard.js):
            // that stays in its own room.
            if (shown.ok && client.streamId) await this.forwardToGlobal(client.streamId, chatMsg);
            else if (shown.ok) await this.forwardToGlobalByChannel(client.channelUserId, chatMsg);
            // Auto-translate (async): foreign → English for everyone, English → the channel's
            // language for a non-English streamer. Lands as a follow-up 'chat_translation'.
            await this._maybeTranslate(chatMsg, client.channelUserId, client.streamId);
            if (vipBadgePending) this._followVipBadge(vipBadgePending, chatMsg, client.channelUserId, client.streamId);
        }
        if (client.streamId) {
            // One chat everywhere (one-chat-out.js): a line the room shows and Global would show goes to the stream's other
            // chats too, when its streamer wants it. Never awaited: the chat does not wait on OpenRestream.
            if (shown.ok && chatMsg.id) {
                require('./one-chat-out').offer({ id: chatMsg.id, streamId: client.streamId, roomOwner, text, user: client.user || null, name: username,
                    autoDelete: !!autoDeleteAt, replyToName: chatMsg.reply_to ? chatMsg.reply_to.username : null })
                    .catch((err) => console.warn('[OneChat] a line did not go out:', err && err.message));
            }

            // Trigger server-side TTS synthesis (async, non-blocking).
            // identityKey uses the immutable login handle (a guest: its room's name, guest-labels speakerKeyOf) so the
            // per-user voice is stable even if the display name changes.
            await this.synthesizeAndBroadcastTTS(
                client.streamId,
                username,
                text,
                chatMsg.voiceFX,
                null,
                guestLabels.speakerKeyOf(client),
                null,
                chatMsg.id ? `m${chatMsg.id}` : null,
                client.user ? client.user.id : null,
                guestLabels.overrideKeyOf(client)
            );

            // Check for 101soundboards links in the message (async, non-blocking)
            await this.processSoundboard(ws, client, text);

            // AI chat viewers react to REAL typed chat (streamer or viewers) — sent with the
            // other Live reactions below. Bots inject via broadcastToStream directly, so this
            // path only sees genuine human messages.

        } else if (!client.channelUserId) {
            // Pure global chat (homepage) — offline channel messages were already
            // delivered to the channel room above. A slur spelled a few letters a line takes the run's earlier lines with it.
            if (shown.retract.length) {
                await heldLines.hold(shown.retract, held.why);
                await this.takeOff(shown.retract, held);
            }
            await this.broadcastGlobal(chatMsg, { held });
            if (!held) await this._maybeTranslate(chatMsg, null, null);   // said in Global itself: foreign words get English under them, as in a channel
        } else if (this._channelOwnerInRoom(client.channelUserId)) {
            // OFFLINE channel chat with the channel OWNER present in their own room:
            // synthesize TTS so their "TTS on my channel even when offline" option has
            // audio to play (client-side settings + the one-speaking-tab lock decide
            // whether it's actually audible). Owner absent = skip the synth cost.
            await this.synthesizeAndBroadcastTTS(
                null,
                username,
                text,
                chatMsg.voiceFX,
                null,
                guestLabels.speakerKeyOf(client),
                client.channelUserId,
                chatMsg.id ? `m${chatMsg.id}` : null,
                client.user ? client.user.id : null,
                guestLabels.overrideKeyOf(client)
            );
        }

        // Merge real chat into the streamer's PowerChat unified overlay (chat:write).
        // Scoped to the CHANNEL, not the live session. This used to sit inside the
        // `if (client.streamId)` block above, so it only fired while the streamer was
        // live — yet viewers can chat in a channel whenever they like, and those
        // messages are already persisted and broadcast channel-wide. The overlay simply
        // never saw them. Chat is a property of the channel; only TTS, soundboards and
        // AI viewers genuinely need a live stream.
        // Relay is per CHANNEL, not per slot: a popout pinned to an expired stream id keeps
        // chatting in the same channel, so Live's slot check (powerchat-platform
        // channelRelayEnabled) follows the channel's current live stream rather than the stale
        // id. Live adds isSubscriber from its subscriptions.
        if (liveReactions.award || liveReactions.ai || liveReactions.powerchat) {
            ctx.effects.chatMessage({
                ...liveReactions,
                stream_id: client.streamId || null,
                channel_user_id: client.channelUserId || null,
                user_id: client.user?.id || null,
                // With guest labels on, Live gets the label (username) and no anon id: nothing it reads there needs one.
                anon_id: client.user || guestLabels.enabled() ? null : (client.anonId || null),
                username,
                message: text,
                msg_id: chatMsg && chatMsg.id ? chatMsg.id : null,
                is_mod: isChannelMod,
                is_streamer: !!(client.user && client.user.id === client.channelUserId),
                powerchat_chat: {
                    chatterName: username,
                    // PowerChat is another service: a guest is its label for this channel today (anon id while labels are off).
                    externalChatterId: client.user?.id ? ('u' + client.user.id) : ('a' + (guestLabels.nameOf(client) || 'anon')),
                    message: text,
                    avatarUrl: client.user?.avatar_url || undefined,
                    isModerator: isChannelMod,
                },
            }).then((r) => {
                const coinResult = r && r.coin;
                if (coinResult) {
                    this.sendTo(ws, {
                        type: 'coin_earned',
                        coins: coinResult.coins,
                        total: coinResult.total,
                        streamerId: coinResult.streamerId,
                        reason: 'Chat bonus',
                    });
                }
            }).catch(() => { /* non-critical */ });
        }
    }

    /**
     * The channel's chat rules for a line of text a viewer puts in the room (a chat message, and
     * the text of /me and /tts): length, anonymous, links, GIF hosts, followers-only, account age,
     * floods in Global. Tells the sender and returns true when the line is refused. Words are not among
     * them: a room whose streamer turned Anti-Slur Nudge on holds the line (held-lines.js).
     */
    async _chatRulesBlock(ws, client, text, modStreamId, privateReply = (frame) => this.sendTo(ws, frame)) {
        if (!modStreamId) {
            // A channel's room with no live stream is still the streamer's; only global chat has OpenVibe's rule.
            if (client.streamId || client.channelUserId || permissions.can(client.user, 'staff.moderation.bypass')) return false;
            if (!globalStandard.isWall(text)) return false;
            privateReply({ type: 'system', message: GLOBAL_WALL_REFUSED });
            return true;
        }
        const chatSettings = await this._getChannelChatSettings(modStreamId);
        const isStaff = permissions.can(client.user, 'staff.moderation.bypass');
        const canModerateThisStream = await permissions.canModerateStream(client.user, modStreamId);

        // Max message length
        const maxLen = Math.max(50, Number(chatSettings.max_message_length || 500));
        if (text.length > maxLen) {
            privateReply({ type: 'system', message: `Message too long. Max ${maxLen} characters.` });
            return true;
        }

        // Anonymous not allowed
        if (!client.user && !chatSettings.allow_anonymous) {
            privateReply({ type: 'system', message: 'This channel requires a logged-in account to chat.' });
            return true;
        }

        // Sub-only: people with an active subscription to this channel (Live's subscriptions; Network
        // VIP does not count), the streamer, channel moderators and chat staff. Unknown (Live not
        // asked yet, or unreachable) counts as not subscribed; _warmSubOnly asked before this line.
        if (chatSettings.sub_only && !isStaff && !canModerateThisStream) {
            const ownerId = (await ctx.getStreamById(modStreamId))?.user_id || null;
            const allowed = !!(client.user && ownerId && (Number(ownerId) === Number(client.user.id) || ctx.isSubscriber(client.user.id, ownerId)));
            if (!allowed) {
                privateReply({ type: 'system', message: client.user ? SUB_ONLY_REFUSED : SUB_ONLY_ANON });
                return true;
            }
        }

        // Links disabled — exempt [gif:url] tags (validated separately)
        if (chatSettings.links_allowed === 0 && !isStaff) {
            const textWithoutGifs = text.replace(/\[gif:https?:\/\/[^\]]+\]/gi, '');
            if (/(https?:\/\/|www\.)/i.test(textWithoutGifs)) {
                privateReply({ type: 'system', message: 'Links are disabled in this channel chat.' });
                return true;
            }
        }

        // Validate [gif:url] — only allow trusted domains
        const gifTagMatch = text.match(/\[gif:(https?:\/\/[^\]]+)\]/i);
        if (gifTagMatch) {
            const ALLOWED_GIF_DOMAINS = ['tenor.com', 'giphy.com', ...require('./gif-links').GIF_HOSTS];
            try {
                const gifUrl = new URL(gifTagMatch[1]);
                if (!ALLOWED_GIF_DOMAINS.includes(gifUrl.hostname)) {
                    privateReply({ type: 'system', message: 'Only GIFs from Tenor, Giphy and KLIPY are allowed.' });
                    return true;
                }
            } catch {
                privateReply({ type: 'system', message: 'Invalid GIF URL.' });
                return true;
            }
        }

        // Followers only
        if (chatSettings.followers_only && client.user && !isStaff) {
            const stream = await ctx.getStreamById(modStreamId);
            if (stream && stream.user_id !== client.user.id && !ctx.isFollowing(client.user.id, stream.user_id)) {
                privateReply({ type: 'system', message: 'This chat is currently followers-only.' });
                return true;
            }
        }

        // Account age gate
        if (chatSettings.account_age_gate_hours && client.user && !isStaff) {
            const ageMs = Date.now() - new Date(client.user.created_at).getTime();
            if (ageMs < Number(chatSettings.account_age_gate_hours) * 3600000) {
                privateReply({ type: 'system', message: `This chat requires accounts older than ${chatSettings.account_age_gate_hours} hour(s).` });
                return true;
            }
        }

        return false;
    }

    /**
     * IP approval mode for text that is not a plain chat line (/me, /tts): refused until the
     * streamer approves the address (plain chat lines are held for review in handleChatMessage).
     */
    async _awaitingIpApproval(ws, client, modStreamId, privateReply = (frame) => this.sendTo(ws, frame)) {
        if (!modStreamId || !client.ip) return false;
        try {
            const stream = await ctx.getStreamById(modStreamId);
            const channel = stream?.channel_id ? await ctx.getChannelById(stream.channel_id) : (stream ? await ctx.getChannelByUserId(stream.user_id) : null);
            if (!channel || !(await ctx.getChannelModerationSettings(channel.id))?.ip_approval_mode) return false;
            if (client.user && (permissions.isGlobalModOrAbove(client.user) || stream.user_id === client.user.id)) return false;
            if (ctx.isIpApproved(channel.id, client.ip)) return false;
        } catch { return false; }
        privateReply({ type: 'system', message: 'This channel has IP approval mode enabled. Commands work once the streamer approves you.' });
        return true;
    }

    /**
     * Before a line is judged in a sub-only room: have the sender's subscription answer. Asks Live
     * (briefly) when there is none yet or when a cached "no" is a few seconds old (they may have just
     * subscribed); a "yes" is served from the cache. Nothing is asked outside sub-only rooms.
     */
    async _warmSubOnly(client) {
        if (!client || !client.user) return;
        const modStreamId = client.streamId || await this._moderationStreamFor(client);
        if (!modStreamId || !(await this._getChannelChatSettings(modStreamId)).sub_only) return;
        if (await permissions.canModerateStream(client.user, modStreamId)) return;
        const ownerId = (await ctx.getStreamById(modStreamId))?.user_id || null;
        if (!ownerId || Number(ownerId) === Number(client.user.id)) return;
        const state = ctx.subscriberState(client.user.id, ownerId);
        if (state !== true) await ctx.ensureSubscriber(client.user.id, ownerId, { maxAgeMs: state === false ? 5000 : 0 });
    }

    /** /me and /tts put text in the room: the same rules as a chat line. */
    async _commandTextBlocked(ws, client, text, privateReply) {
        const modStreamId = client.streamId || await this._moderationStreamFor(client);
        return await this._awaitingIpApproval(ws, client, modStreamId, privateReply) || await this._chatRulesBlock(ws, client, text, modStreamId, privateReply);
    }

    async handleBangCommand(ws, client, text, commandReply = null) {
        const parts = text.trim().split(/\s+/);
        const cmd = parts[0].toLowerCase();
        const room = { streamId: client.streamId, channelUserId: client.channelUserId };
        // Live can charge for a matching Element without returning its outcome. Capture the
        // original actor and room, and never dispatch one ahead of a retryable refusal.
        const element = room.channelUserId && client.user?.id && {
            element: true, element_command: true,
            stream_id: room.streamId || null, channel_user_id: room.channelUserId,
            user_id: client.user.id, username: client.user.display_name || client.user.username,
            message: text,
        };
        let elementSent = false;
        const triggerElement = () => {
            if (!element || elementSent) return;
            elementSent = true;
            ctx.effects.chatMessage(element).catch(() => {});
        };
        if (!commandReply) triggerElement(); // Legacy sockets have no correlated command result.
        const reply = (status, message) => {
            if (!commandReply) {
                if (message) this.sendTo(ws, { type: 'system', message });
                return;
            }
            if (status === 'performed') triggerElement();
            commandReply(status, message);
        };

        // Arena: !hype / !beef / !arena (Live server/arena/arena-chat.js) — chat can only hype; the Arena
        // is pure mic. Live runs the command. When Live delivers through Chat's ingress (LIVE_CHAT_INGRESS)
        // the sender-only replies come back in the effect response and this socket sends them; on the old
        // bridge path the body carries none and Live's sendToConn answers the connection itself.
        if (ctx.ARENA_COMMANDS.includes(cmd)) {
            ctx.effects.arenaCommand(client, cmd, parts).then((result) => {
                const replies = Array.isArray(result?.replies) ? result.replies : [];
                if (!commandReply) {
                    for (const frame of replies) this.sendTo(ws, frame);
                    return;
                }
                // These legacy commands now read The Rundown. A handled flag alone does not
                // prove a private answer arrived; never mistake it for a completed read.
                const message = replies.filter(f => f?.type === 'system' && typeof f.message === 'string')
                    .map(f => f.message.trim()).filter(Boolean).join('\n');
                if (result?.handled !== true || !message) reply('uncertain', 'The Rundown reply was not confirmed.');
                else if (message.startsWith('Easy — one command every few seconds.')) reply('refused', message);
                else if (message.startsWith('The Rundown: ')) reply('refused', 'Could not read The Rundown. Try again.');
                else reply('performed', message);
            }).catch((err) => {
                if (commandReply) reply('uncertain', 'The Rundown reply was not confirmed.');
                else console.warn('[Chat] arena-command:', err.message);
            });
            return;
        }

        if (cmd === '!1' || cmd === '!2' || cmd === '!tie') {
            const failed = 'Bench could not count that vote.';
            if (!client.user?.id) { reply('refused', 'Sign in to vote in Bench.'); return; }
            if (!client.streamId) { reply('refused', 'Join a live stream to vote in Bench.'); return; }
            const choice = cmd === '!1' ? 'left' : cmd === '!2' ? 'right' : 'tie';
            try {
                const result = await ctx.effects.benchVote(client.streamId, client.user.id, choice);
                const message = typeof result?.message === 'string' && result.message.trim() ? result.message : null;
                if (!commandReply) reply('performed', message || failed);
                else if (result?.ok === true) reply('performed', message || 'Your Bench vote is counted.');
                else if (result?.ok === false) reply('refused', message || failed);
                else reply('uncertain', 'The Bench vote was not confirmed.');
            } catch (err) {
                if (!commandReply || deniedEffect(err)) reply('refused', failed);
                else reply('uncertain', 'The Bench vote was not confirmed.');
            }
            return;
        }

        if (cmd === '!gotti') {
            const username = client.user ? client.user.display_name : guestLabels.nameOf(client);
            const coreUsername = client.user ? client.user.username : null;
            const role = client.user ? client.user.role : 'anon';
            const gottiMsg = {
                type: 'gotti',
                username,
                core_username: coreUsername,
                user_id: client.user?.id || null,
                subject: client.user?.subject_id || null,
                anon_id: client.anonId,
                role,
                stream_id: room.streamId,
                // The room a guest's label belongs to (guest-labels.js scopeOf), as on a chat line.
                channel_user_id: room.channelUserId || null,
                is_global: !room.streamId && !room.channelUserId,
                avatar_url: client.user?.avatar_url || null,
                profile_color: client.user?.profile_color || '#999',
                message: GOTTI_CAPTION,
                gif_url: GOTTI_GIF_URL,
                source_url: 'https://tenor.com/view/deez-something-came-in-the-mail-today-deez-nuts-discord-gif-20388619',
                timestamp: new Date().toISOString(),
            };

            if (client.user?.id) {
                try {
                    const cosmeticProfile = cosmetics.getCosmeticProfile(client.user.id);
                    if (cosmeticProfile.nameFX) gottiMsg.nameFX = cosmeticProfile.nameFX;
                    if (cosmeticProfile.particleFX) gottiMsg.particleFX = cosmeticProfile.particleFX;
                    if (cosmeticProfile.hatFX) gottiMsg.hatFX = cosmeticProfile.hatFX;
                    if (cosmeticProfile.badgeFX) gottiMsg.badgeFX = cosmeticProfile.badgeFX;
                } catch { /* non-critical */ }

                try {
                    const tagProfile = tags.getTagProfile(client.user.id);
                    if (tagProfile) gottiMsg.tag = tagProfile;
                } catch { /* non-critical */ }
            }

            await this._broadcastToRoom(room, gottiMsg);
            if (commandReply) reply('performed', 'GIF sent.');
            if (room.streamId) await this.forwardToGlobal(room.streamId, gottiMsg);
            return;
        }

        if (cmd === '!sb') {
            if (!client.streamId) {
                reply('refused', 'Soundboard commands only work in a stream chat.');
                return;
            }
            const chatSettings = await this._getChannelChatSettings(client.streamId);
            if (chatSettings.soundboard_enabled === 0) {
                reply('refused', 'This streamer has disabled 101soundboards in chat.');
                return;
            }
            const sbArgs = text.slice(parts[0].length).trim();
            const parsed = soundboard.parseSoundboardMessage(`!sb ${sbArgs}`, {
                allowPitch: chatSettings.soundboard_allow_pitch !== 0,
                allowSpeed: chatSettings.soundboard_allow_speed !== 0,
            });
            if (!parsed) {
                reply('refused', 'Usage: !sb <sound-id or 101soundboards URL> [100p|-100p] [0.5-3 speed]');
                return;
            }
            await this.processSoundboard(ws, client, text, commandReply && reply);
            return;
        }

        if (!client.streamId) {
            if (commandReply && element && !reservedCommands.has(cmd.slice(1))) {
                triggerElement();
                reply('uncertain', 'The channel command was not confirmed.');
                return;
            }
            reply('refused', 'Media request commands only work in a stream chat.');
            return;
        }

        const args = text.slice(parts[0].length).trim();

        try {
            const stream = await ctx.getStreamById(client.streamId);
            if (!stream?.user_id) {
                reply('refused', 'Could not resolve the current stream owner.');
                return;
            }

            // The media queue is Live's (server/media/media-queue.js: gold payment, playback,
            // the streamer's overlay). Chat keeps the commands and asks Live to act.
            const mediaFailed = (err, fallback) => this.sendTo(ws, { type: 'system', message: (err && err.message) || fallback });

            switch (cmd) {
                case '!sr':
                case '!yt':
                case '!youtube':
                case '!req':
                case '!request': {
                    if (!client.user?.id) {
                        reply('refused', 'You must be logged in to request media.');
                        return;
                    }

                    // Avoid dispatch when we already know the media input is invalid.
                    if (commandReply) {
                        try { if (!['https:', 'http:'].includes(new URL(args).protocol)) throw new Error(); }
                        catch { reply('refused', 'Use !sr with a direct HTTP or HTTPS media link.'); return; }
                    }
                    const streamId = client.streamId;
                    ctx.effects.mediaQueue('add', {
                        streamerId: stream.user_id,
                        streamId,
                        userId: client.user.id,
                        username: client.user.display_name || client.user.username,
                        input: args,
                    }).then(async ({ request } = {}) => {
                        if (!request || typeof request.title !== 'string' || !request.title.trim()
                            || (commandReply && !/^[1-9][0-9]*$/.test(String(request.id || '')))) throw new Error('No confirmed media request');
                        if (commandReply) reply('performed', 'Added to the media queue.');
                        await this.broadcastToStream(streamId, {
                            type: 'system',
                            message: `${request.username} added “${request.title}”${request.duration_seconds ? ` (${Math.floor(request.duration_seconds / 60)}m${request.duration_seconds % 60}s)` : ''} to the media queue for ${request.cost} gold.`,
                            timestamp: new Date().toISOString(),
                        });
                        this.sendTo(ws, {
                            type: 'coin_earned',
                            coins: 0,
                            currency: 'gold',
                            total: null, // client refreshes via /api/coins/balance (network wallet)
                            reason: 'Media request purchase',
                        });
                    }).catch((err) => {
                        if (commandReply && (deniedEffect(err) || (err?.status === 400
                            && (mediaRefusal.test(err.message) || mediaPreChargeRefusals.has(err.message))))) {
                            reply('refused', err.status === 400 ? err.message : 'Live refused the media request.');
                        } else if (commandReply) reply('uncertain', 'The media request was not confirmed.');
                        else this.sendTo(ws, { type: 'system', message: err.message || 'Failed to add media request.' });
                    });
                    return;
                }

                case '!queue': {
                    ctx.effects.mediaQueue('state', { streamerId: stream.user_id }).then(({ state }) => {
                        const items = state.queue.slice(0, 3);
                        if (!items.length) {
                            reply('performed', 'The media queue is empty. Use !sr, !yt, !youtube, !req, or !request with a URL to queue something.');
                            return;
                        }
                        const summary = items.map((item, index) => `#${index + 1} ${item.title}`).join(' • ');
                        reply('performed', `Queued: ${summary}`);
                    }).catch((err) => {
                        if (commandReply) reply('refused', 'Could not read the media queue. Try again.');
                        else mediaFailed(err, 'Media command failed.');
                    });
                    return;
                }

                case '!np':
                case '!nowplaying':
                case '!watching': {
                    ctx.effects.mediaQueue('state', { streamerId: stream.user_id }).then(({ state }) => {
                        if (state.now_playing) {
                            const np = state.now_playing;
                            const durText = np.duration_seconds ? ` [${Math.floor(np.duration_seconds / 60)}m${np.duration_seconds % 60}s]` : '';
                            reply('performed', `Now playing: ${np.title}${durText} (requested by ${np.username})`);
                        } else if (state.queue[0]) {
                            reply('performed', `Nothing is playing yet. Up next: ${state.queue[0].title}`);
                        } else {
                            reply('performed', 'Nothing is playing right now.');
                        }
                    }).catch((err) => {
                        if (commandReply) reply('refused', 'Could not read what is playing. Try again.');
                        else mediaFailed(err, 'Media command failed.');
                    });
                    return;
                }

                case '!skip': {
                    if (!await this.canModerate(client) && client.user?.id !== stream.user_id) {
                        reply('refused', 'Only the streamer or a moderator can skip media.');
                        return;
                    }
                    // Live runs finishCurrent(streamer, 'skipped') then startNext(streamer).
                    const streamId = client.streamId;
                    ctx.effects.mediaQueue('skip', { streamerId: stream.user_id, streamId, actorUserId: client.user?.id || null }).then(async (result) => {
                        if (!result || !Object.hasOwn(result, 'ended')) throw new Error('No confirmed media skip');
                        const { ended, next } = result;
                        if (commandReply && ended !== null && (typeof ended?.title !== 'string' || !ended.title)) throw new Error('No confirmed media skip');
                        if (ended) {
                            if (commandReply) reply('performed', 'Skipped the current media.');
                            await this.broadcastToStream(streamId, {
                                type: 'system',
                                message: `Skipped: ${ended.title}${next ? ` • Up next: ${next.title}` : ''}`,
                                timestamp: new Date().toISOString(),
                            });
                        } else {
                            reply('performed', 'Nothing is currently playing.');
                        }
                    }).catch((err) => {
                        if (commandReply && deniedEffect(err)) reply('refused', 'Live refused the media skip.');
                        else if (commandReply) reply('uncertain', 'The media skip was not confirmed.');
                        else mediaFailed(err, 'Media command failed.');
                    });
                    return;
                }

                case '!mediahelp': {
                    reply('performed', 'Media commands: !sr/!yt/!youtube/!req/!request <url>, !queue, !nowplaying, !skip');
                    return;
                }

                // ── Cozmo robot commands ───────────────
                // The robot's control socket lives in Live (controls/control-server.js), keyed by
                // the streamer's stream key; Live delivers the command.
                case '!forward':
                case '!backward':
                case '!left':
                case '!right':
                case '!liftup':
                case '!liftdown':
                case '!headup':
                case '!headdown': {
                    const cozmoMap = {
                        '!forward': 'forward', '!backward': 'backward',
                        '!left': 'turn_left', '!right': 'turn_right',
                        '!liftup': 'lift_up', '!liftdown': 'lift_down',
                        '!headup': 'head_up', '!headdown': 'head_down',
                    };
                    triggerElement();
                    this._hardwareCommand(ws, stream, cozmoMap[cmd], client);
                    return;
                }

                case '!say': {
                    if (!args) return;
                    triggerElement();
                    this._hardwareCommand(ws, stream, `say:${args.slice(0, 200)}`, client);
                    return;
                }

                default:
                    // Unknown !command → try a per-channel viewer-uploaded sound clip.
                    // Forward trailing tokens (e.g. "500p", "0.5") as pitch/speed args.
                    // Not a sound: maybe a button on the channel's robot (!ir_light, !cycle_gear …), pressed quietly.
                    if ((await this.triggerChannelSound(ws, client, stream, cmd.slice(1), parts.slice(1), null, commandReply && reply)) === false) {
                        triggerElement();
                        this._robotButton(stream, cmd.slice(1), client, ws);
                    }
                    return;
            }
        } catch (err) {
            if (commandReply) reply('uncertain', 'The command was not confirmed.');
            else this.sendTo(ws, { type: 'system', message: err.message || 'Media command failed.' });
        }
    }

    /**
     * A channel went live with a new stream: sockets still on one of its ended streams (a bot that joined
     * ?stream=<id> last time, a popout) move onto the new one and are told (`stream_changed`), so they are in its
     * viewer list, its TTS and sounds, without checking and re-joining (Maticus, 2026-10-26: "every Go Live starts a
     * new session id; bots drop off the guest list"). A socket on another stream that is still live (a second slot)
     * stays, and so does one on a different slot of the channel.
     */
    async _refreshChannelEmbeds() {
        const active = new Map();
        for (const [ws, client] of this.clients) {
            const channel = client.channelUserId;
            if (!client.channelEmbed || !channel) continue;
            if (!active.has(channel)) active.set(channel, require('./channel-history').channelStream(channel));
            const live = await active.get(channel);
            const current = live ? Number(live.id) : null;
            if (current === (Number(client.streamId) || null) || current === client.channelEmbedPendingStream) continue;
            client.channelEmbedPendingStream = current;
            // Don't move the socket under a send already underway; the numbered join moves it
            // before any next send re-arms. This also wakes clients joined when it was offline.
            this.sendTo(ws, { type: 'stream_changed', stream_id: current, channel_user_id: channel });
        }
    }

    async _followNewStream(stream) {
        const to = Number(stream && stream.id);
        const channel = Number(stream && stream.user_id);
        if (!to || !channel) return;
        const ended = new Map();   // stream id → may move (ended, and the same slot or no slot)
        const moved = [];
        for (const [ws, c] of this.clients) {
            if (c.channelEmbed || !c.streamId || Number(c.streamId) === to || Number(c.channelUserId) !== channel) continue;
            if (!ended.has(c.streamId)) {
                const old = await ctx.getStreamById(c.streamId).catch(() => null);
                const sameSlot = !old || !old.managed_stream_id || !stream.managed_stream_id || Number(old.managed_stream_id) === Number(stream.managed_stream_id);
                ended.set(c.streamId, !!old && !old.is_live && sameSlot);
            }
            if (ended.get(c.streamId)) moved.push([ws, c, c.streamId]);
        }
        if (!moved.length) return;
        await ctx.warm({ user: null, streamId: to, channelUserId: channel }).catch(() => {});
        for (const [ws, c, from] of moved) {
            c.streamId = to;
            c._modStream = null;
            this.sendTo(ws, { type: 'stream_changed', stream_id: to, previous_stream_id: from, channel_user_id: channel });
        }
        audioQueue.roomJoined(audioQueue.roomKey({ streamId: to, channelUserId: null }));
        for (const from of new Set(moved.map((m) => m[2]))) this.broadcastUserCount(from);
        this.broadcastUserCount(to);
    }

    /**
     * A robot command for the channel's OpenVibe.Bot robot, through Live (it forwards to Bot as this viewer, plan T15).
     * The viewer is named by Network subject (none when not signed in: Bot only takes commands from people). Live's
     * refusal comes back as a sentence for this viewer alone; a quiet refusal (a cooldown) says nothing.
     * Live is told the stream this viewer watches (`stream_id`, plan card 84), so a channel with a robot per stream can
     * send to the robot over that video; this and _robotButton both send it. It is the stream the word was typed on
     * (`stream`, whose owner is `streamer_user_id`), not the socket's stream when Live is asked: this is not awaited, so
     * the socket's next join or leave_stream may already have run by then.
     */
    async _hardwareCommand(ws, stream, command, client) {
        try {
            const subject = client.user ? await this._subjectOfUser(client.user) : null;
            const r = await ctx.effects.hardwareCommand(stream.user_id, command, client.user?.display_name || `anon${client.anonId || ''}`,
                { subject, userId: client.user?.id || null, streamId: stream.id });
            if (r && !r.ok && r.message) this.sendTo(ws, { type: 'system', message: r.message });
        } catch (err) {
            this.sendTo(ws, { type: 'system', message: err.message || 'The robot command failed.' });
        }
    }

    /**
     * A `!word` that is not a channel sound, pressed as the button of that name on the channel's OpenVibe.Bot robot
     * (Live: `button:<word>`; a robot made of buttons, Maticus 2026-10-26: "!ir_light does nothing"). Signed-in viewers
     * only, a plain word only, and always quiet: most channels have no robot and most words are no button, so a
     * refusal says nothing (the eight movement words and !say keep their own replies).
     * The camera's words (plan 177: !lookup, !lookleft, !lookcenter …) are said like !headup's: a signed-out viewer is
     * asked too (Live answers "Sign in …"), Live's refusal is said to the viewer, and a done look or a channel with no
     * robot says nothing. So a Live that failed or answered nothing is said for these and the line's words (ROBOT_NO_ANSWER),
     * never left quiet like a done look.
     * The robot's line (11-23): !drive, !join, !line, !turn get the viewer in the line of a robot that takes turns and
     * !leave takes them out (Live answers in words: "You are #3 in line …"). Those answers are said to the viewer, a
     * signed-out viewer hears to sign in, and a channel with no robot stays quiet.
     * The robot's stage (12-03): Live asks it first; !1 .. !6 or an answer's word votes in its poll and a stage button's
     * chat word presses it, and Live's answer (result: 'stage') is said to the viewer too.
     */
    _robotButton(stream, word, client, ws = null) {
        const said = ROBOT_LINE_WORDS.has(word) || ROBOT_LOOK_WORDS.has(word);
        if (!stream?.user_id || !/^[a-z0-9][a-z0-9_.-]{0,39}$/.test(word)) return;
        if (!client.user && !said) return;
        const work = (client.user ? this._subjectOfUser(client.user) : Promise.resolve(null))
            .then((subject) => ctx.effects.hardwareCommand(stream.user_id, `button:${word}`, client.user ? (client.user.display_name || client.user.username || '') : `anon${client.anonId || ''}`,
                { subject, userId: client.user ? client.user.id || null : null, streamId: stream.id }))
            // The line's and the camera's words, and the robot's stage (12-03: "!2" votes in its poll, "!feed" presses a
            // stage button): their answers are said to the viewer; a plain button stays quiet.
            .then((r) => {
                // A said word whose answer is no answer (Live 5xx, a timeout, a body that is not JSON) is said as such: a done
                // look says nothing, so a quiet failure would read as done. A plain button stays quiet (most channels have none).
                if (!r || typeof r !== 'object') throw new Error('no answer');
                if ((said || r.result === 'stage') && ws && r.message && r.reason !== 'no_robot') this.sendTo(ws, { type: 'system', message: r.message });
            })
            .catch(() => { if (said && ws) this.sendTo(ws, { type: 'system', message: ROBOT_NO_ANSWER }); });
        if (process.env.NODE_ENV === 'test' && typeof this._testTrack === 'function') this._testTrack(work);
    }

    /**
     * Play a per-channel viewer-uploaded sound clip (triggered by !command).
     * Silent no-op when the command is not a registered sound so unknown
     * commands don't spam the chat. Resolves false only when the word is not a sound (the caller may try a robot
     * button).
     */
    async triggerChannelSound(ws, client, stream, command, args = [], relay = null, commandReply = null) {
        const refuse = (message) => commandReply
            ? commandReply('refused', message) : (ws && message && this.sendTo(ws, { type: 'system', message }));
        let dispatched = false;
        try {
            if (!stream?.user_id || !command) return false;
            const cmd = String(command).toLowerCase();
            const sound = await db.getChannelSoundByCommand(stream.user_id, cmd);
            if (!sound) return false; // not a sound command — stay silent

            const chatSettings = await this._getChannelChatSettings(client.streamId);
            if (chatSettings.custom_sounds_enabled === 0) {
                refuse('This streamer has disabled chat sound commands.');
                return;
            }

            // Pitch/speed args (e.g. "!honk 500p 0.5"), clamped to the channel's limits.
            const mods = soundboard.parseModifiers(args || [], {
                allowPitch: chatSettings.soundboard_allow_pitch !== 0,
                allowSpeed: chatSettings.soundboard_allow_speed !== 0,
                minSpeed: chatSettings.sound_min_speed,
                maxSpeed: chatSettings.sound_max_speed,
                minPitch: chatSettings.sound_min_pitch_rate,
                maxPitch: chatSettings.sound_max_pitch_rate,
            });

            // Banned users can't trigger sounds
            if (client.user && ctx.isUserBanned(client.user.id, client.streamId)) return commandReply && refuse('You cannot use sounds in this channel.');
            if (client.ip && !this._isBanExemptAdmin(client) && ctx.isIpBanned(client.ip, client.streamId)) return commandReply && refuse('You cannot use sounds in this channel.');

            // Rate limits — reuse the soundboard limiter (per-user + per-stream window)
            const now = Date.now();
            const rateKey = `${client.streamId}:${relay ? `x${relay.username}` : (client.user ? `u${client.user.id}` : `a${client.anonId}`)}`;
            const lastUsedAt = this.soundboardRateLimits.get(rateKey) || 0;
            if ((now - lastUsedAt) < SOUNDBOARD_RATE_LIMIT_MS) {
                const remaining = Math.ceil((SOUNDBOARD_RATE_LIMIT_MS - (now - lastUsedAt)) / 1000);
                refuse(`Wait ${remaining}s before triggering another sound.`);
                return;
            }
            const streamWindow = this.soundboardStreamLimits.get(client.streamId) || { count: 0, windowStart: now };
            if ((now - streamWindow.windowStart) >= SOUNDBOARD_STREAM_WINDOW_MS) {
                streamWindow.count = 0;
                streamWindow.windowStart = now;
            }
            if (streamWindow.count >= SOUNDBOARD_STREAM_MAX_PER_WINDOW) {
                refuse('Too many sounds are playing right now — try again shortly.');
                return;
            }

            // The clip is read when its turn in the room's audio queue comes.
            if (!sound.url || !fs.existsSync(sound.url)) return commandReply && refuse('That sound clip is unavailable.');

            this.soundboardRateLimits.set(rateKey, now);
            streamWindow.count += 1;
            this.soundboardStreamLimits.set(client.streamId, streamWindow);
            const windowSlot = { streamId: client.streamId, start: streamWindow.windowStart };

            const username = relay ? relay.username
                : (client.user ? (client.user.display_name || client.user.username) : (guestLabels.nameOf(client) || 'someone'));

            // Admitted first, under the queue's one pending policy (audioQueue.init above): "played !cmd" is announced
            // and stored only for a sound the queue took; a refused one is told to its requester, nothing says it played.
            // From here a lost answer may have queued it: an unchanged retry is not offered as safe.
            dispatched = true;
            const admitted = await audioQueue.enqueue({
                kind: 'channel-sound',
                streamId: client.streamId,
                requestedBy: username,
                // A relayed chatter's lines are read under `<platform>:<name>` (Live's relays send that identity_key), so
                // their sounds count against the same per-requester limit as their TTS. A guest: guest-labels speakerKeyOf.
                identityKey: relay ? `${relay.sourcePlatform || 'relay'}:${relay.username}` : guestLabels.speakerKeyOf(client),
                label: `!${cmd}`,
                payload: { username, title: `!${cmd}`, file: sound.url, mimeType: sound.mime || 'audio/mpeg', seconds: Number(sound.duration_seconds) || 0, pitch: mods.pitch, speed: mods.speed, pitchShift: mods.pitchShift },
                start: false,
            });
            if (!admitted.queued) {
                // Nothing plays: the room's sound window is not spent on it.
                this._returnSoundWindowSlot(windowSlot);
                // Nothing was announced or queued: a correlated send is refused, so the draft may be retried.
                if (commandReply) refuse(admitted.reason === 'full' ? audioQueueRefusal(admitted) : 'The sound could not be queued.');
                else if (ws && admitted.reason === 'full') this.sendTo(ws, { type: 'system', message: audioQueueRefusal(admitted) });
                return;
            }
            try {
                // Announce as a RICH chat message (same identity/cosmetics/tag as a normal
                // message) so it shows the user's nametag, badges, avatar and cosmetics —
                // not a plain "x played !command" text line.
                const soundMsg = {
                    type: 'chat',
                    username,
                    core_username: relay ? null : (client.user ? client.user.username : null),
                    user_id: client.user?.id || null,
                    subject: relay ? null : (client.user?.subject_id || null),
                    anon_id: relay ? null : client.anonId,
                    role: relay ? (relay.role || 'external') : (client.user ? client.user.role : 'anon'),
                    message: `played !${cmd}`,
                    message_type: 'channel-sound',
                    sound: { command: cmd, pitch: mods.pitch, speed: mods.speed, pitchShift: mods.pitchShift, args: (args || []).join(' '), emoteCode: sound.emote_code || '' },
                    stream_id: client.streamId,
                    // The channel's room, as the saved row has it: a guest's label is the same live and in history.
                    channel_user_id: stream.user_id || null,
                    is_global: !client.streamId,
                    avatar_url: (relay ? relay.avatar_url : client.user?.avatar_url) || null,
                    profile_color: (relay ? relay.profile_color : client.user?.profile_color) || '#999',
                    source_platform: relay ? relay.sourcePlatform : undefined,
                    timestamp: new Date().toISOString(),
                };
                if (!relay && client.user?.id) {
                    try {
                        const cp = cosmetics.getCosmeticProfile(client.user.id);
                        if (cp.nameFX) soundMsg.nameFX = cp.nameFX;
                        if (cp.particleFX) soundMsg.particleFX = cp.particleFX;
                        if (cp.hatFX) soundMsg.hatFX = cp.hatFX;
                        if (cp.badgeFX) soundMsg.badgeFX = cp.badgeFX;
                    } catch { /* non-critical */ }
                    try {
                        const tagProfile = tags.getTagProfile(client.user.id);
                        if (tagProfile) soundMsg.tag = tagProfile;
                    } catch { /* non-critical */ }
                }
                // Persist the announce so it survives a reload — history rebuilds the
                // rich sound row from metadata (the audio itself is never replayed).
                try {
                    const saved = await db.saveChatMessage({
                        stream_id: client.streamId || null,
                        channel_user_id: stream.user_id,
                        user_id: client.user?.id,
                        anon_id: relay ? null : client.anonId,
                        username,
                        message: soundMsg.message,
                        message_type: 'channel-sound',
                        is_global: false,
                        source_platform: relay ? relay.sourcePlatform : null,
                        metadata: { sound: soundMsg.sound },
                    });
                    if (saved.lastInsertRowid) soundMsg.id = Number(saved.lastInsertRowid);
                } catch { /* non-critical */ }
                if (soundMsg.id) await audioQueue.setKey(admitted.id, `m${soundMsg.id}`).catch(() => {});
                await this.broadcastToStream(client.streamId, soundMsg);
                // Also surface it on the global chat feed / global overlay (with stream_channel).
                await this.forwardToGlobal(client.streamId, soundMsg);
            } finally {
                // Its turn comes after the announcement.
                audioQueue.pump(admitted.room).catch((err) => console.warn('[AudioQueue] pump:', err.message));
            }
            if (commandReply) commandReply('performed', 'Sound queued.');
        } catch (err) {
            if (commandReply) {
                if (dispatched) commandReply('uncertain', 'The sound was not confirmed.');
                else refuse('Could not load that channel sound.');
            }
            console.error('[ChannelSound] trigger error:', err.message);
        }
    }

    /**
     * Handle chat commands. `refuse` says no to text the command would put in the room (/me, /tts, /shrug): it is
     * privateReply plus the send's ref (refusalOf), so Global's box gets those words back. A command's own answer
     * (its usage, /help) goes through privateReply and names no ref.
     */
    async handleCommand(ws, client, text, privateReply = (frame) => this.sendTo(ws, frame), commandReply = null, refuse = privateReply) {
        const reply = (status, message, href) => commandReply
            ? commandReply(status, message, href) : (message && this.sendTo(ws, { type: 'system', message }));
        const parts = text.slice(1).split(' ');
        const cmd = parts[0].toLowerCase();
        const args = parts.slice(1).join(' ');
        const argParts = parts.slice(1);

        // The composer's command set (registry, autocomplete and the commands it added) is a
        // default-off owner switch: with it off they are unknown like any other command.
        if (!config.slashCommands.enabled && (cmd === 'shrug' || cmd === 'mute')) {
            privateReply({ type: 'system', message: `Unknown command: /${cmd}. Type /help for a list.` });
            return;
        }

        switch (cmd) {
            case 'ai': {
                // /ai pause|resume|mute <bot>|unmute <bot>|status — channel mods + owner only.
                if (!await this.canModerate(client)) { reply('refused', 'Only moderators can control the AI viewers.'); return; }
                const verb = (argParts[0] || 'status').toLowerCase();
                if (commandReply && (!['pause', 'resume', 'mute', 'unmute', 'status', 'nudge'].includes(verb)
                    || (['mute', 'unmute'].includes(verb) && !String(argParts[1] || '').replace(/^@/, '')))) {
                    reply('refused', 'Usage: /ai pause, resume, mute <viewer>, unmute <viewer>, nudge or status.');
                    return;
                }
                // Live can change in-memory state before a write/response fails, even if its handler returns 400.
                ctx.effects.aiModCommand(client.channelUserId, client.streamId, argParts, { by: client.user?.username })
                    .then((message) => {
                        if (!commandReply) reply('performed', message || 'ok');
                        else if (typeof message !== 'string' || !message.trim()) reply(verb === 'status' ? 'refused' : 'uncertain', 'AI viewers gave no confirmation.');
                        else if (/^Usage:|^AI viewers: command not supported|^AI viewers are not running right now\.$/.test(message)) reply('refused', message);
                        else reply('performed', message);
                    }).catch((err) => {
                        if (!commandReply) reply('refused', `AI viewers: ${err.message}`);
                        else if (deniedEffect(err) || verb === 'status') reply('refused', 'Live could not answer that AI viewers command.');
                        else reply('uncertain', 'The AI viewers change was not confirmed.');
                    });
                return;
            }
            case 'help':
                reply('performed', `Commands: /help, /tts <message>, /color <#hex>, /viewers, /uptime, /me <action>, /paste <content>, /spoiler <text> (or ||text||)` +
                        `\nMedia: !sr/!yt/!youtube/!req/!request <url>, !queue, !nowplaying` +
                        (await this.canModerate(client)
                            ? `\nMod: /ban <user>, /unban <user>, /timeout <user> [seconds], /clear (screens only), /slow <seconds|off>, /subonly [off], /skiptts [id], /cleartts`
                            : ''));
                break;

            case 'tts':
                if (!args) {
                    reply('refused', 'Usage: /tts <message>');
                    return;
                }
                if (await this._commandTextBlocked(ws, client, args, refuse)) return;
                {
                    const ttsMsg = {
                        type: 'tts',
                        username: client.user?.display_name || guestLabels.nameOf(client),
                        core_username: client.user?.username || null,
                        user_id: client.user?.id || null,
                        subject: client.user?.subject_id || null,
                        message: args,
                        timestamp: new Date().toISOString(),
                    };
                    // Attach voice cosmetic if equipped
                    let voiceFX = null;
                    if (client.user?.id) {
                        try {
                            const cp = cosmetics.getCosmeticProfile(client.user.id);
                            if (cp.voiceFX) {
                                ttsMsg.voiceFX = cp.voiceFX;
                                voiceFX = cp.voiceFX;
                            }
                        } catch { /* non-critical */ }
                    }
                    // Also synthesize server-side TTS for site-wide mode. Queued first, under the queue's one pending
                    // policy: a /tts the queue refuses as full is not shown to the room; its requester is told why.
                    const queued = await this.synthesizeAndBroadcastTTS(
                        client.streamId,
                        ttsMsg.username,
                        args,
                        voiceFX,
                        null,
                        guestLabels.speakerKeyOf(client),
                        null,
                        null,
                        client.user ? client.user.id : null,
                        guestLabels.overrideKeyOf(client)
                    );
                    // Neither is shown to the room: a correlated send is refused with the same words (its draft is kept).
                    if (queued && !queued.queued && queued.reason === 'full') {
                        reply('refused', audioQueueRefusal(queued));
                        break;
                    }
                    // Queueing it failed (the database): it will not be read, so the room is not shown it either.
                    if (queued && !queued.queued && queued.reason === 'error') {
                        reply('refused', 'Could not queue that TTS right now: try again.');
                        break;
                    }
                    await this._broadcastToRoom(client, ttsMsg);
                }
                if (commandReply) reply('performed');
                break;

            case 'color':
                if (!client.user) {
                    reply('refused', 'You must be logged in to change color.');
                } else if (!args || !/^#[0-9a-fA-F]{6}$/.test(args)) {
                    reply('refused', 'Usage: /color #ff00ff (hex color code)');
                } else {
                    // A network failure does not establish whether Live got as far as writing it.
                    const user = client.user;
                    ctx.effects.setUserColor(user.id, args).then(() => {
                        user.profile_color = args;
                        reply('performed', `Color set to ${args}`);
                    }).catch((err) => {
                        if (!commandReply) this.sendTo(ws, { type: 'system', message: 'Could not change your color right now. Try again.' });
                        else if ([400, 401, 403, 404].includes(err.status)) reply('refused', 'Live refused the color change.');
                        else reply('uncertain', 'The color change was not confirmed.');
                    });
                }
                break;

            case 'viewers': {
                const count = this.getStreamViewerCount(client.streamId);
                reply('performed', `${count} viewer(s) in chat`);
                break;
            }

            case 'uptime': {
                if (!client.streamId) {
                    reply('refused', 'Not in a stream chat.');
                    break;
                }
                try {
                    const stream = await ctx.getStreamById(client.streamId);
                    if (stream && stream.started_at) {
                        const start = new Date(stream.started_at.replace(' ', 'T') + 'Z').getTime();
                        const elapsed = Date.now() - start;
                        const hours = Math.floor(elapsed / 3600000);
                        const minutes = Math.floor((elapsed % 3600000) / 60000);
                        const seconds = Math.floor((elapsed % 60000) / 1000);
                        const parts = [];
                        if (hours > 0) parts.push(`${hours}h`);
                        parts.push(`${minutes}m`);
                        parts.push(`${seconds}s`);
                        reply('performed', `Stream uptime: ${parts.join(' ')}`);
                    } else {
                        reply('performed', 'Stream is offline.');
                    }
                } catch {
                    reply('refused', 'Could not determine uptime.');
                }
                break;
            }

            case 'w':
            case 'whisper':
            case 'msg': {
                reply('performed', 'Whispers have been replaced by DMs! Click the message icon in the navbar to open Messenger.');
                break;
            }

            case 'me': {
                if (!args) {
                    privateReply({ type: 'system', message: 'Usage: /me <action>' });
                    break;
                }
                if (await this._commandTextBlocked(ws, client, args, refuse)) break;
                const username = client.user?.display_name || guestLabels.nameOf(client);
                await this._broadcastToRoom(client, {
                    type: 'chat',
                    username,
                    core_username: client.user?.username || null,
                    user_id: client.user?.id || null,
                    subject: client.user?.subject_id || null,
                    role: client.user?.role || 'anon',
                    message: `* ${username} ${args}`,
                    is_action: true,
                    timestamp: new Date().toISOString(),
                });
                return 'room-action';
            }

            case 'shrug': {
                const content = `${args ? `${args} ` : ''}¯\\_(ツ)_/¯`;
                if (await this._commandTextBlocked(ws, client, content, refuse)) break;
                const username = client.user?.display_name || guestLabels.nameOf(client);
                await this._broadcastToRoom(client, { type:'chat', username, core_username:client.user?.username || null,
                    user_id:client.user?.id || null, subject: client.user?.subject_id || null, role:client.user?.role || 'anon', message:content,
                    transient_action: true, timestamp:new Date().toISOString() });
                return 'room-action';
            }

            case 'mute':
                // Five minutes unless seconds follow the name; the words after them stay the reason (ban once carries it).
                this.handleModAction(ws, client, 'timeout', args ? muteArgs(args) : '', commandReply);
                break;

            case 'ban':
                this.handleModAction(ws, client, 'ban', args, commandReply);
                break;

            case 'unban':
                this.handleModAction(ws, client, 'unban', args, commandReply);
                break;

            case 'timeout':
                this.handleModAction(ws, client, 'timeout', args, commandReply);
                break;

            case 'skiptts':
            case 'cleartts': {
                // The room's TTS and sound queue (./audio-queue.js): moderators and the broadcaster.
                // /skiptts [request id] skips the clip playing now (or that request); /cleartts
                // skips everything playing or waiting.
                if (!await this.canModerate(client)) { reply('refused', 'You do not have permission.'); return; }
                const room = audioQueue.roomKey({ streamId: client.streamId, channelUserId: client.streamId ? null : client.channelUserId });
                if (!room) { reply('refused', 'No TTS or sounds here.'); return; }
                const actor = client.user ? `user:${client.user.username}` : null;
                if (cmd === 'skiptts') {
                    const id = parseInt(argParts[0], 10);
                    const skipped = await audioQueue.skip(room, { id: Number.isFinite(id) && id > 0 ? id : null, actor });
                    reply('performed', skipped ? `Skipped ${skipped.kind === 'tts' ? 'TTS' : 'sound'} #${skipped.id}${skipped.requested_by ? ` from ${skipped.requested_by}` : ''}.` : 'Nothing to skip.');
                    if (skipped) await this.logChatModeration(client, 'tts_skip', { request_id: skipped.id, kind: skipped.kind });
                } else {
                    const ids = await audioQueue.clear(room, { actor });
                    reply('performed', ids.length ? `Cleared ${ids.length} TTS/sound request${ids.length === 1 ? '' : 's'}.` : 'The TTS and sound queue is empty.');
                    if (ids.length) await this.logChatModeration(client, 'tts_clear', { request_ids: ids });
                }
                return;
            }

            case 'clear':
                // Twitch semantics: every screen in the room is cleared, nothing is deleted. Removing
                // lines for good is a purge (dashboard) or a delete.
                if (await this.canModerate(client)) {
                    await this._broadcastToRoom(client, { type: 'clear' });
                    reply('performed', 'Chat cleared on screen; messages stay in history — use purge to remove them.');
                    await this.logChatModeration(client, client.streamId ? 'clear_chat' : 'clear_global_chat');
                } else {
                    reply('refused', 'You do not have permission.');
                }
                break;

            case 'slow': {
                if (!await this.canModerate(client)) { reply('refused', 'You do not have permission.'); break; }
                let seconds;
                if (args === 'off' || args === 'disable' || args === '0') {
                    seconds = 0;
                } else {
                    seconds = parseInt(args);
                    if (!Number.isFinite(seconds) || seconds < 0) seconds = 3;
                }
                this._setChannelModes(ws, client, { slow_mode_seconds: seconds }, 'slow mode', commandReply)
                    .then(async (ok) => { if (ok) await this.logChatModeration(client, 'slowmode_update', { seconds }); })
                    .catch(() => { if (commandReply) commandReply('uncertain', 'The slow mode change was not confirmed.'); });
                break;
            }

            case 'subonly': {
                // /subonly [on] · /subonly off — the streamer, channel mods and chat staff.
                if (!await this.canModerate(client)) { reply('refused', 'You do not have permission.'); break; }
                const off = ['off', 'disable', '0', 'false', 'no'].includes(String(args || '').trim().toLowerCase());
                this._setChannelModes(ws, client, { sub_only: off ? 0 : 1 }, 'sub-only mode', commandReply)
                    .then(async (ok) => { if (ok) await this.logChatModeration(client, 'subonly_update', { enabled: !off }); })
                    .catch(() => { if (commandReply) commandReply('uncertain', 'The sub-only mode change was not confirmed.'); });
                break;
            }

            case 'paste': {
                // /paste <content> — create a quick paste from chat
                if (!args.trim()) {
                    reply('refused', 'Usage: /paste <content to share>');
                    break;
                }
                {
                    const title = `Chat paste by ${client.user?.display_name || client.displayName || client.username || 'anon'}`;
                    const username = client.displayName || client.username || 'Anonymous';
                    const userId = client.userId || client.user?.id || null;
                    // Pastes: Live's pastes-client posts them to OpenVibe.Community, which owns pastes.
                    // Stay with the originating room even if the socket rejoins while Community answers.
                    const room = { streamId: client.streamId, channelUserId: client.channelUserId };
                    ctx.effects.createPaste({
                        title,
                        content: args.trim(),
                        language: 'auto',
                        visibility: 'public',
                        user_id: userId || undefined,
                        stream_id: client.streamId || undefined,
                    }).then(async (paste) => {
                        // Pastes live on OpenVibe.Community; link there (Chat's configured Community
                        // base), not at a Live-origin SITE_URL that only 301s.
                        const pasteUrl = pasteLink(paste?.slug);
                        if (!pasteUrl) throw new Error('No confirmed paste');
                        if (commandReply) reply('performed', 'Paste shared.', pasteUrl);
                        // Preserve the public room notice and the legacy wire shape.
                        await this._broadcastToRoom(room, {
                            type: 'system', kind: 'paste_shared', href: pasteUrl, username, [pasteAuthor]: userId,
                            channel_user_id: room.channelUserId, stream_id: room.streamId,
                            message: `📋 ${username} shared a paste: ${pasteUrl}`,
                        });
                    }).catch((err) => {
                        if (commandReply && err?.status === 502 && err.message === pasteNeedsSignIn) reply('refused', pasteNeedsSignIn);
                        else if (commandReply && deniedEffect(err)) reply('refused', 'Live refused the paste.');
                        else if (commandReply) reply('uncertain', 'The paste was not confirmed.');
                        else this.sendTo(ws, { type: 'system', message: 'Failed to create paste.' });
                    });
                }
                break;
            }

            default:
                reply('refused', `Unknown command: /${cmd}. Type /help for a list.`);
        }
    }

    /**
     * Handle mod actions (ban, unban, timeout)
     */
    handleModAction(ws, client, action, args, commandReply = null) {
        return this._handleModAction(ws, client, action, args, commandReply).catch((err) => {
            console.warn(`[Chat] /${action} failed:`, err.message);
            if (commandReply && (deniedEffect(err) || err?.status === 400)) commandReply('refused', 'Live refused that moderation action.');
            else if (commandReply) commandReply('uncertain', 'The moderation action was not confirmed.');
            else this.sendTo(ws, { type: 'system', message: err.status === 403 ? 'You do not have permission.' : `Could not ${action} right now. Try again.` });
        });
    }

    /**
     * The bans table is Live's (OpenVibe.Network policy later): Chat decides as before, Live writes
     * the row (re-checking the moderator) and Chat's ban cache is refreshed before the reply.
     */
    async _handleModAction(ws, client, action, args, commandReply = null) {
        const reply = (status, message) => commandReply
            ? commandReply(status, message) : this.sendTo(ws, { type: 'system', message });
        if (!await this.canModerate(client)) {
            reply('refused', 'You do not have permission.');
            return;
        }

        const target = args.split(' ')[0];
        if (!target) return commandReply && reply('refused', `Usage: /${action} <user>`);
        // The stream whose moderators may do this (offline channel rooms: the latest stream).
        const moderationStreamId = client.streamId || await this._moderationStreamFor(client);
        // Where the ban applies. In an offline channel room it is that channel's stream: a null
        // stream id is a SITE-WIDE ban row (and /unban with null lifts site-wide rows), which
        // only global chat — where canModerate() already requires global staff — may write.
        const scopeStreamId = client.streamId || (client.channelUserId ? moderationStreamId : null);
        const banEffect = async (row) => {
            const result = await ctx.effects.ban({ ...row, stream_id: scopeStreamId, actor_user_id: client.user.id, moderation_stream_id: moderationStreamId });
            if (commandReply && result?.ok !== true) throw new Error('No confirmed moderation action');
            return result;
        };
        const scoped = !!scopeStreamId;
        // Ban once (./ban-once.js): the same act on Twitch and Kick, after this one's write, never waited for, and only when
        // Live confirmed that write (ok), also where nobody is answered on it. The words typed after the name are the
        // reason; a time-out's seconds only when they were typed (the same parseInt that reads them).
        const parts = args.split(' ');
        const timed = action === 'timeout' && Number.isFinite(parseInt(parts[1]));
        const typed = parts.slice(timed ? 2 : 1).join(' ').trim().slice(0, 400);
        const everywhere = (act, user, written, seconds = null) => {
            if (scoped && written?.ok === true) banOnce.carry({ act, seconds, reason: typed, by: client.user, streamId: scopeStreamId, target: { user }, chatServer: this });
        };

        switch (action) {
            case 'ban': {
                // A guest label (guest-labels.js) names the guest in this room, never an account that took the same name.
                const targetUser = guestLabels.isLabel(target) ? null : await require('./references').one(target);
                if (targetUser) {
                    // Prevent non-admins from banning admins
                    if (permissions.isGlobalModOrAbove(targetUser) && targetUser.role === 'admin' && !permissions.isAdmin(client.user)) {
                        reply('refused', 'You cannot ban an admin.');
                        return;
                    }
                    const written = await banEffect({ action: 'ban', user_id: targetUser.id, reason: 'Banned by moderator', banned_by: client.user.id });
                    reply('performed', `${target} has been banned.`);
                    await this._broadcastToRoom(client, {
                        type: 'system', message: `${target} has been banned.`
                    });
                    await this.logChatModeration(client, scoped ? 'channel_ban' : 'site_ban', { username: targetUser.username }, targetUser.id);
                    everywhere('ban', targetUser, written);
                } else {
                    // Ban by anon ID
                    const anonTarget = this.findClientByAnonId(target, client.streamId);
                    if (!anonTarget) return reply('refused', 'No verified target found.');
                    await banEffect({ action: 'ban', ip_address: anonTarget.ip, anon_id: anonTarget.anonId, reason: 'Banned by moderator', banned_by: client.user.id });
                    reply('performed', `${target} has been banned.`);
                    await this.logChatModeration(client, scoped ? 'channel_anon_ban' : 'site_anon_ban', { anon_id: anonTarget.anonId });
                }
                break;
            }
            case 'timeout': {
                const duration = parseInt(args.split(' ')[1]) || 300; // Default 5 min
                // As for /ban: a guest label never names an account that took the same name.
                const targetUser = guestLabels.isLabel(target) ? null : await require('./references').one(target);
                const expires = new Date(Date.now() + duration * 1000).toISOString();
                if (targetUser) {
                    const written = await banEffect({ action: 'ban', user_id: targetUser.id, reason: `Timeout ${duration}s`, banned_by: client.user.id, expires_at: expires });
                    await this.logChatModeration(client, scoped ? 'channel_timeout' : 'site_timeout', { username: targetUser.username, duration }, targetUser.id);
                    // A time-out that ends at once here (none or fewer seconds) is none there either.
                    if (duration > 0) everywhere('timeout', targetUser, written, duration);
                }
                if (!targetUser) return reply('refused', 'No verified target found.');
                reply('performed', `${target} timed out for ${duration}s.`);
                break;
            }
            case 'unban': {
                const targetUser = guestLabels.isLabel(target) ? null : await require('./references').one(target);
                if (targetUser) {
                    const written = await banEffect({ action: 'unban', user_id: targetUser.id });
                    await this.logChatModeration(client, scoped ? 'channel_unban' : 'site_unban', { username: targetUser.username }, targetUser.id);
                    everywhere('lift', targetUser, written);
                }
                if (!targetUser) return reply('refused', 'No verified target found.');
                reply('performed', `${target} has been unbanned.`);
                break;
            }
        }
    }

    // ── Helper methods ───────────────────────────────────────
    /**
     * Synthesize TTS audio for a chat message and broadcast to stream.
     * Runs asynchronously — does not block message delivery.
     */
    // Is the channel owner connected to their OWN channel room right now? Gates
    // offline-channel TTS synthesis so we never pay for audio nobody will hear.
    _channelOwnerInRoom(channelUserId) {
        if (!channelUserId) return false;
        for (const [ws, client] of this.clients) {
            if (ws.readyState !== WebSocket.OPEN) continue;
            if (client.user && Number(client.user.id) === Number(channelUserId)
                && Number(client.channelUserId) === Number(channelUserId)) return true;
        }
        return false;
    }

    // TTS audio delivery: to the stream room while live, to the CHANNEL room for
    // offline channel chat (streamId null).
    /**
     * A line's audio goes where the line went (broadcastToChannelRoom: the stream's room and the streamer's whole
     * channel room). 12-01: with two streams of one channel live, one carrying a chat bridge, the bridge's lines showed
     * in the other stream's chat through the channel room, but their audio went only to the bridge stream's room.
     */
    async _broadcastTtsPayload(streamId, channelUserId, payload) {
        let owner = channelUserId || null;
        if (streamId && !owner) { try { owner = (await ctx.getStreamById(streamId))?.user_id || null; } catch { owner = null; } }
        // The same clip, in the voice the person equipped, on the speaker of the robot the channel is bound to (12-02),
        // a channel's !sound and a soundboard clip as well (12-03, the owner: "I don't think sound commands work on the
        // robot"), and a Mod's skip of the clip playing, or a clear, stops it there too.
        if (owner && payload && payload.type === 'tts-audio') this._robotSpeech(owner, streamId, payload);
        else if (owner && payload && payload.type === 'soundboard-audio') this._robotSound(owner, payload);
        else if (owner && payload && (payload.type === 'audio-skip' || payload.type === 'audio-clear')) ctx.effects.robotSpeech(owner, { skip: true });
        if (streamId) return await this.broadcastToChannelRoom(owner, streamId, payload);
        if (channelUserId) await this.broadcastToChannelRoom(channelUserId, null, payload);
        return undefined;
    }

    /**
     * A line's clip on the channel's robot. A robot has no device voice: a line the room reads with its own device voice
     * (the chatter's AI allowance is spent, ./speech-allowance.js) is rendered here in the voice's local stand-in, as it
     * sounded before the pause, and never asks Exchange (no paying subject). Never awaited by the room and never throws.
     */
    async _robotSpeech(owner, streamId, payload) {
        try {
            if (payload.audio || payload.engine !== 'browser') return await ctx.effects.robotSpeech(owner, payload);
            const local = await ttsEngine.synthesize(payload.message, payload.voiceId || undefined, payload.username, await this._ttsMaxLength(streamId));
            if (!local || !local.audio) return null;
            return await ctx.effects.robotSpeech(owner, { ...payload, audio: local.audio, mimeType: local.mimeType });
        } catch (err) {
            console.warn(`[TTS] robot speech: ${String(err.message || '').slice(0, 160)}`);
            return null;
        }
    }

    /** The channel's configured TTS length (streamers can raise it up to 1200); undefined uses the site default. */
    async _ttsMaxLength(streamId) {
        try { return Number((await this._getChannelChatSettings(streamId)).tts_max_length) || undefined; } catch { return undefined; }
    }

    // streamId may be null for OFFLINE channel chat — pass channelUserId instead and
    // the audio is delivered to the channel room rather than a stream room.
    //
    // Queues the utterance (./audio-queue.js); it is synthesized and sent when its turn comes.
    // Returns the queue's answer ({ queued, id } or { queued: false, reason }; reason 'error' when queueing
    // failed) or undefined when the message is not read at all.
    async synthesizeAndBroadcastTTS(streamId, username, text, voiceFX, sourcePlatform = null, identityKey = null, channelUserId = null, ttsKey = null, personUserId = null, overrideKey = null, { shown = false } = {}) {
        // A line its room holds is not read aloud either; `shown`: somebody let it through (speakShownLine).
        if (!shown && await heldLines.whyHeld(channelUserId || (await ctx.getStreamById(streamId).catch(() => null))?.user_id, { message: text, username }, personUserId ? await ctx.getUserById(personUserId).catch(() => null) : null)) {
            const id = /^m(\d+)$/.exec(String(ttsKey || ''))?.[1];
            if (id) {
                this.heldSpeech.set(Number(id), { username, text, voiceFX, sourcePlatform, identityKey, personUserId, overrideKey });
                if (this.heldSpeech.size > 500) this.heldSpeech.delete(this.heldSpeech.keys().next().value);
            }
            return;
        }
        // Queue accounting key: per-stream when live, per-channel when offline.
        const queueKey = streamId || (channelUserId ? `ch:${channelUserId}` : null);
        // Duplicate suppression by MESSAGE IDENTITY, not content: the same chat
        // message synthesized twice (duplicated bridge, double-fired relay) is a dupe;
        // a user legitimately typing the same text again is NOT and must be read
        // again. Callers pass ttsKey (the persisted message id) — the queue keeps it, so a keyed
        // message is queued once per room even across a restart. The content fallback for
        // id-less paths uses a 2s window — wide enough for a racing double delivery, far too
        // narrow to eat a real repeat.
        if (!ttsKey) {
            if (!this._recentTtsDedupe) this._recentTtsDedupe = new Map();
            const dedupeKey = `${queueKey}|${identityKey || username}|${String(text).slice(0, 200)}`;
            const nowMs = Date.now();
            const lastMs = this._recentTtsDedupe.get(dedupeKey);
            if (lastMs && nowMs - lastMs < 2000) { console.log(`[TTS] deduped duplicate synth for ${username} in ${queueKey} (same content <2s)`); return; }
            this._recentTtsDedupe.set(dedupeKey, nowMs);
            if (this._recentTtsDedupe.size > 500) {
                for (const [k, t] of this._recentTtsDedupe) if (nowMs - t > 60000) this._recentTtsDedupe.delete(k);
            }
        }
        try {
            // "." prefix = user opted this message out of TTS — never synthesize or broadcast it.
            if (String(text || '').trimStart().startsWith('.')) return;

            const settings = ttsEngine.getTTSSettings();
            if (!settings.enabled) return;

            // The chatter's Network subject, so Exchange speech runs on their allowance (M26 step 3).
            const personSubject = personUserId ? await db.subjectFor(personUserId).catch(() => null) : null;
            const r = await audioQueue.enqueue({
                kind: 'tts',
                streamId: streamId || null,
                channelUserId: streamId ? null : channelUserId,
                requestedBy: username || null,
                identityKey: identityKey || null,
                label: String(text || '').slice(0, 300),
                payload: { streamId: streamId || null, channelUserId: channelUserId || null, username, text, voiceFX: voiceFX || null, sourcePlatform: sourcePlatform || null, identityKey: identityKey || null, ttsKey: ttsKey || null, personSubject: personSubject || null, ...(overrideKey ? { overrideKey } : {}) },
                dedupeKey: ttsKey ? `tts:${ttsKey}` : null,
            });
            if (!r.queued && r.reason === 'duplicate') console.log(`[TTS] deduped duplicate synth for ${username} in ${queueKey} (same message id)`);
            return r;
        } catch (err) {
            console.error('[TTS] queue error:', err.message);
            return { queued: false, reason: 'error' };
        }
    }

    /**
     * A request queued while guest labels were off (its key `anon:anon<N>`), played with them on: the room and the robot get
     * the guest's label for that room today, never the anon number (guest-labels relabelQueued). The room is the channel's,
     * as nameOf has it for the guest; when the stream cannot be read, the stream's own scope (a label all the same).
     */
    async _relabelQueuedGuest(row, p) {
        if (!guestLabels.enabled() || !/^anon:anon\d+$/i.test(String(row && row.identity_key || ''))) return p;
        let owner = row.channel_user_id || null;
        if (!owner && row.stream_id) { try { owner = (await ctx.getStreamById(row.stream_id))?.user_id || null; } catch { owner = null; } }
        return guestLabels.relabelQueued(row.identity_key, p, guestLabels.scopeOf({ channel_user_id: owner, stream_id: row.stream_id }));
    }

    /** The queue's TTS performer: synthesize now, return the tts-audio frame (./audio-queue.js). */
    async _makeTtsAudio(p) {
        const settings = ttsEngine.getTTSSettings();
        if (!settings.enabled) throw new Error('TTS is disabled');

        // Determine voice ID from equipped cosmetic
        let voiceId = null;
        if (p.voiceFX?.itemId && ttsEngine.VOICE_CATALOG[p.voiceFX.itemId]) {
            voiceId = p.voiceFX.itemId;
        } else if (p.voiceFX?.itemId) {
            // A worn voice Chat does not know (renamed, or new in Live) is never silent: Gary reads, and the log says so once.
            ttsEngine.warnUnknownVoice(p.voiceFX.itemId);
            voiceId = 'gary';
        }

        // Honor the channel's configured TTS length (streamers can raise it up to 1200);
        // falls back to the site default when unset. Without this the server synth always
        // truncated at the global 200 even when the channel allowed more.
        const ttsMaxOverride = await this._ttsMaxLength(p.streamId);

        let result;
        // An admin-set voice wins over everything (12-02: it applied only to chatters with no equipped voice while
        // per-user voices were on, so an admin's change to someone with a voice of their own did nothing).
        // A guest with labels on: a voice set under its label today, else one set under its anon id (guest-labels overrideKeyOf).
        const override = await ttsEngine.overrideFor(p.identityKey || p.username) || (p.overrideKey ? await ttsEngine.overrideFor(p.overrideKey) : null);
        if (override) result = await ttsEngine.synthesizeWithOverride(p.text, override, p.username, ttsMaxOverride, p.personSubject);
        else if (!voiceId && settings.perUserVoices) {
            // No equipped cosmetic voice → give this chatter a stable per-username voice.
            const idKey = p.identityKey || p.username || 'anon';
            result = await ttsEngine.synthesizeUserVoice(p.text, idKey, p.username, ttsMaxOverride);
        } else {
            result = await ttsEngine.synthesize(p.text, voiceId || settings.defaultVoice, p.username, ttsMaxOverride, p.personSubject);
        }
        if (!result) return null;

        return {
            durationMs: audioQueue.estimatePlayMs({ audio: result.audio, mimeType: result.mimeType }),
            frame: {
                type: 'tts-audio',
                username: p.username,
                // Stable sender identity ("user:<login>" / "anon:<id>") so clients can
                // skip their OWN message's TTS locally — senders were hearing their
                // message twice (their tab + the stream audio).
                sender_key: p.identityKey || undefined,
                // Unique per utterance — clients dedupe playback on this, so identical
                // TEXT from separate messages still reads every time.
                ttsKey: p.ttsKey || undefined,
                message: p.text,
                audio: result.audio,
                mimeType: result.mimeType,
                engine: result.engine,
                voiceName: result.voiceName,
                voiceId: result.voiceId,
                fallback: result.fallback || false,
                code: result.code,
                retryAt: result.retryAt,
                notice: result.notice,
                source_platform: p.sourcePlatform || undefined,
                timestamp: new Date().toISOString(),
            },
        };
    }

    /**
     * A sound clip for the channel's robot, as the room hears it: the speed is tempo (the pitch kept) and pitchShift is in
     * the room's units (100 = an octave up), both applied here with ffmpeg (tts-engine adjustAudio), since the robot
     * plays a clip as it is sent. Its text is the command ("!airhorn"), which Bot's live activity shows as a sound.
     * Never awaited by the room and never throws.
     */
    async _robotSound(owner, payload) {
        try {
            const speed = Math.max(0.25, Math.min(4, Number(payload.speed) || 1));
            const semitones = Math.max(-24, Math.min(24, (Number(payload.pitchShift) || 0) * 12 / 100));
            const made = await ttsEngine.adjustAudio({ audio: payload.audio, mimeType: payload.mimeType || 'audio/mpeg' }, { rate: speed, semitones });
            const title = String(payload.title || '').trim();
            const text = /^![\w-]{1,40}$/.test(title) ? title : `!${String(payload.soundId || 'sound').replace(/[^\w-]/g, '').slice(0, 39) || 'sound'}`;
            await ctx.effects.robotSpeech(owner, { audio: made.audio, mimeType: made.mimeType || 'audio/mpeg', message: text, username: payload.username || null });
        } catch (err) {
            console.warn('[ChannelSound] robot:', err.message);
        }
    }

    /** The queue's channel !sound performer: read the clip now, return the soundboard-audio frame. */
    async _makeChannelSoundAudio(p) {
        if (!p.file || !fs.existsSync(p.file)) throw new Error('sound file missing');
        const audio = (await fs.promises.readFile(p.file)).toString('base64');
        return {
            durationMs: audioQueue.estimatePlayMs({ audio, mimeType: p.mimeType, seconds: p.seconds, speed: p.speed }),
            frame: {
                type: 'soundboard-audio',
                username: p.username,
                title: p.title,
                audio,
                mimeType: p.mimeType || 'audio/mpeg',
                pitch: p.pitch,
                speed: p.speed,
                pitchShift: p.pitchShift,
                source: 'channel-sound',
                timestamp: new Date().toISOString(),
            },
        };
    }

    /** The queue's 101soundboards performer: the clip (cached since the request), as a soundboard-audio frame. */
    async _makeSoundboardAudio(p) {
        const result = await soundboard.getSoundboardAudio(p.soundId);
        if (!result) return null;
        return {
            durationMs: audioQueue.estimatePlayMs({ audio: result.audio, mimeType: result.mimeType, speed: p.speed }),
            frame: {
                type: 'soundboard-audio',
                username: p.username,
                audio: result.audio,
                mimeType: result.mimeType,
                soundId: result.soundId,
                title: result.title,
                sourceUrl: result.sourceUrl,
                pitch: p.pitch,
                speed: p.speed,
                pitchShift: p.pitchShift,
                timestamp: new Date().toISOString(),
            },
        };
    }

    /**
     * Give back a stream's sound-window slot (SOUNDBOARD_STREAM_MAX_PER_WINDOW) taken for a sound the audio queue then
     * refused: only in the window it was taken from (a new window has started at 0).
     */
    _returnSoundWindowSlot(slot) {
        const w = slot && this.soundboardStreamLimits.get(slot.streamId);
        if (w && w.windowStart === slot.start && w.count > 0) w.count -= 1;
    }

    /**
     * Process a chat message for 101soundboards links or !sb commands.
     * Fetches the audio, caches it, and broadcasts to stream clients.
     */
    async processSoundboard(ws, client, text, commandReply = null) {
        const refuse = (message) => {
            if (commandReply) commandReply('refused', message);
            else if (String(text || '').trim().startsWith('!sb')) this.sendTo(ws, { type: 'system', message });
        };
        let dispatched = false;
        try {
            if (!soundboard.isConfigured()) {
                refuse('Soundboard is not configured on this server.');
                return;
            }

            const streamId = client?.streamId || null;
            if (!streamId) return commandReply && refuse('Soundboard commands only work in a stream chat.');

            const chatSettings = await this._getChannelChatSettings(streamId);
            if (chatSettings.soundboard_enabled === 0) {
                refuse('This streamer has disabled 101soundboards in chat.');
                return;
            }

            const parsed = soundboard.parseSoundboardMessage(text, {
                allowPitch: chatSettings.soundboard_allow_pitch !== 0,
                allowSpeed: chatSettings.soundboard_allow_speed !== 0,
            });
            if (!parsed) return commandReply && refuse('Usage: !sb <sound-id or 101soundboards URL>.');

            const bannedIds = new Set(soundboard.normalizeBannedIds(chatSettings.soundboard_banned_ids));
            if (bannedIds.has(String(parsed.soundId))) {
                refuse('That 101soundboards sound is blocked by this streamer.');
                return;
            }

            const userKey = client.user?.id ? `user:${client.user.id}` : `anon:${client.anonId || client.ip}`;
            const rateKey = `${streamId}:${userKey}`;
            const lastUsedAt = this.soundboardRateLimits.get(rateKey) || 0;
            const now = Date.now();
            if ((now - lastUsedAt) < SOUNDBOARD_RATE_LIMIT_MS) {
                const remaining = Math.ceil((SOUNDBOARD_RATE_LIMIT_MS - (now - lastUsedAt)) / 1000);
                refuse(`Wait ${remaining}s before using another soundboard clip.`);
                return;
            }

            // Per-stream global rate limit (15 sounds/min across all users)
            const streamWindow = this.soundboardStreamLimits.get(streamId) || { count: 0, windowStart: now };
            if ((now - streamWindow.windowStart) >= SOUNDBOARD_STREAM_WINDOW_MS) {
                streamWindow.count = 0;
                streamWindow.windowStart = now;
            }
            if (streamWindow.count >= SOUNDBOARD_STREAM_MAX_PER_WINDOW) {
                refuse('Too many soundboard clips are playing in this stream right now. Try again soon.');
                return;
            }
            streamWindow.count++;
            this.soundboardStreamLimits.set(streamId, streamWindow);
            const windowSlot = { streamId, start: streamWindow.windowStart };

            const result = await soundboard.getSoundboardAudio(parsed.soundId);
            if (!result) {
                refuse('Could not load that 101soundboards clip.');
                return;
            }

            this.soundboardRateLimits.set(rateKey, now);

            const username = client.user?.display_name || client.user?.username || guestLabels.nameOf(client) || 'anon';
            const coreUsername = client.user?.username || null;
            const role = client.user ? client.user.role : 'anon';

            // Admitted first, under the queue's one pending policy (audioQueue.init above): "played <clip>" is announced
            // and stored only for a clip the queue took; a refused one is told to its requester, nothing says it played.
            // From here a lost answer may have queued it: an unchanged retry is not offered as safe.
            dispatched = true;
            const admitted = await audioQueue.enqueue({
                kind: 'soundboard',
                streamId,
                requestedBy: username,
                identityKey: guestLabels.speakerKeyOf(client),
                label: result.title,
                payload: { username, soundId: result.soundId, pitch: parsed.pitch, speed: parsed.speed, pitchShift: parsed.pitchShift },
                start: false,
            });
            if (!admitted.queued) {
                // Nothing plays: the room's sound window is not spent on it.
                this._returnSoundWindowSlot(windowSlot);
                // Nothing was announced or queued: a correlated send is refused, so the draft may be retried.
                if (commandReply) refuse(admitted.reason === 'full' ? audioQueueRefusal(admitted) : 'The soundboard clip could not be queued.');
                else if (admitted.reason === 'full') this.sendTo(ws, { type: 'system', message: audioQueueRefusal(admitted) });
                return;
            }
            try {
                const sbMsg = {
                    type: 'chat',
                    username,
                    core_username: coreUsername,
                    user_id: client.user?.id || null,
                    subject: client.user?.subject_id || null,
                    anon_id: client.anonId,
                    role,
                    stream_id: streamId,
                    // The channel's room, live and saved: a guest's label is the one its chat lines show (guest-labels.js).
                    channel_user_id: client.channelUserId || null,
                    avatar_url: client.user?.avatar_url || null,
                    profile_color: client.user?.profile_color || '#999',
                    message_type: 'soundboard',
                    message: `played ${result.title}`,
                    soundboard: {
                        soundId: result.soundId,
                        title: result.title,
                        sourceUrl: result.sourceUrl,
                        pitch: parsed.pitch,
                        speed: parsed.speed,
                        pitchShift: parsed.pitchShift,
                    },
                    timestamp: new Date().toISOString(),
                };
                // Persist so the announce survives a reload (rebuilt from metadata).
                try {
                    const saved = await db.saveChatMessage({
                        stream_id: streamId,
                        channel_user_id: client.channelUserId || null,
                        user_id: client.user?.id,
                        anon_id: client.anonId,
                        username,
                        message: sbMsg.message,
                        message_type: 'soundboard',
                        is_global: false,
                        metadata: { soundboard: sbMsg.soundboard },
                    });
                    if (saved.lastInsertRowid) sbMsg.id = Number(saved.lastInsertRowid);
                } catch { /* non-critical */ }
                if (sbMsg.id) await audioQueue.setKey(admitted.id, `m${sbMsg.id}`).catch(() => {});
                await this.broadcastToStream(streamId, sbMsg);
            } finally {
                // Its turn comes after the announcement.
                audioQueue.pump(admitted.room).catch((err) => console.warn('[AudioQueue] pump:', err.message));
            }
            if (commandReply) commandReply('performed', 'Soundboard clip queued.');
        } catch (err) {
            if (commandReply) {
                if (dispatched) commandReply('uncertain', 'The soundboard clip was not confirmed.');
                else refuse('Could not load that 101soundboards clip.');
            }
            else if (String(text || '').trim().startsWith('!sb')) {
                this.sendTo(ws, { type: 'system', message: err.message || 'Could not load that 101soundboards clip.' });
            }
            console.error('[Soundboard] Process error:', err.message);
        }
    }

    /**
     * Can this client moderate their current stream's chat?
     * Uses the permission layer: admin, global_mod, stream owner, or channel mod.
     * Streamers do NOT get mod powers in other people's chats.
     */
    async canModerate(client) {
        if (!client.user) return false;
        // Offline channel chat: the channel's latest stream stands in (see _moderationStreamFor).
        const sid = client.streamId || await this._moderationStreamFor(client);
        return !!sid && await permissions.canModerateStream(client.user, sid) || permissions.isGlobalModOrAbove(client.user);
    }

    /** @deprecated Use canModerate(client) — kept temporarily for any external callers */
    async isMod(client) {
        return await this.canModerate(client);
    }

    /** A guest in this stream's room by its anon id, or by the label it shows there today (guest-labels.js). */
    findClientByAnonId(anonId, streamId) {
        const label = guestLabels.enabled() && guestLabels.isLabel(anonId);
        for (const [, info] of this.clients) {
            if (info.user || !info.anonId || info.streamId !== streamId) continue;
            if (label ? guestLabels.nameOf(info).toUpperCase() === anonId.toUpperCase() : info.anonId === anonId) {
                return info;
            }
        }
        return null;
    }

    /**
     * Find the IP address of a connected user by user ID.
     * Returns the IP from their most recent connection, or null if not connected.
     */
    getConnectedUserIp(userId) {
        for (const [, info] of this.clients) {
            if (info.user?.id === userId) return info.ip;
        }
        return null;
    }

    /**
     * Disconnect all WebSocket clients for a given user ID or IP.
     * Used after banning to immediately kick them.
     */
    disconnectUser({ userId, ip, streamId } = {}) {
        for (const [ws, info] of this.clients) {
            const matchUser = userId && info.user?.id === userId;
            const matchIp = ip && info.ip === ip;
            const matchStream = streamId ? info.streamId === streamId : true;
            if ((matchUser || matchIp) && matchStream) {
                this.sendTo(ws, { type: 'system', message: 'You have been banned.' });
                try { ws.close(1000, 'banned'); } catch {}
            }
        }
    }

    findWsByUsername(name, streamId) {
        const nameLower = name.toLowerCase();
        for (const [ws, info] of this.clients) {
            if (info.streamId !== streamId) continue;
            const uname = info.user?.display_name || info.user?.username || guestLabels.nameOf(info);
            if (uname && uname.toLowerCase() === nameLower) return ws;
        }
        return null;
    }

    /**
     * Hand a joining socket each of its channel's element-state frames (element-states.js), one after another.
     * They go out after what the socket already has pending is written (the ping's callback), and each after the one
     * before it, so a large frame or a busy socket delays them instead of dropping them. A socket has one replay: a
     * join while one runs points it at the newest join's frames instead of starting another, so a socket never holds
     * more than one of them unwritten however often it joins. Each is read again when its turn comes: the newest
     * revision then, and nothing once it expired, Live invalidated the channel, or the socket left the channel's room.
     */
    _replayElementStates(ws, channelUserId) {
        const client = this.clients.get(ws);
        if (!client) return;
        const replay = client._elementReplay || (client._elementReplay = { running: false });
        replay.channelUserId = channelUserId;
        replay.ids = elementStates.idsFor(channelUserId, this._now());
        replay.next = 0;
        if (replay.running || !replay.ids.length) return;
        replay.running = true;
        const stop = () => { replay.running = false; };
        const step = () => {
            while (replay.next < replay.ids.length) {
                // A socket that moved to another room since its join gets none of this channel's.
                if (ws.readyState !== WebSocket.OPEN || this.clients.get(ws) !== client || client.channelUserId !== replay.channelUserId) return stop();
                const json = elementStates.frameFor(replay.channelUserId, replay.ids[replay.next++], this._now());
                if (json) { ws.send(json, (err) => (err ? stop() : step())); return; }
            }
            stop();
        };
        try { ws.ping(undefined, undefined, (err) => (err ? stop() : step())); } catch { stop(); }
    }

    sendTo(ws, data) {
        if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount <= MAX_SEND_BACKPRESSURE) {
            // A system line sent to one socket is said to that person alone (why their line did not go, a command's
            // answer): `private` tells it from the room's own announcements ("bob has been banned.", a shared paste),
            // which go out through the broadcasts without it. Global's page shows only these above the box.
            ws.send(JSON.stringify(data && data.type === 'system' && !data.id ? { ...data, private: true } : data));
        }
    }

    /**
     * sendTo() for a frame the page must not miss: a room left (archived, removed) or whether its page still counts its
     * opens (room_access counted). sendTo() drops a frame on a socket with more than MAX_SEND_BACKPRESSURE buffered; here
     * such a socket is cut instead, so the page pauses its view markers on close and, joining again, hears the room's
     * current state (refused, or counted: false). Never a silently dropped frame on a socket left open.
     */
    sendOrCut(ws, data) {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (ws.bufferedAmount <= MAX_SEND_BACKPRESSURE) { this.sendTo(ws, data); return; }
        try { ws.terminate(); } catch { /* already gone */ }
    }

    /** sendTo() for a socket Live knows only by its handle (connId) — replies to Live-run commands. */
    sendToConn(connId, data) {
        if (!connId) return false;
        for (const [ws, client] of this.clients) {
            if (client.connId === connId) { this.sendTo(ws, data); return true; }
        }
        return false;
    }

    /** Language a channel lives in ('en' when unknown). Live's i18n decides; cached in live-context. */
    async _channelLanguage(channelUserId) {
        if (!channelUserId) return 'en';
        try { return await ctx.channelLanguage(channelUserId); } catch { return 'en'; }
    }

    /** A signed-in user's Network subject (the projection's subject_id, else the ctx_users row). */
    async _subjectOfUser(user) {
        if (!user) return null;
        return user.subject_id || await db.subjectFor(user.id) || null;
    }

    /**
     * A VIP badge that was not cached when its message went out: when the lookup finds one, push
     * it to the same rooms as a 'chat_vip_badge' event (clients attach it to the message by id) and
     * keep it in the row's metadata so history shows it. Fire-and-forget; never throws.
     */
    _followVipBadge(pending, chatMsg, channelUserId, streamId) {
        Promise.resolve(pending).then(async (badge) => {
            if (!badge || !chatMsg || !chatMsg.id) return;
            const evt = { type: 'chat_vip_badge', id: chatMsg.id, vip_badge: badge, stream_id: streamId || null, channel_user_id: channelUserId || null, timestamp: new Date().toISOString() };
            await this.broadcastToChannelRoom(channelUserId, streamId, evt);
            if (streamId) await this.forwardToGlobal(streamId, evt);
            else await this.forwardToGlobalByChannel(channelUserId, evt);
            try { await db.mergeChatMessageMetadata(chatMsg.id, { vip_badge: badge }); } catch { /* */ }
        }).catch(() => { /* no badge */ });
    }

    /**
     * Translate a just-broadcast chat line and push the translation to the same rooms as a
     * 'chat_translation' event (clients attach it under the message by id). Persisted into
     * chat_messages.metadata so history shows it too. Fire-and-forget; never throws.
     */
    async _maybeTranslate(chatMsg, channelUserId, streamId) {
        if (!chatMsg || !chatMsg.message || chatMsg.message_type && chatMsg.message_type !== 'chat') return;
        // Live's i18n translates (and answers null when translation is unavailable).
        let chanUid = channelUserId || null;
        if (!chanUid && streamId) { try { chanUid = (await ctx.getStreamById(streamId))?.user_id || null; } catch { /* */ } }
        const text = String(chatMsg.message).replace(/^\s*\.\s?/, '');   // ".msg" = tts-off marker
        ctx.effects.translate(text, chanUid).then(async (tr) => {
            if (!tr || !tr.text) return;
            // Live may answer late: by then the line can be deleted, held or edited. Its translation goes out only while
            // the line still says what was translated (a failed check sends nothing).
            if (chatMsg.id && !await db.keepTranslation(chatMsg.id, chatMsg.message, tr).catch(() => false)) return;
            const evt = {
                type: 'chat_translation', id: chatMsg.id || null, from: tr.from, to: tr.to, text: tr.text,
                stream_id: streamId || null, channel_user_id: chanUid, timestamp: new Date().toISOString(),
            };
            if (!chanUid && !streamId) await this.broadcastGlobal(evt);
            else {
                await this.broadcastToChannelRoom(chanUid, streamId, evt);
                if (streamId) await this.forwardToGlobal(streamId, evt);
                else await this.forwardToGlobalByChannel(chanUid, evt);
            }
        }).catch(() => { /* best-effort */ });
    }

    /**
     * Public chat and blocks (network-blocks.js, one-way): the subjects who blocked the author of a
     * line frame (chat, /me, /tts and its audio), or null — the usual case, everyone gets it.
     * Computed once per frame object, however many rooms it goes to.
     */
    async _blockersOf(data) {
        if (!data || typeof data !== 'object' || (!LINE_FRAMES.has(data.type)
            && !data[pasteAuthor])) return null;
        if (this._blockMemo.has(data)) return this._blockMemo.get(data);
        let out = null;
        try {
            let authorId = data.user_id || data[pasteAuthor] || null;
            if (!authorId && data.type === 'tts-audio' && /^user:/.test(String(data.sender_key || ''))) {
                authorId = (await ctx.getUserByUsername(String(data.sender_key).slice(5)))?.id || null;
            }
            const subject = authorId ? await db.subjectFor(authorId) : null;
            const list = subject ? await networkBlocks.blockersOf(subject) : [];
            if (list.length) out = new Set(list);
        } catch { out = null; }
        this._blockMemo.set(data, out);
        return out;
    }

    /** Does this socket's person not get the frame (they blocked its author)? */
    async _blockedFor(client, blockers) {
        return !!(blockers && client.user && blockers.has(await this._subjectOfUser(client.user)));
    }

    /**
     * Deliver to the room a client is in: its stream room when in a stream, its channel room when
     * in an offline channel chat, else pure global chat. broadcastToStream(null) would reach every
     * client without a stream — global chat AND every other channel's offline room.
     */
    async _broadcastToRoom(client, data) {
        if (client.streamId) await this.broadcastToStream(client.streamId, data, { from: client });
        else if (client.channelUserId) await this.broadcastToChannelRoom(client.channelUserId, null, data, { from: client });
        else await this.broadcastGlobal(data, { from: client });
    }

    async broadcastToStream(streamId, data, opts = {}) {
        const held = streamId ? await this._heldInRoom(data, opts, null, streamId) : null;
        if (held) { await this._sendHeld(held, publicFrameJson(data), (client) => client.streamId === streamId); return; }
        const msg = publicFrameJson(data);
        const blockers = await this._blockersOf(data);
        for (const [ws, client] of this.clients) {
            if (client.streamId === streamId && ws.readyState === WebSocket.OPEN && ws.bufferedAmount <= MAX_SEND_BACKPRESSURE && !await this._blockedFor(client, blockers)) {
                ws.send(msg);
            }
        }
    }

    /**
     * Deliver to a streamer's whole channel room: any client in that streamer's
     * channel (`channelUserId`, stable across slots + offline) OR in the specific
     * live-session stream room (`streamId`, for backward-compat with clients that
     * joined before channel rooms existed). Deduped per connection.
     */
    async broadcastToChannelRoom(channelUserId, streamId, data, opts = {}) {
        const held = await this._heldInRoom(data, opts, channelUserId, streamId);
        if (held) { await this._sendHeld(held, publicFrameJson(data), (client) => (channelUserId && client.channelUserId === channelUserId) || (streamId && client.streamId === streamId)); return; }
        const msg = publicFrameJson(data);
        const blockers = await this._blockersOf(data);
        for (const [ws, client] of this.clients) {
            if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > MAX_SEND_BACKPRESSURE) continue;
            if (await this._blockedFor(client, blockers)) continue;
            const inChannel = channelUserId && client.channelUserId === channelUserId;
            const inStream = streamId && client.streamId === streamId;
            if (inChannel || inStream) ws.send(msg);
        }
    }

    /**
     * Forward an OFFLINE channel message to the homepage global feed, tagged with
     * the channel username (parallels forwardToGlobal but keyed by user id since
     * there's no live session id to resolve).
     */
    async forwardToGlobalByChannel(channelUserId, data, opts = {}) {
        if (!channelUserId) return;
        let username = null, shownName = null, ownerSubject = null;
        try { const u = await ctx.getUserById(channelUserId); username = u?.username; shownName = u?.display_name || null; ownerSubject = u?.subject_id || null; } catch { /* ignore */ }
        if (!username) return;
        // The chip shows the display spelling, but its link and group identity come from the channel owner.
        await this._sendGlobal(data, { ...data, channel_user_id: channelUserId, stream_channel: username, stream_channel_name: shownName || username, stream_channel_subject: ownerSubject, source_channel: username }, { ...opts, rooms: true, room: channelUserId });
    }

    /** Remember who said a held line, newest kept. */
    _rememberHeld(ids, held) {
        for (const id of ids) { this.heldLines.delete(Number(id)); this.heldLines.set(Number(id), held); }
        while (this.heldLines.size > 2000) this.heldLines.delete(this.heldLines.keys().next().value);
    }

    /**
     * Is this frame held, and whose words are they? → { why, user_id, anon_id } or null. `room`: the streamer whose room it is
     * from, none for what is said in Global itself. What no path judged on its way (a relayed line, /me, a sound's caption, a
     * translation) is judged here by its words, as the save of such a line judges it.
     */
    async _heldFrame(data, room, { held = null, from = null } = {}) {
        if (held) return held;
        if (!data || typeof data !== 'object' || data.type === 'delete-messages' || data.type === 'tts-audio') return null;   // read aloud: judged before it was queued (synthesizeAndBroadcastTTS)
        const known = this.heldLines.get(Number(data.id) || 0);
        if (known) return known;
        const words = [data.message && typeof data.message === 'object' ? data.message.message : data.message, data.text, data.caption].filter((x) => typeof x === 'string').join(' \n ');
        const type = data.message_type || (data.type === 'system' ? 'system' : 'chat');
        if (!words || (type === 'system' ? !(from || data.user_id || data.anon_id) : !heldLines.WRITTEN.has(type))) return null;   // nothing said, or the room's own words
        const user_id = data.user_id || (from && from.user && from.user.id) || null;
        const why = await heldLines.whyHeld(room, { message: words, username: data.username, display_name: data.display_name }, user_id ? await ctx.getUserById(user_id).catch(() => null) : null);
        if (!why) return null;
        const out = { why, user_id, anon_id: user_id ? null : data.anon_id || (from && !from.user && from.anonId) || null };
        if (data.id) this._rememberHeld([data.id], out);
        return out;
    }

    /** The same question for a streamer's room, and with `room`, the streamer whose moderators see it. */
    async _heldInRoom(data, opts, channelUserId, streamId) {
        const room = channelUserId || (await ctx.getStreamById(streamId).catch(() => null))?.user_id || null;
        const out = await this._heldFrame(data, room, opts);
        return out && { ...out, room };
    }
    /**
     * A held frame to the sockets of a room: as it is to its writer, marked to its streamer and their channel's moderators, to
     * nobody else. What nobody may say is marked to nobody.
     */
    async _sendHeld(held, msg, inRoom) {
        const frame = JSON.parse(msg), red = JSON.stringify({ ...frame, held: { why: held.why } });
        const never = heldLines.never({ ...frame, message: frame.message && typeof frame.message === 'object' ? frame.message.message : frame.message });
        for (const [ws, client] of this.clients) {
            if (!inRoom(client) || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > MAX_SEND_BACKPRESSURE) continue;
            const to = await this._heldToInRoom(client, held, { never });
            if (to) ws.send(to === 'admin' ? red : msg);
        }
    }
    async _heldToInRoom(client, held, { never = false } = {}) {
        const to = this._heldTo(client, held, true);
        if (to !== 'writer' && !never && client.user && await heldLines.moderates(client.user, held.room)) return 'admin';
        return to;
    }

    /**
     * What a held line is to this socket: 'admin' (with its reason), 'writer' (as it is), or nothing. An admin has a line in
     * red only when it was said in Global itself: a line of a streamer's room (`held.room`) is its streamer's to decide.
     */
    _heldTo(client, held, inRoom = !!held.room) {
        if (client.user && !inRoom && (permissions.isAdmin(client.user) || permissions.isOwner(client.user))) return 'admin';
        if (client.user) return Number(client.user.id) === Number(held.user_id) ? 'writer' : null;
        return held.anon_id && !held.user_id && client.anonId === held.anon_id ? 'writer' : null;
    }

    /**
     * Every frame of the global room goes out here. Only PURE global clients (no stream AND no channel): a channel or
     * stream viewer gets the global feed through their separate global socket, and would see it twice on both.
     * `rooms`: also to a socket in one of Chat's rooms, as the mirror always did.
     */
    async _sendGlobal(data, frame, opts = {}) {
        const found = await this._heldFrame(data, opts.room || null, opts);
        const held = found && { ...found, room: found.room || opts.room || null };
        if (frame.reply_to?.ref) {
            const [quoted] = await require('./reply-ref').hydrateRows([{ reply_to: frame.reply_to }], { global: true });
            frame = { ...frame, reply_to: quoted.reply_to };
        }
        if (frame.message?.reply_to?.ref) {
            const [quoted] = await require('./reply-ref').hydrateRows([{ reply_to: frame.message.reply_to }], { global: true });
            frame = { ...frame, message: { ...frame.message, reply_to: quoted.reply_to } };
        }
        const msg = publicFrameJson(frame);
        const red = held ? JSON.stringify({ ...JSON.parse(msg), held: { why: held.why } }) : null;
        const blockers = await this._blockersOf(data);
        for (const [ws, client] of this.clients) {
            if (client.streamId || client.channelUserId || (client.roomId && !opts.rooms)) continue;
            if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > MAX_SEND_BACKPRESSURE || await this._blockedFor(client, blockers)) continue;
            const to = held ? this._heldTo(client, held) : 'everybody';
            if (to) ws.send(to === 'admin' ? red : msg);
        }
    }

    /**
     * Lines that were shown and are held from now on: gone for everybody, red for who moderates, as they were for their
     * writer. In the global room and in `room` ({ channelUserId, streamId }), where they were said.
     */
    async takeOff(ids, held, room = null) {
        this._rememberHeld(ids, held);
        require('./history-store').invalidate();
        const gone = JSON.stringify({ type: 'delete-messages', ids }), red = JSON.stringify({ type: 'chat_held', ids, why: held.why });
        for (const [ws, client] of this.clients) {
            const global = !client.streamId && !client.channelUserId;
            const inRoom = !!room && ((room.channelUserId && client.channelUserId === room.channelUserId) || (room.streamId && client.streamId === room.streamId));
            if ((!global && !inRoom) || ws.readyState !== WebSocket.OPEN) continue;
            const to = global ? this._heldTo(client, { ...held, room: (room && room.channelUserId) || held.room || null }) : await this._heldToInRoom(client, { ...held, room: room.channelUserId });
            if (to !== 'writer') ws.send(to === 'admin' ? red : gone);
        }
    }

    /**
     * A held line was let through (held-lines.js release): everybody who did not have it gets it now, who has it in red loses
     * the red.
     */
    async showHeldLine(row) {
        const id = Number(row.id), held = { user_id: row.user_id || null, anon_id: row.user_id ? null : row.anon_id || null, room: row.channel_user_id || null };
        this.heldLines.delete(id);
        const msg = publicFrameJson({ ...row, type: 'chat', held: undefined, source_stream_id: row.stream_id || null, source_channel: row.stream_channel || null });
        const plain = JSON.stringify({ type: 'chat_held', ids: [id], why: null });
        const blockers = await this._blockersOf(row);
        for (const [ws, client] of this.clients) {
            const global = !client.streamId && !client.channelUserId;
            const inRoom = !!held.room && (client.channelUserId === held.room || (row.stream_id && client.streamId === row.stream_id));
            if (ws.readyState !== WebSocket.OPEN || !(global || inRoom) || await this._blockedFor(client, blockers)) continue;
            const to = global ? this._heldTo(client, held) : await this._heldToInRoom(client, held);
            if (to !== 'writer') ws.send(to === 'admin' ? plain : msg);
        }
    }

    /**
     * A line somebody let through is read aloud then, once, as it would have been when it was said: in its writer's voice, in
     * the room's queue. Where the channel is live now (it may have a new stream number by then), else in the offline room while
     * its owner is there, as any line; not when it was said more than an hour ago. `row`: the stored line.
     */
    async speakShownLine(row) {
        const id = Number(row.id), kept = this.heldSpeech.get(id);
        this.heldSpeech.delete(id);
        if (!row.channel_user_id || !(Date.now() - Date.parse(row.timestamp) < 3_600_000)) return;
        if (!kept && !['chat', 'tts'].includes(row.message_type || 'chat')) return;
        const live = await require('./channel-history').channelStream(row.channel_user_id).catch(() => null);
        const streamId = live ? Number(live.id) : null;
        if (!streamId && !this._channelOwnerInRoom(row.channel_user_id)) return;
        let say = kept;
        if (!say) {
            // Said before this process started: put together again from the row. A guest's room name is not in it, so a guest is read by name.
            const user = row.user_id ? await ctx.getUserById(row.user_id).catch(() => null) : null;
            let voiceFX = null;
            try { if (user) voiceFX = cosmetics.getCosmeticProfile(user.id)?.voiceFX || null; } catch { /* read in the voice picked for the name */ }
            say = { username: row.username, text: row.message, voiceFX, sourcePlatform: row.source_platform || null, personUserId: user ? user.id : null, overrideKey: null,
                identityKey: user ? `user:${user.username}` : row.source_platform ? `${row.source_platform}:${row.username}` : null };
        }
        return await this.synthesizeAndBroadcastTTS(streamId, say.username, say.text, say.voiceFX, say.sourcePlatform, say.identityKey, streamId ? null : row.channel_user_id,
            `m${id}`, say.personUserId, say.overrideKey, { shown: true });
    }

    async broadcastGlobal(data, opts = {}) {
        await this._sendGlobal(data, data, opts);
    }

    /** How many of an inbox's people follow it live right now (server/inbox/notify.js tells the others' devices). */
    inboxWatchers(inboxId) {
        let n = 0;
        for (const [ws, client] of this.clients) if (client.inboxAgent === inboxId && ws.readyState === WebSocket.OPEN) n++;
        return n;
    }

    /**
     * Someone the inbox's owner removed stops following it at once: each of their sockets watching it stops getting its
     * frames and is told so. Returns how many sockets stopped.
     */
    inboxMemberRemoved(inboxId, userId) {
        let n = 0;
        for (const [ws, client] of this.clients) {
            if (client.inboxAgent !== inboxId || !client.user || Number(client.user.id) !== Number(userId)) continue;
            client.inboxAgent = null;
            n++;
            if (ws.readyState === WebSocket.OPEN) this.sendTo(ws, { type: 'inbox_error', inbox: inboxId, code: 'inbox.removed', message: 'You were removed from this inbox' });
        }
        return n;
    }

    /** A support inbox's frame: to the visitor following that conversation and to the inbox's people following it. */
    broadcastInbox(inboxId, conversationId, data) {
        const msg = JSON.stringify(data);
        for (const [ws, client] of this.clients) {
            if (!((conversationId && client.inboxConv === conversationId) || client.inboxAgent === inboxId)) continue;
            if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount <= MAX_SEND_BACKPRESSURE) ws.send(msg);
        }
    }

    /**
     * A feed's event, as viewers see it: to everyone following the feed's card, and to the Live channel slot it is on
     * while that slot is live, as Live's `vibe-coding` frame (the widget in Live's channel chat reads those).
     */
    async deliverFeed(feed, event) {
        const msg = JSON.stringify({ type: 'feed_event', feed: feed.id, event });
        for (const [ws, client] of this.clients) {
            if (client.feedId === feed.id && ws.readyState === WebSocket.OPEN && ws.bufferedAmount <= MAX_SEND_BACKPRESSURE) ws.send(msg);
        }
        if (!feed.managed_stream_id) return;
        const live = await ctx.liveStreamForSlot(feed.managed_stream_id).catch(() => null);
        if (live) await this.broadcastToStream(Number(live.id), { type: 'vibe-coding', managed_stream_id: feed.managed_stream_id, slot_slug: live.slug || null, delay_ms: 0, event });
    }

    /** Everyone following a chat room (server/rooms/) on this server. */
    broadcastToRoom(roomId, data) {
        // Once a room is told a message is deleted it is never shown that message again. The posts that broadcast
        // their message after it is stored (socket, HTTP, the form, slash commands, recovery) read it before the
        // deletion and send it after, which put the deleted words back on every open page.
        const id = data && Number(data.type === 'room_message_deleted' ? data.id : data.type === 'room_message' && data.message ? data.message.id : 0);
        if (id > 0) {
            const key = `${Number(roomId)}:${id}`;
            if (data.type === 'room_message' && this._roomDeleted.has(key)) return;
            if (data.type === 'room_message_deleted') {
                this._roomDeleted.add(key);
                if (this._roomDeleted.size > 5000) this._roomDeleted.delete(this._roomDeleted.values().next().value);
            }
        }
        const msg = JSON.stringify(data);
        for (const [ws, client] of this.clients) {
            if (client.roomId === roomId && ws.readyState === WebSocket.OPEN && ws.bufferedAmount <= MAX_SEND_BACKPRESSURE) ws.send(msg);
        }
    }

    /** A socket's room, re-read so a vanished room or a changed slug is not trusted from the client. */
    async _joinedRoom(client) {
        if (!client.roomId || !client.roomSlug) return null;
        const room = await require('../rooms/rooms').bySlug(client.roomSlug);
        return room && Number(room.id) === Number(client.roomId) ? room : null;
    }

    /** True for a party room its host has ended: its remote and its clock stay where they stopped (12-08 recheck). */
    async _partyEnded(roomId) {
        return !!(await this._partyEndedAt(roomId));
    }

    /** When a party room was ended, as an ISO time; null for a live party or any other room. */
    async _partyEndedAt(roomId) {
        const row = await db.get('SELECT ended_at FROM room_parties WHERE room_id = ?', [roomId]);
        return row && row.ended_at ? new Date(row.ended_at).toISOString() : null;
    }

    /** The signed-in subjects in a room now: the control lease's watchers, read from the sockets, not stored. */
    roomWatchers(roomId) {
        const subjects = new Set();
        for (const [, client] of this.clients) {
            if (client.roomId === roomId && client.user && typeof client.user.subject_id === 'string' && client.user.subject_id) subjects.add(client.user.subject_id);
        }
        return [...subjects].sort();
    }

    /** Per-socket token bucket for the room clock, clock pings and remote messages. */
    _testTrack(promise) {
        if (process.env.NODE_ENV !== 'test') return promise;
        this._testActive += 1;
        return Promise.resolve(promise).catch(() => {}).finally(() => {
            this._testActive -= 1;
            if (this._testActive === 0 && this._testWaiters.length) {
                const waiters = this._testWaiters;
                this._testWaiters = [];
                for (const resolve of waiters) resolve();
            }
        });
    }

    _testWaitIdle() {
        if (process.env.NODE_ENV !== 'test' || this._testActive === 0) return Promise.resolve();
        return new Promise((resolve) => this._testWaiters.push(resolve));
    }

    _withinRate(client, key, max, windowMs, now) {
        if (now === undefined) now = this._now();
        if (!client._rateBuckets) client._rateBuckets = new Map();
        const bucket = client._rateBuckets.get(key);
        if (!bucket || now - bucket.start >= windowMs) {
            client._rateBuckets.set(key, { start: now, count: 1 });
            return true;
        }
        bucket.count++;
        return bucket.count <= max;
    }

    /** The room's current lease state, with current presence, to everyone following it. */
    async _broadcastLease(room) {
        try {
            const state = await controlLease.state(room, this.roomWatchers(room.id));
            this.broadcastToRoom(room.id, { type: 'lease', room: room.slug, state });
        } catch (err) {
            console.warn('[Lease] state:', err && err.message);
        }
    }

    /** A member joined: their socket gets the current clock, the room gets the current lease with them in it. */
    async sendRoomState(room, ws) {
        try {
            const state = await syncClock.get(room);
            if (state) this.sendTo(ws, { type: 'sync', room: room.slug, state });
        } catch (err) {
            console.warn('[Sync] state:', err && err.message);
        }
        // A party room's music is the room's too: the joiner starts at the room's own second, not at zero.
        try {
            if (room.kind === 'party') {
                const state = await require('../rooms/party-music').stateForRoom(room);
                if (state !== undefined) this.sendTo(ws, { type: 'music', room: room.slug, state });
            }
        } catch (err) {
            console.warn('[Music] state:', err && err.message);
        }
        await this._broadcastLease(room);
    }

    /** Presence changed (a join, a leave, a removal): refresh the watchers and release a holder who left. */
    async _afterPresence(roomId, roomSlug = null) {
        let room = roomSlug ? { id: roomId, slug: roomSlug } : null;
        if (!room) {
            const row = await db.get('SELECT id, slug FROM rooms WHERE id = ?', [roomId]);
            if (!row) return;
            room = row;
        }
        const watchers = this.roomWatchers(room.id);
        try { await controlLease.reconcile(room, watchers); } catch (err) { console.warn('[Lease] presence:', err && err.message); return; }
        await this._broadcastLease(room);
    }

    /**
     * A room's roles or visibility changed: every socket following it learns what it may do now
     * (`room_access`), and one that may no longer read it leaves (`room_left`). → sockets told
     */
    async refreshRoomAccess(room) {
        const rooms = require('../rooms/rooms');
        let n = 0;
        // counted: whether the room's page still reports its opens to Media. A member who keeps reading a room or a
        // server just made private keeps their role, so nothing else on the page changes; the page stops its view
        // markers on counted: false (public/web/chat.js) and sends no further open time for the room or the server.
        const counted = room ? await rooms.viewsCounted(room) : false;
        for (const [ws, client] of this.clients) {
            if (!room || client.roomId !== room.id) continue;
            const a = await rooms.access(room, client.user || null);
            n++;
            if (!a.read) { client.roomId = null; client.roomSlug = null; this.sendOrCut(ws, { type: 'room_left', reason: 'removed' }); continue; }
            this.sendOrCut(ws, { type: 'room_access', room: room.slug, kind: a.kind, role: a.role, can: { post: a.post, moderate: a.moderate, manage: a.manage, join: a.join, talk: a.talk }, counted });
        }
        await this._afterPresence(room.id, room.slug);
        return n;
    }

    /**
     * A room was archived (a server's channel deleted, or the whole server): nobody reads it any more, so every socket
     * following it leaves (`room_left`, reason `deleted`). The later visibility refreshes skip archived rooms
     * (server-routes applyServerChange), so this is the only word an open tab gets: its page, and a forum page's own
     * room socket, stop their view markers on it (public/web/chat.js). → sockets told
     */
    closeRoom(roomId, reason = 'deleted') {
        let n = 0;
        for (const [ws, client] of this.clients) {
            if (client.roomId == null || Number(client.roomId) !== Number(roomId)) continue;
            client.roomId = null; client.roomSlug = null; n++;
            this.sendOrCut(ws, { type: 'room_left', reason });
        }
        if (n) this._afterPresence(roomId).catch(() => {});
        return n;
    }

    /** A person may no longer read a room (blocked, removed from a private room, left): stop their feed. */
    removeFromRoom(roomId, userId) {
        let n = 0;
        for (const [ws, client] of this.clients) {
            if (client.roomId === roomId && client.user && client.user.id === userId) {
                client.roomId = null; client.roomSlug = null; n++;
                this.sendOrCut(ws, { type: 'room_left', reason: 'removed' });
            }
        }
        if (n) this._afterPresence(roomId).catch(() => {});
        return n;
    }

    /**
     * Notify everyone watching any of a channel owner's live streams that the
     * channel's emotes/sounds changed, so their chat pickers refresh live
     * (no page reload). No-op when the owner has no live streams / viewers.
     */
    async broadcastToOwnerStreams(ownerUserId, data) {
        try {
            const streams = await ctx.getLiveStreamsByUserId(ownerUserId) || [];
            if (!streams.length) return;
            const ids = new Set(streams.map(s => String(s.id)));
            const msg = publicFrameJson(data);
            for (const [ws, client] of this.clients) {
                if (ids.has(String(client.streamId)) && ws.readyState === WebSocket.OPEN && ws.bufferedAmount <= MAX_SEND_BACKPRESSURE) {
                    ws.send(msg);
                }
            }
        } catch { /* ignore */ }
    }

    /**
     * Forward a stream message to all global-connected clients
     * so the global chat feed shows activity from every stream.
     */
    async forwardToGlobal(streamId, data, opts = {}) {
        // An unlisted stream's lines, and what follows them (a translation, a badge, a sound), stay in its own room: only
        // someone with its link knows of it (Live #1884, "no line in chat or global chat"; history-store leaves them out
        // of Global's reads). A read that fails sends nothing. A delete always goes out: a page may hold the line from
        // before its slot was made unlisted.
        if (!data || data.type !== 'delete-messages') {
            let listed = false;
            try { listed = await ctx.isStreamListed(streamId); } catch (err) { console.warn(`[Chat] global forward of stream ${streamId}: ${err.message}`); }
            if (!listed) return;
        }
        // Look up stream owner username + slot title/slug (cached per stream)
        if (!this._streamNameCache) this._streamNameCache = new Map();
        let info = this._streamNameCache.get(streamId);
        if (!info || typeof info !== 'object') {
            try {
                const stream = await ctx.getStreamById(streamId);
                info = {
                    username: stream?.username || `stream-${streamId}`,
                    displayName: stream?.display_name || null,
                    ownerId: stream?.user_id || null,
                    ownerSubject: stream?.channel_owner_subject || null,
                    title: stream?.managed_stream_title || stream?.title || null,
                    slug: stream?.managed_stream_slug || null,
                    managedId: stream?.managed_stream_id || null,
                };
                this._streamNameCache.set(streamId, info);
                // Auto-expire cache after 5 min
                setTimeout(() => this._streamNameCache.delete(streamId), 300000);
            } catch {
                info = { username: `stream-${streamId}`, title: null, slug: null, managedId: null };
            }
        }
        await this._sendGlobal(data, {
            ...data,
            stream_channel: info.username,
            stream_channel_name: info.displayName || info.username,
            stream_channel_subject: info.ownerSubject || null,
            channel_user_id: info.ownerId || data.channel_user_id || null,
            source_channel: info.username,
            source_stream_id: streamId,
            source_stream_title: info.title,
            source_slug: info.slug,
            source_managed_id: info.managedId,
            source_is_live: 1, // this path only fires for a live send
        }, { ...opts, rooms: true, room: info.ownerId || data.channel_user_id || null });
    }

    /**
     * Deliver a stream message to viewers of the SAME streamer's OTHER live slots
     * ("Show All Chats Under This Streamer"). Tagged with source-slot info so the
     * client can show a stream-title badge + let viewers hop between slots. Only
     * fires when the streamer has 2+ live slots.
     */
    async forwardToStreamerRooms(streamId, data) {
        try {
            const stream = await ctx.getStreamById(streamId);
            if (!stream || !stream.user_id) return;
            const siblings = await ctx.getLiveStreamsByUserId(stream.user_id) || [];
            if (siblings.length < 2) return;
            if (await this._heldInRoom(data, {}, stream.user_id, streamId)) return;   // held in the room: its other slots get nothing
            const siblingIds = new Set(siblings.map(s => s.id));
            const payload = publicFrameJson({
                ...data,
                cross_stream: true,
                source_stream_id: streamId,
                source_stream_title: stream.managed_stream_title || stream.title || null,
                source_slug: stream.managed_stream_slug || null,
                source_managed_id: stream.managed_stream_id || null,
                source_channel: stream.username || null,
                source_is_live: 1,
            });
            const blockers = await this._blockersOf(data);
            for (const [ws, client] of this.clients) {
                if (client.streamId && client.streamId !== streamId && siblingIds.has(client.streamId)
                    && ws.readyState === WebSocket.OPEN && ws.bufferedAmount <= MAX_SEND_BACKPRESSURE && !await this._blockedFor(client, blockers)) {
                    ws.send(payload);
                }
            }
        } catch { /* non-critical */ }
    }

    async _broadcastDeletedMessages(streamId, ids) {
        if (!Array.isArray(ids) || ids.length === 0) return;
        // The first-paint memo keys on the newest id, which a deletion does not change (12-13): drop it, or a deleted
        // line stays in the history a new reader gets.
        require('./history-store').invalidate();
        const payload = { type: 'delete-messages', ids };
        if (streamId) {
            // The stream's room, the rest of its channel room (other slots, the offline room, a
            // channel popout) and the global feed: everywhere the lines were shown.
            let ownerId = null;
            try { ownerId = (await ctx.getStreamById(streamId))?.user_id || null; } catch { ownerId = null; }
            await this.broadcastToChannelRoom(ownerId, streamId, payload);
            await this.forwardToGlobal(streamId, payload);
            return;
        }
        await this.broadcastAll(payload);
    }

    async _sweepExpiredChatMessages() {
        try {
            const expired = await db.deleteExpiredChatMessages(500);
            if (!expired.length) return;
            const byScope = new Map();
            for (const row of expired) {
                const key = row.stream_id ? `stream:${row.stream_id}` : 'global';
                if (!byScope.has(key)) byScope.set(key, []);
                byScope.get(key).push(row.id);
            }
            for (const [key, ids] of byScope.entries()) {
                const streamId = key === 'global' ? null : parseInt(key.split(':')[1], 10);
                await this._broadcastDeletedMessages(streamId, ids);
            }
        } catch (err) {
            console.warn('[Chat] Failed to sweep expired auto-delete messages:', err.message);
        }
    }

    broadcastUserCount(streamId) {
        const count = this.getStreamViewerCount(streamId);
        const data = JSON.stringify({ type: 'user-count', count, stream_id: streamId });
        for (const [ws, client] of this.clients) {
            if (client.streamId === streamId && ws.readyState === WebSocket.OPEN) {
                ws.send(data);
            }
        }
        // Live persists it (streams.viewer_count) so /api/streams returns real counts
        if (streamId) {
            try { ctx.effects.viewerCount(streamId, count); } catch {}
        }
    }

    /**
     * Record viewer snapshots for all active streams.
     * Called every 60 seconds by the snapshot interval timer.
     */
    async _recordViewerSnapshots() {
        // Collect unique active stream IDs
        const streamIds = new Set();
        for (const [, client] of this.clients) {
            if (client.streamId) streamIds.add(client.streamId);
        }
        for (const streamId of streamIds) {
            try {
                const count = this.getStreamViewerCount(streamId);
                const chatActivity = await db.getRecentChatActivity(streamId, 5);
                ctx.effects.viewerSnapshot(streamId, count, chatActivity);
            } catch (err) {
                // Non-critical — don't crash the chat server over analytics
            }
        }
    }

    /**
     * Push the current users list to all clients in a stream/global.
     * Throttled to avoid flooding on rapid join/leave bursts.
     */
    broadcastUsersList(streamId) {
        const key = `users-${streamId ?? 'global'}`;
        if (this._usersListTimers?.has(key)) return; // already scheduled
        if (!this._usersListTimers) this._usersListTimers = new Map();
        this._usersListTimers.set(key, setTimeout(async () => {
            this._usersListTimers.delete(key);
            // A list waits on Network while the next one may already be built: each build of this stream's list
            // takes a number, and one that finishes after a newer build has gone out is dropped, so a slow read
            // never puts back someone who has left.
            if (!this._usersListFences) this._usersListFences = new Map();
            let fence = this._usersListFences.get(key);
            if (!fence) this._usersListFences.set(key, fence = { started: 0, published: 0, open: 0 });
            const gen = ++fence.started;
            fence.open += 1;
            try {
                // The members are gathered once; presence is per viewer (the Network decides what this person may
                // see), read for every signed-in viewer at once and shared by that viewer's tabs.
                const viewerOf = (client) => (client.user && client.user.subject_id) || null;
                const viewers = new Set();
                for (const [ws, client] of this.clients) {
                    if (client.streamId === streamId && ws.readyState === WebSocket.OPEN) viewers.add(viewerOf(client));
                }
                if (!viewers.size) return;
                const members = await this._userListMembers(streamId);
                const byViewer = new Map(await Promise.all([...viewers].map(async (v) => [v, await this._userListFor(members, v)])));
                if (gen < fence.published) return;
                fence.published = gen;
                // Sent to whoever is still here as the same person: a socket that left, moved or changed account
                // meanwhile gets no list built for someone else.
                for (const [ws, client] of this.clients) {
                    if (client.streamId !== streamId || ws.readyState !== WebSocket.OPEN) continue;
                    const users = byViewer.get(viewerOf(client));
                    if (!users) continue;
                    try { ws.send(JSON.stringify({ type: 'users-list', users })); } catch {}
                }
            } finally {
                fence.open -= 1;
                if (!fence.open && this._usersListFences.get(key) === fence) this._usersListFences.delete(key);
            }
        }, 500));
    }

    /**
     * Count unique IPs watching a stream (not raw connections).
     * Multiple tabs from the same IP count as one viewer.
     */
    getStreamViewerCount(streamId) {
        const ips = new Set();
        for (const [, client] of this.clients) {
            if (client.streamId === streamId && client.ip) {
                ips.add(client.ip);
            }
        }
        return ips.size;
    }

    getTotalConnections() {
        return this.clients.size;
    }

    /**
     * Send a DM payload to all WebSocket connections belonging to a given user ID.
     * Used by the DM REST API for real-time delivery.
     */
    async sendDm(userId, data) {
        const convId = data?.conversation_id;
        if (convId && !await dm.isParticipant(convId, userId)) {
            if (DEBUG_DM_DELIVERY) {
                console.warn(`[DM] blocked delivery to user ${userId} for conversation ${convId} (not a participant)`, data.type, data);
            }
            return;
        }
        // A reader who hides what messages say (server/chat/dm-cover.js) gets who and when, never the words: an edit or
        // a link preview is not sent to them at all, a new message comes without its text, files or replies.
        if (convId && ['dm', 'dm_edited', 'dm_embeds'].includes(data.type) && await require('./dm-cover').coveredFor(userId, convId)) {
            if (data.type !== 'dm') return;
            const m = data.message || {};
            data = { ...data, covered: true, message: { id: m.id, conversation_id: m.conversation_id, sender_id: m.sender_id, username: m.username, display_name: m.display_name, avatar_url: m.avatar_url, created_at: m.created_at, message: null, covered: true } };
        }
        const payload = JSON.stringify(data);
        for (const [ws, client] of this.clients) {
            if (client.user?.id === userId && ws.readyState === WebSocket.OPEN) {
                if (DEBUG_DM_DELIVERY) {
                    console.debug(`[DM] delivering ${data.type} conversation ${convId} to ws user ${client.user.id} (${client.user.username})`);
                }
                try {
                    if (ws.bufferedAmount < MAX_SEND_BACKPRESSURE) {
                        ws.send(payload);
                    }
                } catch { /* non-critical */ }
            }
        }
    }

    /**
     * Network moved this person's token cutoff (network.user.token_valid_after: signed out everywhere,
     * password changed, banned…). Close every socket they opened with an older Network token; the
     * browser reconnects and, holding no valid token, carries on as a guest. Bot sockets (hbt_ API
     * tokens) are not Network sessions and stay. Returns how many closed.
     */
    revokeSubject(subjectId, validAfterMs) {
        let closed = 0;
        for (const [ws, client] of this.clients) {
            const u = client.user;
            if (!u || !subjectId || u.subject_id !== subjectId || u.auth_source === 'api_token' || u._authSource === 'api_token') continue;
            if (client.tokenIat != null && client.tokenIat * 1000 >= validAfterMs) continue;
            try { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'auth_revoked', reason: 'signed_out' })); } catch { /* closing anyway */ }
            try { ws.close(4001, 'Signed out'); } catch { /* already gone */ }
            closed++;
        }
        return closed;
    }

    /** An ID-only Live change hint must refresh the projection and any already authenticated sockets. */
    async refreshUserNames(userId) {
        ctx.invalidateUser(userId);
        const fresh = await ctx.refreshUser(userId);
        if (!fresh) return;
        // An authentication fallback may have filled its cache while the refresh was in flight.
        ctx.invalidateUser(userId);
        for (const [ws, client] of this.clients) {
            const current = client.user;
            if (!current || Number(current.id) !== Number(userId) || ws.readyState !== WebSocket.OPEN
                || (current.subject_id || null) !== (fresh.subject_id || null)) continue;
            if (current.identity_revision != null && (fresh.identity_revision == null
                || fresh.identity_revision < current.identity_revision)) continue;
            const sameNames = current.username === fresh.username && current.display_name === fresh.display_name;
            // Refresh only the names: keep the token's scopes and verified authority on this socket.
            client.user = {
                ...current, username: fresh.username, display_name: fresh.display_name, identity_revision: fresh.identity_revision,
            };
            if (sameNames) continue;
            this.sendTo(ws, { type: 'user-updated', user: {
                id: current.id, username: fresh.username, display_name: fresh.display_name,
                role: current.role, avatar_url: current.avatar_url, profile_color: current.profile_color,
            } });
        }
    }

    /**
     * Push a profile/identity update to all chat connections belonging to a user.
     * Refreshes cached client.user so subsequent messages use the new info.
     */
    async sendUserUpdate(userId, userData) {
        // Live changed the account (admin edit): refresh the projection first. A new name is
        // also rewritten into this user's stored chat lines, as Live did with its own rows.
        const before = await ctx.getUserById(userId);
        if (userData && userData.id != null) {
            // This legacy payload has no source revision. Once a subject has a
            // versioned name, only the signed lookup can update that name pair.
            await ctx.upsertUser({ ...(before || {}), ...userData, identity_revision: null });
        }
        ctx.invalidateUser(userId);
        const freshUser = await ctx.getUserById(userId);
        if (!freshUser) return;
        const newChatName = freshUser.display_name || freshUser.username;
        if (before?.identity_revision == null && freshUser.identity_revision == null
            && before && newChatName && newChatName !== (before.display_name || before.username)) {
            try { await db.renameUserChatMessages(userId, newChatName); } catch { /* non-critical */ }
        }
        const payload = JSON.stringify({
            type: 'user-updated',
            user: {
                id: freshUser.id,
                username: freshUser.username,
                display_name: freshUser.display_name,
                role: freshUser.role,
                avatar_url: freshUser.avatar_url,
                profile_color: freshUser.profile_color,
            },
        });
        for (const [ws, client] of this.clients) {
            const current = client.user;
            if (current?.id === userId && (current.subject_id || null) === (freshUser.subject_id || null)
                && ws.readyState === WebSocket.OPEN && (current.identity_revision == null
                    || (freshUser.identity_revision != null && freshUser.identity_revision >= current.identity_revision))) {
                // Keep the connection's authentication status/scopes and use the accepted projection.
                client.user = { ...current, ...freshUser };
                try {
                    if (ws.bufferedAmount < MAX_SEND_BACKPRESSURE) ws.send(payload);
                } catch { /* non-critical */ }
            }
        }
    }

    /** The chat rooms where this person has visible chat (public channel/stream lines and chat rooms). */
    async _decorTargets(userId) {
        const out = { chat: false, streams: new Set(), channels: new Set(), rooms: new Set() };
        const [chats, rooms] = await Promise.all([
            db.all(`SELECT DISTINCT stream_id, channel_user_id FROM chat_messages
                    WHERE user_id = ? AND is_deleted = 0 AND COALESCE(is_filtered, 0) = 0`, [userId]),
            db.all('SELECT DISTINCT room_id FROM room_messages WHERE user_id = ? AND is_deleted = 0', [userId]),
        ]);
        for (const row of chats) {
            out.chat = true;
            if (row.stream_id != null) out.streams.add(Number(row.stream_id));
            if (row.channel_user_id != null) out.channels.add(Number(row.channel_user_id));
        }
        for (const row of rooms) if (row.room_id != null) out.rooms.add(Number(row.room_id));
        return out;
    }

    /** A socket viewing visible chat where this person's lines appear; never inbox/feed, unrelated rooms. */
    _viewerOfDecor(client, targets) {
        if (!client || client.inboxAgent || client.inboxConv || client.feedId) return false;
        if (client.roomId != null) return targets.rooms.has(Number(client.roomId));
        if (client.streamId != null || client.channelUserId != null) {
            return (client.streamId != null && targets.streams.has(Number(client.streamId)))
                || (client.channelUserId != null && targets.channels.has(Number(client.channelUserId)));
        }
        return targets.chat;
    }

    /**
     * Tell eligible open chats that a person's decor changed, so messages already on screen redraw
     * their hat, name effect and badges in place. Only display fields are sent; never voice settings
     * or inventory item ids, and never to unrelated rooms, unrelated channels or people who blocked them.
     */
    async broadcastDecorUpdate(userId, decor) {
        const id = Number(userId);
        if (!Number.isSafeInteger(id) || id <= 0) return;
        const data = { type: 'decor-updated', user_id: id, decor: displayDecor(decor) };
        const [blockers, targets] = await Promise.all([this._blockersOf(data), this._decorTargets(id)]);
        const msg = publicFrameJson(data);
        for (const [ws, client] of this.clients) {
            if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > MAX_SEND_BACKPRESSURE) continue;
            if (!this._viewerOfDecor(client, targets)) continue;
            if (await this._blockedFor(client, blockers)) continue;
            ws.send(msg);
        }
    }

    /**
     * Broadcast a message to ALL connected chat clients (every stream + global).
     * Used for server-wide announcements (restarts, updates).
     */
    async broadcastAll(data) {
        const msg = publicFrameJson(data);
        const blockers = await this._blockersOf(data);
        for (const [ws, client] of this.clients) {
            if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount <= MAX_SEND_BACKPRESSURE && !await this._blockedFor(client, blockers)) {
                ws.send(msg);
            }
        }
    }

    async close() {
        if (this.wss) {
            if (this.heartbeatInterval) {
                clearInterval(this.heartbeatInterval);
                this.heartbeatInterval = null;
            }
            if (this._snapshotInterval) {
                clearInterval(this._snapshotInterval);
                this._snapshotInterval = null;
            }
            if (this._autoDeleteSweepInterval) {
                clearInterval(this._autoDeleteSweepInterval);
                this._autoDeleteSweepInterval = null;
            }
            if (this._inboxRetentionInterval) {
                clearInterval(this._inboxRetentionInterval);
                this._inboxRetentionInterval = null;
            }
            // The queue's work in flight (a clip being made or delivered) ends before the sockets and the database close.
            await audioQueue.stop();
            this.wss.clients.forEach(ws => ws.close());
            this.wss.close();
        }
        controlLease.close();
        syncClock.close();
    }

    /**
     * Notify the stream owner that a new IP needs approval.
     * Sends a system message only to the streamer's connection.
     */
    _notifyStreamerPendingIp(streamId, streamOwnerId, username, ip) {
        if (!streamOwnerId) return;
        try {
            for (const [ws, client] of this.clients) {
                if (client.user?.id === streamOwnerId && client.streamId === streamId) {
                    this.sendTo(ws, {
                        type: 'system',
                        message: `⏳ New IP needs approval: ${username} (${ip}). Open Dashboard, then Moderation, to review.`,
                        ip_approval_alert: true,
                    });
                    break;
                }
            }
        } catch { /* non-critical */ }
    }

    /**
     * A room's slow mode in ms: its channel's saved slow_mode_seconds (channel moderation settings,
     * the dashboard's value and /slow's). Read from the policy cache, so a restart keeps it.
     */
    async slowModeMs(streamId) {
        if (!streamId) return 0;
        return Math.max(0, parseInt((await this._getChannelChatSettings(streamId)).slow_mode_seconds, 10) || 0) * 1000;
    }

    /** streamId → slow mode ms for the streams with sockets here (Live's presence read). */
    async slowModeByStream() {
        const out = new Map();
        for (const [, c] of this.clients) if (c.streamId && !out.has(c.streamId)) out.set(c.streamId, await this.slowModeMs(c.streamId));
        return out;
    }

    /** The channel a client's room belongs to: { channel, ownerId } or null (global chat). */
    async _channelOfRoom(client) {
        const modStreamId = client.streamId || await this._moderationStreamFor(client);
        const stream = modStreamId ? await ctx.getStreamById(modStreamId) : null;
        const ownerId = (stream && stream.user_id) || client.channelUserId || null;
        let channel = stream && stream.channel_id ? await ctx.getChannelById(stream.channel_id) : null;
        if (!channel && ownerId) channel = await ctx.ensureChannelForUser(ownerId);
        return channel ? { channel, ownerId: channel.user_id || ownerId } : null;
    }

    _modesOf(settings) {
        return { slow: Math.max(0, parseInt(settings && settings.slow_mode_seconds, 10) || 0), sub: settings && Number(settings.sub_only) ? 1 : 0 };
    }

    /**
     * /slow and /subonly. The channel's saved setting is the truth: it is written to Chat's own
     * channel_moderation_settings row (C-04 done), then the
     * channel's whole room hears it (every live slot, the offline room, popouts). Nothing changes when
     * the write fails. → true when saved.
     */
    async _setChannelModes(ws, client, fields, label, commandReply = null) {
        let room = null;
        try { room = await this._channelOfRoom(client); } catch { room = null; }
        if (!room) {
            const message = `The ${label} is set per channel: use it in a channel's chat.`;
            if (commandReply) commandReply('refused', message);
            else this.sendTo(ws, { type: 'system', message });
            return false;
        }
        const id = Number(room.channel.id);
        // While the write runs, policy reads of this channel are not announced (one in flight may
        // still carry the old value); the command announces the result itself.
        this._modeWrites.set(id, (this._modeWrites.get(id) || 0) + 1);
        try {
            await ctx.effects.updateChannelModerationSettings(id, fields, client.user ? client.user.id : null);
            if (commandReply) commandReply('performed', fields.slow_mode_seconds != null
                ? (fields.slow_mode_seconds ? `Slow mode set to ${fields.slow_mode_seconds}s.` : 'Slow mode disabled.')
                : (fields.sub_only ? 'Sub-only mode enabled.' : 'Sub-only mode disabled.'));
        } catch (err) {
            if (commandReply && (deniedEffect(err) || err.status === 400)) commandReply('refused', `Could not change the ${label}.`);
            else if (commandReply) commandReply('uncertain', `The ${label} change was not confirmed.`);
            else this.sendTo(ws, { type: 'system', message: err && err.status === 403 ? 'You do not have permission.' : `Could not change the ${label} right now. Try again.` });
            return false;
        } finally {
            const n = (this._modeWrites.get(id) || 1) - 1;
            if (n > 0) this._modeWrites.set(id, n); else this._modeWrites.delete(id);
        }
        const next = this._modesOf(await ctx.getChannelModerationSettings(id));
        if (fields.slow_mode_seconds !== undefined) next.slow = Math.max(0, parseInt(fields.slow_mode_seconds, 10) || 0);
        if (fields.sub_only !== undefined) next.sub = fields.sub_only ? 1 : 0;
        this._announcedModes.set(id, next);
        // A command is always answered in the room, even when the value did not change.
        await this._announceModes(room.ownerId, client.streamId, { slow: fields.slow_mode_seconds !== undefined ? -1 : next.slow, sub: fields.sub_only !== undefined ? -1 : next.sub }, next);
        return true;
    }

    /** Tell a channel's room what changed: the slowmode / subonly frame and a system line for each. */
    async _announceModes(ownerUserId, streamId, prev, next) {
        if (!ownerUserId && !streamId) return;
        const say = async (frame) => await this.broadcastToChannelRoom(ownerUserId || null, streamId || null, frame);
        if (prev.slow !== next.slow) {
            await say({ type: 'slowmode', seconds: next.slow });
            await say({ type: 'system', message: next.slow > 0 ? `Slow mode enabled: ${next.slow}s between messages` : 'Slow mode disabled.' });
        }
        if (prev.sub !== next.sub) {
            await say({ type: 'subonly', enabled: !!next.sub });
            await say({ type: 'system', message: next.sub ? 'Sub-only mode enabled: only subscribers and moderators can chat.' : 'Sub-only mode disabled.' });
        }
    }

    /**
     * A channel's settings were read anew (live-context.onChannelSettings): when its slow mode or
     * sub-only mode differs from what its room was last told (the dashboard changed it), tell the
     * room. The first read after a start only records the values.
     */
    async _channelSettingsSeen(channelId, settings) {
        const id = Number(channelId);
        if (!id || this._modeWrites.has(id)) return;
        const next = this._modesOf(settings);
        const prev = this._announcedModes.get(id);
        this._announcedModes.set(id, next);
        if (!prev || (prev.slow === next.slow && prev.sub === next.sub)) return;
        const channel = await ctx.getChannelById(id);
        if (channel && channel.user_id) await this._announceModes(channel.user_id, null, prev, next);
    }

    /**
     * Get channel moderation settings for a stream.
     * Caches the channel lookup to avoid repeated DB queries.
     */
    async _getChannelChatSettings(streamId) {
        const defaults = {
            slow_mode_seconds: 0, followers_only: 0, emote_only: 0,
            allow_anonymous: 1, links_allowed: 1, account_age_gate_hours: 0,
            caps_percentage_limit: 0, aggressive_filter: 0, max_message_length: 500,
            slur_filter_enabled: 0, slur_filter_use_builtin: 1, slur_filter_terms: '', slur_filter_regexes: '', slur_filter_nudge_message: '', slur_filter_disabled_categories: '[]',
            ip_approval_mode: 0,
            gifs_enabled: 1,
            soundboard_enabled: 1,
            soundboard_allow_pitch: 1,
            soundboard_allow_speed: 1,
            soundboard_banned_ids: '',
            viewer_auto_delete_enabled: 1,
            viewer_delete_all_enabled: 1,
            custom_emotes_enabled: 1,
            custom_sounds_enabled: 1,
            max_sound_seconds: 10,
            uploads_mods_only: 0,
            emote_scale: 100,
            sound_min_speed: 0.5,
            sound_max_speed: 3.0,
            sound_min_pitch_cents: -1200,
            sound_max_pitch_cents: 1200,
        };
        // Derive pitch rate bounds from the configured cents (2^(cents/1200)).
        const finalize = (s) => ({
            ...s,
            sound_min_pitch_rate: Math.pow(2, (Number(s.sound_min_pitch_cents) ?? -1200) / 1200),
            sound_max_pitch_rate: Math.pow(2, (Number(s.sound_max_pitch_cents) ?? 1200) / 1200),
        });
        if (!streamId) return finalize(defaults);
        try {
            const stream = await ctx.getStreamById(streamId);
            if (!stream) return finalize(defaults);
            const channel = stream.channel_id ? await ctx.getChannelById(stream.channel_id) : await ctx.getChannelByUserId(stream.user_id);
            if (!channel) return finalize(defaults);
            return finalize({ ...defaults, ...await ctx.getChannelModerationSettings(channel.id) });
        } catch {
            return finalize(defaults);
        }
    }

    /**
     * Log a moderation action from a chat command (/ban, /timeout, /clear, /slowmode).
     * Non-critical — failures are silently ignored.
     */
    async logChatModeration(client, actionType, details = {}, targetUserId = null) {
        try {
            const stream = client.streamId ? await ctx.getStreamById(client.streamId) : null;
            const channel = stream?.channel_id
                ? await ctx.getChannelById(stream.channel_id)
                : stream ? await ctx.getChannelByUserId(stream.user_id) : null;
            await db.logModerationAction({
                scope_type: channel ? 'channel' : 'site',
                scope_id: channel?.id || undefined,
                actor_user_id: client.user?.id || undefined,
                target_user_id: targetUserId || undefined,
                action_type: actionType,
                details: { stream_id: client.streamId || null, ...details },
            });
        } catch { /* non-critical */ }
    }
}

module.exports = new ChatServer();
