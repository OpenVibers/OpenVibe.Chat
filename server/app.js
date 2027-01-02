/**
 * OpenVibe.Chat — HTTP app and WebSocket upgrade handling.
 *
 * Browsers reach Chat on Live's origin: nginx sends /ws/chat and the chat REST prefixes
 * (/api/chat/, /api/dm/, /api/tts/, /api/sounds) here, and at the calls cutover
 * /ws/call and the call routes under /api/streams (docs/calls-cutover.md), so the guards Live ran
 * in front of those routes run here too, with Live's values: credentialed CORS for an explicit
 * list of origins (never a wildcard), the /api rate limit, IP/network bans (admins exempt) and the ov_banned cookie, the
 * WebSocket origin allow-list and IP-ban check at upgrade.
 */
'use strict';

const express = require('express');
const cookieParser = require('cookie-parser');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const config = require('./config');
const ctx = require('./live-context');
const db = require('./db/database');
const { banExemptionToken, authenticateWs, requestUser } = require('./auth/auth');
const { trustProxy } = require('./net/client-ip');
const { createInternalIngress } = require('./chat/internal-ingress');
const { isExtensionOrigin } = require('./auth/extension-origin');
const serviceAuth = require('./net/service-auth');

function normalizeOrigin(origin) {
    if (!origin || typeof origin !== 'string') return null;
    try {
        return new URL(origin).origin;
    } catch {
        return null;
    }
}

/**
 * The browser origins allowed credentialed CORS and WebSocket upgrades: Live's exact list (BASE_URL
 * and its www variant, the Network, openvibe.games, openvibe.tools) plus ALLOWED_ORIGINS. Exact
 * origins only: Live's *.openvibe.tools suffix rule is not carried over, because a credentialed
 * CORS grant lets that origin read a signed-in person's DMs and chat, and no tools satellite embeds
 * chat. A host that starts to must be listed in ALLOWED_ORIGINS.
 */
function getAllowedOrigins() {
    const allowed = new Set();
    const baseOrigin = normalizeOrigin(config.baseUrl);
    if (baseOrigin) {
        allowed.add(baseOrigin);
        // www variant (and vice versa), as Live does, so www.openvibe.live works too
        try {
            const url = new URL(baseOrigin);
            if (url.hostname.startsWith('www.')) allowed.add(`${url.protocol}//${url.hostname.slice(4)}${url.port ? ':' + url.port : ''}`);
            else allowed.add(`${url.protocol}//www.${url.hostname}${url.port ? ':' + url.port : ''}`);
        } catch { /* */ }
    }
    allowed.add(normalizeOrigin(config.networkUrl) || 'https://openvibe.network');
    allowed.add(normalizeOrigin(config.web.baseUrl) || 'https://openvibe.chat');
    // openvibe.party is Chat's other host (Watch Together): its page's socket is an upgrade from this origin.
    allowed.add(normalizeOrigin(config.party && config.party.baseUrl) || 'https://openvibe.party');
    allowed.add('https://openvibe.games');
    allowed.add('https://openvibe.tools');
    if (!config.isProduction) {
        ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://localhost:5173', 'http://127.0.0.1:5173', 'http://localhost:3200']
            .forEach((o) => allowed.add(o));
    }
    for (const o of config.extraOrigins) { const n = normalizeOrigin(o); if (n) allowed.add(n); }
    return allowed;
}

function createApp({ chatServer, relay, events = null, callServer = null, settings = null, chatAppSettings = null, personaSettings = null }) {
    const allowedOrigins = getAllowedOrigins();
    const app = express();
    // Times leave with their zone (openvibe.design rule 148): the SQLite-era text columns are UTC.
    app.use(require('./iso-times').isoJsonTimes);
    // GET /openapi.json (SEO-3): this service's public API as OpenAPI 3.1, generated from the contracts
    // (openvibe-contracts); the operations they mark internal-only are left out.
    app.get('/openapi.json', (_req, res) => {
        const doc = require('openvibe-contracts').openapi.document('chat');
        if (!doc) return res.status(404).type('text/plain').send('No API document.');
        const METHODS = new Set(['get', 'put', 'post', 'delete', 'patch', 'head', 'options']);
        const paths = {};
        for (const [p, item] of Object.entries(doc.paths || {})) {
            const kept = {};
            for (const [k, op] of Object.entries(item || {})) {
                if (!METHODS.has(k)) { kept[k] = op; continue; }
                const vis = [].concat((op && op['x-openvibe-visibility']) || []);
                if (vis.length && vis.every((v) => v === 'internal')) continue;
                kept[k] = op;
            }
            if (Object.keys(kept).some((k) => METHODS.has(k))) paths[p] = kept;
        }
        res.set('Cache-Control', 'public, max-age=3600').set('Access-Control-Allow-Origin', '*').json({ ...doc, paths });
    });
    const chatApps = require('./chat-apps').createChatApps();
    app.locals.chatApps = chatApps;
    app.use('/hooks/chat-apps', chatApps.router);
    app.disable('x-powered-by');
    // Cloudflare → nginx → Node: TRUST_PROXY hops, but a hop past nginx only when it is a
    // Cloudflare address (DNS-only hosts reach nginx directly with a client-written X-Forwarded-For).
    app.set('trust proxy', trustProxy(config.trustProxy));
    // The request's W3C trace and request id (openvibe-contracts), carried onto the calls Chat makes.
    app.use(require('openvibe-contracts').http.middleware());
    // One W3C trace across services (openvibe-shared/trace): calls made while serving a request carry its traceparent.
    require('openvibe-shared/trace').install(app);

    // GET /release.json (ADR-016, D43) and loopback GET /metrics (Track O): what this deployment is,
    // request rates/latencies and process metrics, from openvibe-shared (before any route).
    const release = require('openvibe-shared/release').createRelease({ service: 'chat', root: require('path').join(__dirname, '..'), packages: ['openvibe-shared', 'openvibe-sdk', 'openvibe-contracts'] });
    const metrics = require('openvibe-shared/metrics').instrument(app, { service: 'chat', release: release.release });
    app.use(require('openvibe-sdk/service').telemetryMiddleware);   // request telemetry: a no-op until server/index.js calls telemetry.init()
    release.mount(app, { registry: metrics.registry });
    app.locals.metrics = metrics.registry;
    // How sign-ins resolve (auth/network-session.js): here, through Live, or refused.
    metrics.registry.gauge({ name: 'chat_auth_resolutions', help: 'Token resolutions since start, by where they were decided', labelNames: ['via'],
        collect: () => Object.entries(require('./auth/network-session').stats()).map(([via, n]) => ({ labels: { via }, value: n })) });

    /** Exact allow-list only (no subdomain wildcard). */
    function isAllowedOrigin(origin) {
        return allowedOrigins.has(origin);
    }

    // Every OpenVibe site, by the exact https origins the pinned Contracts service manifests name. The navbar's Messages
    // count and the Dock's DMs call Chat from each of them with a Bearer and credentials 'omit' (openvibe-shared
    // navbar.js, dock.js); only five sites were in the credentialed list, so the count was refused everywhere else.
    const FIRST_PARTY = (() => {
        const out = new Set();
        try {
            const m = require('openvibe-contracts').services.manifests;
            for (const svc of Array.isArray(m) ? m : Object.values(m || {})) {
                for (const host of (svc && Array.isArray(svc.domains) ? svc.domains : [])) {
                    if (typeof host === 'string' && /^[a-z0-9.-]+$/.test(host)) out.add(`https://${host}`);
                }
            }
        } catch { /* no manifests: the credentialed list alone */ }
        return out;
    })();
    /** The Bearer-only DM reads and writes the shared navbar and Dock make from any OpenVibe site. */
    // /api/dm/users/search: the share sheet's "OpenVibe Chat" (Shared 4.144.0) starts a conversation by a person's name.
    const bearerDmPath = (p) => p === '/api/dm/unread' || p === '/api/dm/conversations' || p.startsWith('/api/dm/conversations/') || p === '/api/dm/users/search';
    // The menu's Chat tab on every site (Shared 4.275.0; the owner's phone, 11-15: on openvibe.actor Global "did not load"
    // and Servers said "No servers yet": both were refused for the origin): Global's history and a message to it, the
    // servers list, starting one and joining one, and the older contacts list.
    const bearerDockChatPath = (p) => p === '/api/chat/global/history' || p === '/api/chat/global/read' || p === '/api/chat/send' || p === '/api/chat/servers' || /^\/api\/chat\/servers\/[a-z0-9][a-z0-9-]{0,63}\/join$/i.test(p) || p === '/api/dm/contacts';
    // GIF search (KLIPY, 12-05): public results, nothing of the person, so every OpenVibe site's composer may call it
    // (the owner: "you can't even put GIFs" on openvibe.video, which this list refused).
    const gifPath = (p) => p === '/api/chat/gif/providers' || p === '/api/chat/gif/trending' || p === '/api/chat/gif/search';
    const bearerDockVibePath = (p) => p.startsWith('/api/vibe/') || p.startsWith('/api/chat/vibe/') || p === '/api/chat/vibe/picture' || /^\/api\/chat\/rooms\/[^/]+\/pictures$/.test(p);

    // ── Internal (loopback; never routed by nginx) ─────────────
    // POST /internal/chat/events reads its own, larger body after its service token checks (an element's whole store,
    // internal-ingress.js EVENTS_BODY_LIMIT); every other internal chat route reads 64 KB here.
    const internalJson = express.json({ limit: '64kb' });
    app.use('/internal/chat', (req, res, next) => (req.method === 'POST' && req.path === '/events' ? next() : internalJson(req, res, next)), createInternalIngress({ chatServer }));
    // Live's reads of the chat tables Chat owns, in place of its mirrored copy (plan T3 J4b, server/chat/internal-reads.js).
    // Live makes the Co-pilot room of a public or unlisted agent stream (Agent Streams S5).
    app.use('/internal/chat', express.json({ limit: '64kb' }), require('./chat/agent-room-internal'));
    app.use('/internal/chat', express.json({ limit: '64kb' }), require('./chat/internal-reads'));
    // OpenVibe.Help's per-ticket conversation (capability chat.ticket.write, server/chat/internal-tickets.js).
    app.use('/internal/chat', express.json({ limit: '64kb' }), require('./chat/internal-tickets'));
    // Vibe answers a person through another service (Bot's Vibe by voice; capability chat.vibe.ask).
    app.use('/internal/chat', express.json({ limit: '64kb' }), require('./chat/internal-vibe'));
    app.use('/api/chat/commands/registered', express.json({ limit: '16kb' }), require('./chat/slash-commands').internalRouter);
    // OpenVibe.Events deliveries (live.release.deployed, network.module.updated): signature v2 over
    // the raw body, so this router reads the body itself (server/events/consumer.js).
    if (events) app.use('/internal/events', events.router);
    // Live's stream hooks for calls (CALLS_AUTHORITY=chat): stream voice channels (server/calls/internal.js).
    app.use('/internal/calls', express.json({ limit: '64kb' }), require('./calls/internal').createInternalRouter());
    // Live's read API for the chat tables Chat owns (plan T3; capability chat.moderation.read).
    app.use('/internal/moderation', express.json({ limit: '64kb' }), require('./chat/internal-moderation'));
    // D11 owner settings (openvibe-shared/config): Network's admin proxy, acting for the owner, reads and writes
    // chat.voices (the Polly and Google Cloud voice keys). Loopback only, guarded by chat.config.manage; a secret
    // or x-danger change needs X-OV-Fresh: 1, and the test route synthesizes one short line without echoing a key.
    // chat.apps (the Telegram, Discord and Slack bots) is served by the same routes; its Test button is mounted first,
    // because the voices' test route answers 404 for every other namespace.
    if (settings || chatAppSettings || personaSettings) {
        const guard = serviceAuth.guard('chat.config.manage');
        app.use('/internal/config', express.json({ limit: '64kb' }));
        if (chatAppSettings) app.post(`/internal/config/${chatAppSettings.namespace}/test/:key`, guard, require('./chat-apps/owner-settings').testRoute(chatAppSettings));
        const also = [chatAppSettings && chatAppSettings.store, personaSettings && personaSettings.store].filter(Boolean);
        if (settings) settings.mount(app, { guard, also });
        else require('./settings').mountStores(app, { guard, stores: also });
    }

    // OpenVibe.Services reads Chat's room summaries on loopback (ADR-048); the service guard
    // checks chat.resource.read and refuses requests that came through a public proxy.
    // Control first (chat.resource.control: archive a person's room), then the index for everything else.
    app.use('/api/v1/resources/control', require('./registry/resource-control').router());
    app.use('/api/v1/resources', require('./registry/resource-index').router());
    // What a task's service may read of a Co-pilot room: the digest, the polls and the answer line
    // (Agent Streams S5). A service token only; the room is the owner's.
    app.use('/api/v1/rooms', require('./chat/agent-routes'));
    // The chat plays queue of an agent stream's room (Agent Streams S6): what the desk may read of it and
    // how it records that a request ran (the capabilities chat.play_queue.read and chat.play_queue.write).
    app.use('/api/v1/rooms', require('./chat/play-queue-routes').service);
    // A room's AI insight (plan 2026-11-10): public, one shape for Global and, in part 2, every room.
    app.use('/api/v1/rooms', require('./chat/room-insight-routes'));
    // A room's memory (part 3): what the summariser keeps between summaries, for its members.
    app.use('/api/v1/rooms', require('./chat/memory-routes'));
    app.use('/api/v1/people', require('./chat/person-memory-routes'));
    app.get('/health', (req, res) => res.json({ ok: true, service: 'chat' }));
    // Readiness in the openvibe-shared/ready shape (status ready/degraded/not_ready, named checks):
    // 503 only when the required check fails. `db` is Chat's own database, which it cannot serve
    // without; `live_sync` is optional, because chat keeps flowing from warm caches while Live is
    // down (live-context.js), so a stale sync degrades the service instead of taking it out.
    async function timed(fn) {
        const t0 = process.hrtime.bigint();
        let out;
        try { out = await fn(); } catch (err) { out = { ok: false, error: String((err && err.message) || err).split('\n')[0].slice(0, 200) }; }
        const { ok, error, detail } = out;
        return {
            status: ok ? 'ok' : 'fail', required: false,
            ...(error ? { error } : {}), ...(detail !== undefined ? { detail } : {}),
            latency_ms: Math.round(Number(process.hrtime.bigint() - t0) / 1e5) / 10,
            checked_at: new Date().toISOString(),
        };
    }
    async function timedAsync(fn) {
        const t0 = process.hrtime.bigint();
        let out;
        try { out = await fn(); } catch (err) { out = { ok: false, error: String((err && err.message) || err).split('\n')[0].slice(0, 200) }; }
        const { ok, error, detail, skipped } = out;
        return {
            status: ok ? 'ok' : 'fail', required: false,
            ...(error ? { error } : {}), ...(detail !== undefined ? { detail } : {}), ...(skipped ? { skipped } : {}),
            latency_ms: Math.round(Number(process.hrtime.bigint() - t0) / 1e5) / 10,
            checked_at: new Date().toISOString(),
        };
    }
    app.get('/ready', async (req, res) => {
        const checks = {
            // A real read of a chat table (MAX of the rowid is an index seek, not a scan).
            db: { ...await timed(async () => ({ ok: true, detail: { max_message_id: (await db.get('SELECT MAX(id) AS id FROM chat_messages')).id } })), required: true },
            live_sync: await timed(() => {
                const s = ctx.syncStatus(config.live.syncStaleMs);
                const detail = { ...s, threshold_ms: config.live.syncStaleMs };
                if (s.last_success_at === null) return { ok: false, error: 'no successful Live sync since start', detail };
                if (s.age_ms > config.live.syncStaleMs) return { ok: false, error: `last successful Live sync ${Math.round(s.age_ms / 1000)}s ago`, detail };
                if (s.late_steps.length) return { ok: false, error: `Live sync late: ${s.late_steps.join(', ')}`, detail };
                return { ok: true, detail };
            }),
            // Optional: without VALKEY_URL the per-actor limits count in this process only.
            valkey: { ...(await timedAsync(async () => {
                const v = require('./net/actor-limits').limits.valkey();
                if (!v) return { ok: true, skipped: 'VALKEY_URL not set: per-actor limits count in this process only' };
                return await v.ready();
            })), required: false },
        };
        const failed = Object.keys(checks).filter((k) => checks[k].required && checks[k].status !== 'ok');
        const degraded = Object.keys(checks).filter((k) => !checks[k].required && checks[k].status !== 'ok');
        const ready = failed.length === 0;
        res.set('Cache-Control', 'no-store');
        res.status(ready ? 200 : 503).json({
            ready,
            status: !ready ? 'not_ready' : degraded.length ? 'degraded' : 'ready',
            service: 'chat',
            checked_at: new Date().toISOString(),
            failed,
            degraded,
            checks,
            connections: chatServer.getTotalConnections(),
            live: { last_sync_at: ctx.stats.lastSyncAt, last_success_at: ctx.stats.lastSuccessAt, failures: ctx.stats.failures, last_error: ctx.stats.lastError },
            events: {
                ...(relay ? await relay.status().catch((err) => ({ enabled: relay.enabled, pending: null, rejected: null, last_error: err.message })) : { enabled: false, pending: 0, rejected: 0, last_error: null }),
                consumer: events ? { enabled: events.enabled, ...events.stats } : null,
            },
        });
    });

    // ── Public: the same middleware Live runs in front of these routes ─
    const allowlistedCors = cors({
        origin(origin, callback) {
            if (!origin) return callback(null, true);
            if (isAllowedOrigin(origin)) return callback(null, true);
            console.warn(`[CORS] Rejected origin: "${origin}"`);
            return callback(new Error('Origin not allowed by CORS'));
        },
        credentials: true,
    });
    // The widget's visitor API and feeds answer any site, without cookies (the visitor's token, the feed's key or an API
    // token is the key), so a site can build its own panel or publish from a browser; an inbox that names its sites
    // refuses the others itself (server/inbox/routes.js).
    const openCors = cors({ origin: true, credentials: false, allowedHeaders: ['Content-Type', 'X-Visitor-Token', 'Authorization'] });
    const openPath = (p) => p.startsWith('/api/chat/widget/') || p === '/api/chat/feeds' || p.startsWith('/api/chat/feeds/');
    // The emote set is public and every OpenVibe site reads it without cookies (Shared ov-emotes.js): its reads answer
    // any site (Codex 12-09: openvibe.community got 403 'Origin not allowed', so no site outside the credentialed list
    // had emotes). Writes (/api/emotes POST/PATCH/DELETE, /mine) keep the credentialed list.
    const publicEmoteRead = (req) => (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS')
        && (req.path === '/api/emotes/global' || req.path === '/api/emotes/defaults' || req.path.startsWith('/api/emotes/ov/')
            || req.path.startsWith('/api/emotes/file/') || req.path.startsWith('/api/emotes/channel/')
            // 12-16 (the owner: "all the same emotes shared across all sites"): the cached 7TV, BTTV and FFZ sets too, for
            // every site's emoji panel and its people's words (Shared ov-emotes.js).
            || req.path === '/api/emotes/7tv' || req.path === '/api/emotes/bttv' || req.path === '/api/emotes/ffz');
    // The voice list and the voices' samples are public reads every OpenVibe site may make without cookies (a voice is
    // heard before it is picked, wherever it is picked).
    const publicVoiceRead = (req) => (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS')
        && (req.path === '/api/tts/voices' || /^\/api\/tts\/voices\/[^/]+\/sample$/.test(req.path));
    // Extension pages get no CORS grant (no echoed Origin, no credentials) and are not refused for the
    // origin alone. Only a Bearer may act there; auth/auth.js refuses the cookie separately.
    const extensionCors = (req, res, next) => {
        if (req.method === 'OPTIONS') {
            res.statusCode = 204;
            res.setHeader('Content-Length', '0');
            return res.end();
        }
        return next();
    };
    // The archive API's refusals (CORS, ban, shared limiters below) must leave in the
    // contracts envelope with no-store: this path-scoped wrapper runs ahead of them.
    if (config.archivePages.enabled) app.use('/api/v1/archive', require('./archive/api').envelopeRefusals);
    app.use((req, res, next) => {
        if (isExtensionOrigin(req.headers.origin)) return extensionCors(req, res, next);
        if (openPath(req.path)) return openCors(req, res, next);
        if (req.headers.origin && !isAllowedOrigin(req.headers.origin) && publicEmoteRead(req)) return openCors(req, res, next);
        if (req.headers.origin && !isAllowedOrigin(req.headers.origin) && FIRST_PARTY.has(req.headers.origin) && publicVoiceRead(req)) return openCors(req, res, next);
        // An OpenVibe site outside the credentialed list gets the non-credentialed grant on the DM paths: the origin is
        // echoed with no Allow-Credentials, so the Bearer is the whole key, a browser refuses a credentialed read or
        // preflight, and a foreign web origin is still refused.
        const origin = req.headers.origin;
        if (origin && (bearerDmPath(req.path) || bearerDockVibePath(req.path) || bearerDockChatPath(req.path) || gifPath(req.path)) && !isAllowedOrigin(origin) && FIRST_PARTY.has(origin)) return openCors(req, res, next);
        return allowlistedCors(req, res, next);
    });
    // A workspace room's incoming hooks check a signature over the raw body, so they read it before the JSON parser does.
    app.post('/api/chat/hooks/:id', express.raw({ type: () => true, limit: '64kb' }), require('./rooms/hooks').ingress);
    app.use(express.json({ limit: '1mb' }));
    app.use(express.urlencoded({ extended: true, limit: '256kb' }));
    app.use(cookieParser());
    app.use((err, req, res, next) => {
        if (err && err.message === 'Origin not allowed by CORS') return res.status(403).json({ error: 'Origin not allowed' });
        next(err);
    });

    // Live's /api limiter (per process, so chat routes now have their own budget).
    app.use('/api/', rateLimit({
        windowMs: 60 * 1000,
        max: (req) => ((req.method === 'GET' || req.method === 'HEAD') ? 900 : 180),
        standardHeaders: true,
        legacyHeaders: false,
        message: { error: 'Too many requests, slow down partner' },
    }));

    // Banned networks and the ban cookie (Live's middleware, API branch). Admins pass: they may
    // share an address with a banned person.
    async function isBanExemptAdmin(req) {
        if (req._ovBanUser === undefined) {
            let user = null;
            try { user = await requestUser(req); } catch { user = null; }
            req._ovBanUser = user;
        }
        const u = req._ovBanUser;
        return !!(u && !u.is_banned && require('./auth/permissions').can(u, 'staff.limits.exempt'));
    }
    app.use(async (req, res, next) => {
        try {
            const ipBan = ctx.getIpBan(req.ip, null);
            if (ipBan && !(await isBanExemptAdmin(req))) return res.status(403).json({ error: 'Access denied' });
        } catch { /* policy unavailable — let the request through, as Live does on a DB error */ }
        if (req.cookies && req.cookies.ov_banned === '1') {
            if (await isBanExemptAdmin(req)) { res.clearCookie('ov_banned'); res.clearCookie('ov_banned_name'); return next(); }
            return res.status(403).json({ error: 'Account is banned' });
        }
        next();
    });

    // Per-actor limits (server/net/actor-limits.js): every read of each API is counted against the
    // person its token resolves to (else the address), one budget per API; writes and expensive reads
    // set tighter numbers at their routes. The per-address limit above stays. Media files (TTS clips,
    // channel sounds) that every viewer's player fetches are left to the per-address limit.
    const limits = require('./net/actor-limits').limits.attach(metrics.registry);
    app.use('/api/chat', limits.identify, limits.reads('chat.read'));
    // A room's audience (lurkers vs chatters; views plan step 5, Task 20): owner, mods and admins only.
    app.use('/api/rooms', limits.identify, limits.reads('chat.audience.read'), require('./rooms/audience-routes'));
    app.use('/api/dm', limits.identify, limits.reads('chat.dm.read'));
    app.use('/api/vibe', limits.identify, limits.reads('chat.vibe.read'));
    app.use('/api/tts', limits.identify, limits.reads('chat.tts.read', { skip: (req) => req.path.startsWith('/audio/') }));
    app.use('/api/sounds', limits.identify, limits.reads('chat.sounds.read', { skip: (req) => req.path.startsWith('/file/') }));
    app.use('/api/emotes', limits.identify, limits.reads('chat.emotes.read', { skip: (req) => req.path.startsWith('/file/') }));

    // What happened to you in Chat (server/chat/activity.js, migration 0060): its own API, not Live's chat.
    app.use('/api/v1/activity', limits.identify, limits.reads('chat.activity.read'), require('./chat/activity-routes'));
    // The public archive API (plan-public-chat-1218 piece 3; capability chat.archive.read):
    // mounted here, behind CORS, the per-address /api limiter and the ban checks above.
    // Anonymous reads and ordinary Live bot tokens keep the lower per-address limit;
    // a signed-in Network user counts against the higher per-person tier. Gated with the /logs pages
    // (config.archivePages), on by default now the settings opt-out write path exists.
    if (config.archivePages.enabled) {
        const archiveApi = require('./archive/api');
        app.use('/api/v1/archive', archiveApi.noStore, limits.identify, archiveApi.tierEligible,
            archiveApi.envelope429(limits.reads('chat.archive.read')), archiveApi.createArchiveApi({ config }));
    }

    // The person's chat settings: the Network user modules Chat owns (server/prefs/stores.js).
    for (const [mount, router] of Object.entries(require('./prefs/routes').ROUTES)) app.use(`/api/chat/${mount}`, router);
    // One chat everywhere: the streamer's switch and "Keep mine on OpenVibe" (server/chat/one-chat-routes.js).
    app.use('/api/chat/one-chat', require('./chat/one-chat-routes'));
    // Chat rooms (server/rooms/): before /api/chat, whose /:streamId routes would take /rooms/…
    // The people of a Co-pilot room vote on the agent's poll (Agent Streams S5).
    app.use('/api/chat/rooms', require('./chat/agent-poll-routes'));
    app.use('/api/chat/agent-rooms', require('./chat/agent-room-view').router);
    // The chat plays queue of a room (Agent Streams S6): the votes and the moderators' hand.
    app.use('/api/chat/rooms', require('./chat/play-queue-routes').member);
    app.use('/api/chat/rooms', require('./rooms/routes'));
    // Watch parties' own API (server/rooms/party-routes.js): start a media party, read one a viewer may see.
    app.use('/api/chat/parties', require('./rooms/party-routes'));
    app.use('/api/chat/vibe', require('./rooms/vibe-routes'));
    // Support inboxes (server/inbox/): the widget's visitor API, and the inbox's people.
    app.use('/api/chat/widget/inbox/:id', require('./inbox/routes').widget);
    app.use('/api/chat/inboxes', require('./inbox/routes').agents);
    app.use('/api/chat/support', require('./inbox/routes').support);
    // Feeds (server/feeds/): live activity (vibe coding) published with a feed's key, shown in rooms, on Live, anywhere.
    app.use('/api/chat/feeds', require('./feeds/routes'));
    app.use('/api/chat/servers', require('./chat/server-emojis'));
    app.use('/api/chat/servers', require('./rooms/server-routes'));
    app.use('/api/chat/commands', require('./chat/slash-commands').router);
    // Channel moderators & moderation settings (/api/chat/channels/:id/…): before /api/chat too.
    app.use('/api/chat/channels', require('./chat/channel-mod-routes'));
    // ICE servers for call rooms (STUN, and TURN with credentials when TURN_URL is set): server/net/turn.js.
    app.use('/api/chat/ice-servers', require('./net/turn').createIceRoutes());
    // Chat-AI insight (/api/chat/ai/…): before /api/chat, whose /:streamId routes would take /ai/….
    app.use('/api/chat/ai', require('./chat/ai-routes'));
    app.use('/api/chat', require('./chat/routes'));
    app.use('/api/dm', require('./chat/dm-routes'));
    // Vibe from any OpenVibe site (the Dock, plan L48 V2): ask, and read the answer, with the person's own token.
    app.use('/api/vibe', require('./rooms/vibe-api'));
    // The owner's Vibe persona settings (server/rooms/persona-api.js): owner sign-in only, never an API token.
    app.use('/api/admin/persona', limits.identify, require('./rooms/persona-api'));
    // A companion's answer, read aloud in the character's own voice (the person's own token, the agent
    // voice's per-person limiter).
    app.use('/api/tts', require('./chat/tts-person'));
    app.use('/api/tts', require('./chat/tts-routes'));
    // The desk asks Chat for the sound of a line the agent said (Agent Streams S4; capability chat.tts.speak).
    app.use('/api/agent-voice', require('./chat/tts-machine'));
    app.use('/api/sounds', require('./chat/sounds-routes'));
    // Custom emotes (Live's /api/emotes paths, plan T3): bytes go to OpenVibe.Media, rows are Chat's.
    app.use('/api/emotes', require('./chat/emotes-routes'));
    // Calls on Live's paths (server/calls/routes.js): /api/streams/voice-channels… and /api/streams/:id/call.
    // Nothing answers here until CHAT_CALLS is on (docs/calls-cutover.md).
    const callRoutes = require('./calls/routes');
    const callReads = limits.reads('chat.calls.read');
    app.use('/api/streams', (req, res, next) => {
        if (!config.calls.enabled) return next();
        limits.identify(req, res, () => callReads(req, res, () => callRoutes(req, res, next)));
    });

    // openvibe.party, Watch Together's host: its pages, sign-in and assets (server/web/party-pages.js). Its own host
    // only; every other request falls through to openvibe.chat's site below.
    const party = require('./web/party-pages').createPartyRoutes({ config });
    // openvibe.party's own agent layer, in front of its pages: the Markdown twin of its home page and its own
    // /.well-known/agent.json (the layer below answers for openvibe.chat). A page request falls through to the router.
    // Every request here is openvibe.party's (the gate below): its twin is drawn by the party router under the party's own
    // name. The pinned layer gives render() no host, so without this the party's render answered nothing and the twin came
    // only from the layer's second read of the page over HTTP.
    const partyLayer = express.Router();
    const partyAgents = require('openvibe-shared/agent-layer');
    const partyDescriptor = require('./party-descriptor');
    const partyPages = require('./web/agent-pages').createAgentPages({ party });
    // Its agent.json names only what this host answers: no /llms-full.txt (the pinned manifest builder names one for every
    // site, whatever the descriptor says) and no search. Answered here, before the layer's own.
    const partyCard = partyAgents.agentManifest(partyDescriptor, { search: false });
    if (partyDescriptor.llmsFull === false) delete partyCard.llmsFull;
    const partyCardJson = JSON.stringify(partyCard);
    partyLayer.get('/.well-known/agent.json', (req, res) => {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=3600');
        res.end(req.method === 'HEAD' ? undefined : partyCardJson);
    });
    partyAgents.mount(partyLayer, {
        descriptor: partyDescriptor,
        // No /.well-known/search on openvibe.party: the descriptor has none, and the layer mounts its facade unless told.
        search: partyDescriptor.search === false ? false : null,
        render: (path, opts = {}) => partyPages.renderPublicPage(path, { ...opts, host: party.host }),
    });
    // Only an agent's request reaches the layer: agent.json, the MCP card, a named twin (.md, ?format=markdown) and a page
    // asked for with Markdown first in Accept, as openvibe.chat's router sends them (server/web/pages.js). Given a render(),
    // the layer answers a plain page read itself, with the anonymous page under a public cache: a signed-in person's GET /
    // lost the start form, Your parties, ?error and the party's CSP. Everything else is the party router's.
    const partyAgentPath = (p) => p === '/.well-known/agent.json' || p === '/.well-known/mcp.json' || p === '/.well-known/mcp';
    const partyFilePath = (p) => { const f = p.replace(/\/+$/, ''); return /\.[a-z0-9]{1,12}$/i.test(f) || /^\/\.well-known\//i.test(f); };
    const partyAsksAgent = (req) => {
        const p = String(req.path || '');
        if (partyAgentPath(p) || p.endsWith('.md') || (req.query && req.query.format === 'markdown')) return true;
        return !partyFilePath(p) && req.accepts(['html', 'text/markdown']) === 'text/markdown';
    };
    app.use((req, res, next) => {
        if (!party.isPartyHost(req)) return next();
        // openvibe.party has no search (its agent.json names none): a QUERY or POST to /.well-known/search is not handed on
        // to openvibe.chat's search facade below. GET and HEAD get the party's own 404 page.
        if (/^\/\.well-known\/search\/*$/i.test(String(req.path || '')) && req.method !== 'GET' && req.method !== 'HEAD') {
            return res.status(404).json({ error: 'Not found' });
        }
        return partyAsksAgent(req) ? partyLayer(req, res, next) : next();
    });
    app.use((req, res, next) => (party.isPartyHost(req) ? party.router(req, res, next) : next()));

    // openvibe.chat, the site: pages, sign-in, the Frame's /shared/ files (server/web/).
    // The public chat archive's crawlable pages (server/archive/pages.js, plan-public-chat-1218 piece 2):
    // readable without JavaScript; every visibility rule lives in server/archive/archive.js. Mounted BEFORE
    // the web router: its catch-all renders the not-found card for HTML navigations, which would shadow /logs.
    // On by default (config.archivePages.enabled; CHAT_ARCHIVE_PAGES=0 turns it off) now that the
    // settings opt-out write path exists.
    const logRoutes = config.archivePages.enabled || config.archivePages.staffOnly ? require('./archive/pages').createLogRoutes({ config }) : null;
    if (logRoutes) app.use(logRoutes);
    const webRoutes = require('./web/pages').createWebRoutes({ config });
    app.use(webRoutes);
    // A line taken out of the chat log leaves its Markdown at once too, as it leaves the page: the agent layer's five
    // minutes in a shared cache are for pages nobody can take a line from.
    app.use('/logs', (req, res, next) => {
        const set = res.setHeader.bind(res);
        res.setHeader = (name, value) => set(name, /^cache-control$/i.test(name) && /max-age/.test(String(value)) ? 'private, no-cache' : value);
        next();
    });
    // The agent layer (openvibe-shared/agent-layer): /.well-known/agent.json, and the Markdown twins of the public
    // pages, rendered by the routes above in-process. It sits after them, so a browser gets the page's own head and
    // cache and only a twin request reaches it; before the JSON 404, so an unknown .md is a 404.
    require('openvibe-shared/agent-layer').mount(app, {
        descriptor: require('./agent-descriptor'),
        render: require('./web/agent-pages').createAgentPages({ router: webRoutes, logs: logRoutes }).renderPublicPage,
    });
    // A log address that has no Markdown form (a line that is not there, a private room, search) says so at once: a 404 in
    // Markdown, as the layer answers one. A request that only preferred Markdown goes on to the page.
    app.use((err, req, res, next) => {
        if (!err || err.code !== require('./web/agent-pages').NO_TWIN) return next(err);
        if (!(req.path.endsWith('.md') || req.query.format === 'markdown')) return next();
        return res.status(404).type('text/markdown; charset=utf-8').send('# Not found\n');
    });
    // A page asked for with Markdown first in Accept that has no twin (a signed-in person's /messages) is the page itself.
    app.use(webRoutes.pagesAfterTwin);

    app.use((req, res) => res.status(404).json({ error: 'Not found' }));
    app.use((err, req, res, _next) => {
        // A body the parser refused (malformed JSON, too large, a charset it can't read) is the caller's error, not
        // the server's: its own 4xx, with a fixed message (the parser's can quote the body).
        // (body-parser's errors carry a `type` and an exposable 4xx status.)
        if (err && typeof err.type === 'string' && err.expose === true && Number.isInteger(err.status) && err.status >= 400 && err.status < 500) {
            if (!res.headersSent) res.status(err.status).json({ error: err.status === 413 ? 'Request body too large' : 'Invalid request body' });
            return;
        }
        if (err.name === 'MulterError' || (err.message && err.message.includes('file'))) {
            return res.status(400).json({ error: err.message || 'File upload error' });
        }
        console.error('[Server] Unhandled route error:', err.message || err);
        if (!res.headersSent) res.status(500).json({ error: 'Internal server error' });
    });

    /** Live's upgrade guard for /ws/chat and /ws/call: exact origin allow-list, then IP / network bans. */
    async function handleUpgrade(req, socket, head) {
        const url = req.url || '';
        const origin = normalizeOrigin(req.headers.origin);
        // The shared Dock opens a bearer-authenticated chat socket from every first-party site.
        if (origin && !allowedOrigins.has(origin) && !(url.startsWith('/ws/chat') && FIRST_PARTY.has(origin))) {
            console.warn(`[Server] WebSocket upgrade rejected — origin "${origin}" not in allowed origins`);
            socket.destroy();
            return;
        }
        const isCall = url.startsWith('/ws/call') && !!callServer && config.calls.enabled;
        if (!url.startsWith('/ws/chat') && !isCall) { socket.destroy(); return; }
        try {
            const wsIp = chatServer.getClientIp(req);
            if (ctx.isIpBanned(wsIp, null)) {
                // Admins pass network bans (shared home network).
                let exempt = false;
                try { const u = await authenticateWs(banExemptionToken(req)); exempt = !!(u && !u.is_banned && require('./auth/permissions').can(u, 'staff.limits.exempt')); } catch { exempt = false; }
                if (!exempt) { socket.destroy(); return; }
            }
        } catch { /* non-critical — allow through on a policy error */ }
        if (isCall) callServer.handleUpgrade(req, socket, head);
        else chatServer.handleUpgrade(req, socket, head);
    }

    return { app, handleUpgrade, allowedOrigins, isAllowedOrigin };
}

module.exports = { createApp, getAllowedOrigins, normalizeOrigin };
