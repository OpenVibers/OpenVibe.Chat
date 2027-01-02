/**
 * OpenVibe.Chat — configuration. Everything comes from the environment (.env in development,
 * /etc/openvibe/chat.env in production); see .env.example for the documented list.
 */
'use strict';

require('dotenv').config();

const path = require('path');

const isProduction = (process.env.NODE_ENV || 'development') === 'production';
const port = process.env.PORT != null && process.env.PORT !== '' && Number.isFinite(parseInt(process.env.PORT, 10)) ? parseInt(process.env.PORT, 10) : 4400;
const strip = (u) => String(u || '').replace(/\/+$/, '');
const bool = (v, d = false) => (v == null || v === '' ? d : /^(1|true|yes|on)$/i.test(String(v)));
const int = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : d; };

module.exports = {
    port,
    host: process.env.HOST || '127.0.0.1',
    nodeEnv: process.env.NODE_ENV || 'development',
    isProduction,

    // Public URL the browser uses. Chat is served on Live's origin (nginx routes /ws/chat and the
    // chat REST prefixes here), so this is https://openvibe.live in production.
    baseUrl: strip(process.env.BASE_URL || (isProduction ? 'https://openvibe.live' : 'http://localhost:3000')),
    // Proxy hops that set X-Forwarded-For (Cloudflare → nginx → Node = 2), same as Live.
    trustProxy: process.env.TRUST_PROXY != null ? Number(process.env.TRUST_PROXY) : 2,
    // Extra browser origins allowed for WebSocket upgrades and credentialed CORS, on top of the
    // ones Live allows (BASE_URL + www variant, the Network, openvibe.games, openvibe.tools).
    // Exact origins only: a *.openvibe.tools satellite that embeds chat must be listed here.
    extraOrigins: String(process.env.ALLOWED_ORIGINS || '').split(',').map((s) => strip(s.trim())).filter(Boolean),

    // Per-actor limits on the REST API (server/net/actor-limits.js, roadmap WS-R task 4): the reads one
    // caller (a person, else an address) may make to one API per minute and per hour. Writes and
    // expensive reads set their own, tighter numbers where they are mounted.
    limits: {
        minute: Math.max(1, int(process.env.CHAT_LIMITS_MINUTE, 120)),
        hour: Math.max(1, int(process.env.CHAT_LIMITS_HOUR, 3000)),
    },

    // PostgreSQL (ADR-035): DATABASE_URL serves (through PgBouncer), DATABASE_DIRECT_URL runs migrations
    // (the owner role, a direct connection). Development and `npm test` use an embedded PGlite instead
    // (server/db/database.js openDb). DATABASE_POOL_MAX caps this process's pool (default 10).
    db: {
        url: process.env.DATABASE_URL || '',
        directUrl: process.env.DATABASE_DIRECT_URL || '',
        max: Math.max(1, int(process.env.DATABASE_POOL_MAX, 10)),
    },

    // Valkey: the shared per-actor rate-limit counters (openvibe-sdk/limits). Unset = in-process counters.
    valkey: {
        url: process.env.VALKEY_URL || '',
        prefix: process.env.VALKEY_PREFIX || 'ov:chat:',
    },

    // OpenVibe.Network — issuer of user JWTs and service tokens.
    networkUrl: strip(process.env.OV_NETWORK_URL || 'https://openvibe.network'),
    networkInternalUrl: strip(process.env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000'),
    // PEM with the Network's RS256 public key. When unset or unreadable the key is fetched from
    // ${networkInternalUrl}/api/.well-known/jwks.
    networkPublicKeyPath: process.env.OV_NETWORK_PUBLIC_KEY || '',
    // Chat's service principal (client `chat` in the Network's oauth_clients). The same client signs
    // people in to openvibe.chat (redirect <web.baseUrl>/auth/callback), as Wiki and Blog do.
    oauth: {
        clientId: process.env.OV_OAUTH_CLIENT_ID || 'chat',
        clientSecret: process.env.OV_OAUTH_CLIENT_SECRET || '',
        redirectUri: process.env.CHAT_OAUTH_REDIRECT_URI || `${strip(process.env.CHAT_WEB_URL || (isProduction ? 'https://openvibe.chat' : 'http://localhost:4400'))}/auth/callback`,
        scope: 'profile theme',
    },

    // OpenVibe.Food (server/rooms/food-context.js): a household's pantry and plan for a room's AI member, read
    // server-side with Chat's service token. The loopback address in production.
    food: { internalUrl: strip(process.env.CHAT_FOOD_INTERNAL_URL || 'http://127.0.0.1:4970') },
    // "Show chat in my language" (server/chat/reader-translate.js): off until CHAT_READER_TRANSLATION=1. A line's words go to a
    // model only in the chat of a streamer who turned it on (reader_translation), at most perStream new ones for each stream
    // (a channel off stream: each UTC day), the cheap model first; Global's own lines get globalPerDay a UTC day (0: none).
    readerTranslation: { enabled: process.env.CHAT_READER_TRANSLATION === '1',
        perStream: Math.max(0, int(process.env.CHAT_READER_TRANSLATIONS_PER_STREAM, 2000)),
        globalPerDay: Math.max(0, int(process.env.CHAT_READER_TRANSLATIONS_GLOBAL_PER_DAY, 0)),
        cheapModel: process.env.CHAT_READER_TRANSLATION_MODEL || 'openvibe/cheapest' },
    // Support inboxes (server/inbox/inbox.js): Vibe answers at most this many visitors' messages per inbox a UTC day.
    // ...and tells the inbox's people when a visitor waits for one of them (server/inbox/notify.js; 0 turns it off).
    // A verified visitor's token is derived with CHAT_INBOX_IDENTITY_KEY (else Chat's OAuth secret): rotating it moves
    // verified visitors to new conversations.
    inbox: { aiRepliesPerDay: Math.max(1, int(process.env.CHAT_INBOX_AI_REPLIES_PER_DAY, 500)), notify: process.env.CHAT_INBOX_NOTIFY !== '0', identityKey: process.env.CHAT_INBOX_IDENTITY_KEY || '',
        postsPerMinute: Math.max(1, int(process.env.CHAT_INBOX_POSTS_PER_MINUTE, 20)),   // a visitor's address, widget writes
        translationsPerDay: Math.max(0, int(process.env.CHAT_INBOX_TRANSLATIONS_PER_DAY, 300)),   // new translations an inbox a UTC day
        // What one inbox turn may cost on OpenVibe.Actor (one-engine slice). The turn is the visitor's when they are
        // signed in (their allowance pays for it) and Chat's own when they are not (Chat's cap).
        actorPerTurnUsd: Math.max(0.001, Number(process.env.CHAT_INBOX_ACTOR_PER_TURN_USD) || 0.05),
        // How many turns one visitor's own widget session may ask for, in an hour and in a UTC day. Inside the
        // inbox's own daily cap (aiRepliesPerDay), which stays the outer limit: one visitor cannot spend the day.
        visitorTurnsPerHour: Math.max(1, int(process.env.CHAT_INBOX_VISITOR_TURNS_PER_HOUR, 10)),
        visitorTurnsPerDay: Math.max(1, int(process.env.CHAT_INBOX_VISITOR_TURNS_PER_DAY, 40)),
        // The most sentences one Vibe reply in a help widget may have (server/inbox/reply-length.js), held on the reply
        // itself rather than trusted to the prompt's "one to four". 0 (unset) = no cap; else 1 to 12.
        aiMaxSentences: ((n) => (n > 0 ? Math.min(12, n) : 0))(int(process.env.CHAT_INBOX_AI_MAX_SENTENCES, 0)) },
    // Chat's activity on the Network's notifications (server/chat/activity-notify.js): a mention, a reply, a
    // reaction, a role, an invite and the rest are one OpenVibe notification each, so the menu's Alerts and
    // openvibe.chat/activity show one list. The person's Chat switch governs them, as it governs a direct message.
    // 0 turns it off.
    activity: { notify: process.env.CHAT_ACTIVITY_NOTIFY !== '0' },
    // OpenVibe.Actor, the fallback for Vibe's web search when the Search Fabric is down (server/rooms/web-search.js):
    // tasks for the person, with Chat's own token.
    actor: { internalUrl: strip(process.env.CHAT_ACTOR_INTERNAL_URL || 'http://127.0.0.1:4950'), members: bool(process.env.CHAT_ACTOR_MEMBERS) },
    // OpenVibe.Today: a person's own reminders, set by Vibe ("remind me…", plan L48), with Chat's own token.
    today: { internalUrl: strip(process.env.CHAT_TODAY_INTERNAL_URL || 'http://127.0.0.1:5100') },

    // openvibe.chat, the site (server/web/): global chat, messages and settings, served by Chat itself.
    web: {
        baseUrl: strip(process.env.CHAT_WEB_URL || (isProduction ? 'https://openvibe.chat' : 'http://localhost:4400')),
        // Where a room's Community attachments link (a space is <communityUrl>/forum/<slug>).
        communityUrl: strip(process.env.OV_COMMUNITY_URL || 'https://openvibe.community'),
    },
    // openvibe.party, Watch Together's host (Party watch v1, plan R1): Chat serves it too (server/web/party-pages.js),
    // with its own host-only session. Its sign-in is a second redirect URI on Chat's OAuth client (a Network seed).
    party: {
        host: String(process.env.CHAT_PARTY_HOST || 'openvibe.party').toLowerCase(),
        baseUrl: strip(process.env.CHAT_PARTY_URL || (isProduction ? 'https://openvibe.party' : `http://localhost:${port}`)),
        redirectUri: process.env.CHAT_PARTY_OAUTH_REDIRECT_URI || `${strip(process.env.CHAT_PARTY_URL || (isProduction ? 'https://openvibe.party' : `http://localhost:${port}`))}/auth/callback`,
        scope: 'profile theme',
        // OpenVibe's own computers for party desktops (server/rooms/party-pool.js). The switch is the owner's, in
        // party_pool_settings (off until the owner turns it on at openvibe.party/pool); CHAT_PARTY_POOL=1 is the
        // operator override for a development box. The windows are the idle release and the line's lifetime.
        pool: {
            enabled: bool(process.env.CHAT_PARTY_POOL, false),
            idleMs: int(process.env.CHAT_PARTY_POOL_IDLE_MS, 10 * 60_000),
            queueMs: int(process.env.CHAT_PARTY_POOL_QUEUE_MS, 30 * 60_000),
            maxPerActor: int(process.env.CHAT_PARTY_POOL_MAX_PER_ACTOR, 2),
            maxQueue: int(process.env.CHAT_PARTY_POOL_MAX_QUEUE, 50),
        },
    },
    // Pictures in rooms and channels (server/rooms/pictures.js): uploaded to OpenVibe.Pics as the person (their own
    // Network token) through MediaHub on this host, and shown inline. Off without CHAT_PICS_INTERNAL_URL.
    pics: {
        internalUrl: strip(process.env.CHAT_PICS_INTERNAL_URL || ''),
        publicUrl: strip(process.env.CHAT_PICS_PUBLIC_URL || 'https://openvibe.pics'),
        maxBytes: int(process.env.CHAT_PICS_MAX_BYTES, 20 * 1024 * 1024),
    },
    cookies: { secure: process.env.COOKIE_SECURE ? process.env.COOKIE_SECURE === 'true' : isProduction },
    slashCommands: { enabled: bool(process.env.CHAT_SLASH_COMMANDS_ENABLED, true) },
    // Global folds a room where only AI viewers talk; a person's line brings it out for this long (Ask 53).
    globalAiRooms: { quietMs: Math.max(1000, int(process.env.CHAT_GLOBAL_AI_QUIET_MS, 10 * 60_000)) },

    // OpenVibe.Live — users, streams, channels, bans and every side effect chat triggers.
    live: {
        internalUrl: strip(process.env.OV_LIVE_INTERNAL_URL || 'http://127.0.0.1:3000'),
        audience: 'openvibe.live',
        requestTimeoutMs: int(process.env.LIVE_TIMEOUT_MS, 4000),
        // /ready reports the Live sync degraded once its last clean pass is older than this.
        // The loop ticks every 2 s and the bans and stream projections are due every 10 s, so a
        // healthy Chat finishes a clean pass at least every ~10 s; 60 s is six missed ban/stream
        // refreshes: long enough to ride out a Live restart (about 6 s) or a slow pass of 4 s
        // timeouts, short enough that bans and live state served from stale caches show within
        // a minute. The same margin applies to each step on top of its own interval
        // (live-context.js SCHEDULE), so the 5- and 15-minute full syncs are judged fairly too.
        syncStaleMs: int(process.env.LIVE_SYNC_STALE_MS, 60_000),
    },

    // OpenVibe.VIP — the member badge on chat messages (a creator's perk bound to `chat badge`).
    // Asked through a cache only (server/vip/badges.js): sending never waits on VIP, and any doubt
    // (VIP down, no token, no answer yet) is "no badge". Needs Chat's client secret and the Network
    // grant vip.entitlement.check on openvibe.vip.
    vip: {
        enabled: bool(process.env.CHAT_VIP_BADGES, true),
        internalUrl: strip(process.env.OV_VIP_INTERNAL_URL || 'http://127.0.0.1:4620'),
        timeoutMs: int(process.env.VIP_TIMEOUT_MS, 1500),
        // How long a badge outlives the membership at most (VIP applied the change; Chat has no
        // Events inbox): the convergence bound. A "no" is re-asked after denyTtlMs, a failure after
        // unavailableTtlMs.
        ttlMs: int(process.env.CHAT_VIP_BADGE_TTL_MS, 60_000),
        denyTtlMs: int(process.env.CHAT_VIP_BADGE_DENY_TTL_MS, 30_000),
        unavailableTtlMs: int(process.env.CHAT_VIP_BADGE_UNAVAILABLE_TTL_MS, 5_000),
    },

    // A person's chat preferences: the OpenVibe.Network user module chat.preferences, which Chat owns
    // (server/prefs/). Read and written with Chat's service token (grants network.modules.read and
    // network.modules.write on chat.preferences, audience openvibe.network). Cached per person for
    // ttlMs: Chat's own writes update the cache at once, a change made through Network directly shows
    // at once when its network.module.updated reaches the Events consumer (prefs.handleEvent()), and
    // within ttlMs without it.
    prefs: {
        enabled: bool(process.env.CHAT_PREFS_ENABLED, true),
        ttlMs: int(process.env.CHAT_PREFS_TTL_MS, 60_000),
        timeoutMs: int(process.env.CHAT_PREFS_TIMEOUT_MS, 3000),
        maxEntries: int(process.env.CHAT_PREFS_CACHE_MAX, 5000),
    },

    // OpenVibe.Events — the SDK outbox relays only with EVENTS_URL and the OAuth client secret.
    events: {
        url: strip(process.env.EVENTS_URL || ''),
        intervalMs: int(process.env.EVENTS_RELAY_INTERVAL_MS, 5000),
        // The consumer (server/events/consumer.js): POST /internal/events, deliveries of Chat's
        // subscriptions (live.release.deployed, network.module.updated), signature v2 under
        // CHAT_EVENTS_SECRET (comma-separated for rotation; each 32+ characters, the first is the one
        // handed to Events). Unset = the route answers 503 and no subscription is made.
        secrets: String(process.env.CHAT_EVENTS_SECRET || '').split(',').map((s) => s.trim()).filter((s) => s.length >= 32),
        // Create the subscriptions at boot when missing (idempotent; an existing one, even disabled,
        // is left as it is). Needs EVENTS_URL, the secret, OV_OAUTH_CLIENT_SECRET and the Network
        // grant chat events.subscription.manage on openvibe.events.
        subscribe: bool(process.env.CHAT_EVENTS_SUBSCRIBE, true),
        // Where Events delivers. Default http://127.0.0.1:<PORT>/internal/events.
        endpoint: strip(process.env.CHAT_EVENTS_ENDPOINT || ''),
        // The lines of every platform OpenRestream reads (server/chat/openre-lines.js): off by default. On, boot
        // also subscribes to openre.session.* and openre.chat.*, and each line goes the way a line from Live's relay goes.
        openreLines: bool(process.env.CHAT_OPENRE_LINES, false),
        // One person, known everywhere (server/chat/linked-people.js): off by default. On, with the lines of OpenRestream on
        // too, a line from a Twitch, Kick or YouTube account its person linked and shows in chats shows as that person.
        linkedPeople: bool(process.env.CHAT_LINKED_PEOPLE, false),
    },

    // OpenRestream (openre.stream): One chat everywhere (server/chat/one-chat-out.js). Off by default; it works only with
    // CHAT_OPENRE_LINES on too (the session events name each stream's slot), and only for a streamer who switched it on.
    openre: {
        url: strip(process.env.OV_OPENRE_INTERNAL_URL || 'http://127.0.0.1:4500'),
        chatOut: bool(process.env.CHAT_OPENRE_OUT, false),
    },

    // Voice/video calls (server/calls/): Live's call server, moved. Off until the calls cutover
    // (docs/calls-cutover.md): Chat's chat sockets and openvibe.chat's /api/ are already public,
    // so while calls are Live's this keeps /api/streams/voice-channels…, /api/streams/:id/call and
    // /ws/call unanswered here (404 / refused) and /internal/calls/* answering 409, and Chat never
    // pushes a voice-channel list or a call invite of its own. A direct call nobody answers is
    // missed after ringTimeoutMs (the callee's browser gives up after 30 s by itself).
    calls: {
        enabled: bool(process.env.CHAT_CALLS, false),
        ringTimeoutMs: int(process.env.CALL_RING_TIMEOUT_MS, 45_000),
    },

    // Public chat archive pages (server/archive/pages.js, plan-public-chat-1218 piece 2):
    // ON by default since the settings opt-out write path exists (POST /settings/archive-visibility):
    // the pages promise that control, and it is there. CHAT_ARCHIVE_PAGES=0 turns the archive off again.
    // CHAT_ARCHIVE_PAGES=staff is the look before it opens: /logs works for signed-in staff only, everybody else gets the
    // ordinary not-found page, and no sitemap, robots line, API or link names it.
    archivePages: {
        enabled: bool(process.env.CHAT_ARCHIVE_PAGES === 'staff' ? '0' : process.env.CHAT_ARCHIVE_PAGES, true),
        staffOnly: process.env.CHAT_ARCHIVE_PAGES === 'staff',
    },
    // "Your lines in the log" (/logs/mine, server/archive/mine.js): a relayed name proves itself with a claim code and
    // takes its own lines out. ON by default since 2026-12-23, like the log itself. CHAT_LOGS_MINE=0 leaves it to signed-in
    // staff: for everybody else there is no such page and no link to it.
    // CHAT_LOGS_MINE_OFF=1 lets a proven name switch the log off for its new lines too; off by default (only signed-in
    // staff see the switch, and a name whose log is already off can still switch it back on).
    // CHAT_LOGS_MINE_ROOMS=1 lets the owner of a channel on an outside platform prove it with a room code and take the
    // whole channel out of the public log; off by default (staff only, and a channel already out can be put back). The same
    // setting lists a signed-in streamer's own OpenVibe.Live channel there, no code needed.
    logsMine: { open: bool(process.env.CHAT_LOGS_MINE, true), logOff: bool(process.env.CHAT_LOGS_MINE_OFF, false), rooms: bool(process.env.CHAT_LOGS_MINE_ROOMS, false) },
    // "Where this line came from" on a line's page (/logs/m/:ref): the site, the room, the time to the second, the id it was
    // copied from, "we never edit a line", covered words, and "taken out" for a line that was public and was removed. Off by
    // default: CHAT_LOGS_ORIGIN=1 shows it to everybody; off, signed-in staff see it and the page is as before for the rest.
    logsOrigin: { open: bool(process.env.CHAT_LOGS_ORIGIN, false) },

    // Custom emotes (Live's /api/emotes moved here, plan T3 step 1). Uploaded image bytes go to
    // OpenVibe.Media (media, below); the limits and provider cache TTLs are Live's own values.
    emotes: {
        serverEmojiEnabled: bool(process.env.CHAT_SERVER_EMOJI_ENABLED, true),
        maxSizeKb: int(process.env.MAX_EMOTE_SIZE_KB, 2048),
        maxPerUser: int(process.env.MAX_EMOTES_PER_USER, 30),
        maxPerChannel: int(process.env.MAX_EMOTES_PER_CHANNEL, 30),
        maxPerUploaderPerChannel: int(process.env.MAX_EMOTES_PER_UPLOADER_PER_CHANNEL, 30),
        ffzCacheTtl: int(process.env.FFZ_CACHE_TTL, 3600),
        bttvCacheTtl: int(process.env.BTTV_CACHE_TTL, 3600),
        sevenTvCacheTtl: int(process.env.SEVENTV_CACHE_TTL, 3600),
    },

    // OpenVibe.Media — where emote image bytes live now (Media API v2 objects, namespace `chat`).
    // Chat's own service token (client `chat`) needs media.object.upload and media.object.delete.
    media: {
        baseUrl: strip(process.env.OV_MEDIA_INTERNAL_URL || 'http://127.0.0.1:4100'),
        publicOrigin: strip(process.env.OV_MEDIA_PUBLIC_URL || 'https://openvibe.media'),
        scope: 'media.object.upload media.object.delete',
        // A public server's pages also open chat:server:<slug> (the whole-server audience). Off by default: only a
        // Media that keeps chat:server opens in their own audience rollup (OpenVibe.Media #763) may receive them;
        // an older Media would add every such open to the site totals and milestones a second time, beside the
        // page's room open. Turn on (CHAT_VIEWS_SERVER_OPENS=1) once that Media is live.
        serverOpens: bool(process.env.CHAT_VIEWS_SERVER_OPENS, false),
    },

    // OpenVibe.AI — the chat-AI summaries (decision 5, plan T3 step 2). Chat runs Live's chat-ai job
    // itself and calls AI with its OWN service token (client `chat`, audience openvibe.ai, network
    // grants ai.run.create/ai.run.read on namespace chat.*). `enabled` is the job's switch: off in
    // development and the test harness, on in production through CHAT_AI_ENABLED=1 (its other jobs
    // are gated the same way — EVENTS_URL).
    ai: {
        enabled: bool(process.env.CHAT_AI_ENABLED, false),
        internalUrl: strip(process.env.OV_AI_INTERNAL_URL || 'http://127.0.0.1:4700'),
        scope: 'ai.run.create ai.run.read ai.credential.manage',
        waitMs: Math.max(0, int(process.env.CHAT_AI_WAIT_MS, 60000)),
        tickMs: Math.max(1000, int(process.env.CHAT_AI_TICK_MS, 45000)),
        // A room's AI members (server/rooms/ai-members.js): on unless CHAT_AI_MEMBERS=0, independent of the insight job
        // above (CHAT_AI_ENABLED); each room answers at most this many times a UTC day.
        members: process.env.CHAT_AI_MEMBERS !== '0',
        memberRepliesPerDay: Math.max(1, int(process.env.CHAT_AI_MEMBER_REPLIES_PER_DAY, 100)),
        // Tools an AI member may use (server/rooms/ai-tools.js) through OpenVibe.AI's chat.member.turn: on unless
        // CHAT_AI_MEMBER_TOOLS=0. Search goes to OpenVibe.Search's Search Fabric (network and web scopes); Chat's
        // service token holds search.query.delegate for the web scope and names the person in X-OV-Subject.
        memberTools: process.env.CHAT_AI_MEMBER_TOOLS !== '0',
        searchUrl: strip(process.env.CHAT_SEARCH_URL || 'https://search.openvibe.network'),
        // read_page goes to OpenVibe.Tools' public run API (its `read` tool).
        toolsUrl: strip(process.env.CHAT_TOOLS_URL || 'https://openvibe.tools'),
        // Vibe, OpenVibe's assistant (server/rooms/vibe.js): on unless CHAT_VIBE=0 (it also needs AI members on); a person
        // gets this many answers a UTC day across all their Vibe chats.
        vibe: process.env.CHAT_VIBE !== '0',
        // C3 editable Vibe canvases (versioned Chat artifacts); site owner opt-in.
        vibeCanvas: bool(process.env.CHAT_VIBE_CANVAS_ENABLED, false),
        // C3's explicit "do it for me" task modes (Actor-backed Research, Agent and Code); site owner opt-in.
        vibeDoIt: bool(process.env.CHAT_VIBE_DO_IT_ENABLED, false),
        // C3 web search in Vibe's composer (the existing Search Fabric tool and cited results); owner enables it explicitly.
        vibeWebSearch: bool(process.env.CHAT_VIBE_WEB_SEARCH_ENABLED, false),
        vibeRepliesPerDay: Math.max(1, int(process.env.CHAT_VIBE_REPLIES_PER_DAY, 100)),
        // Vibe by voice (server/chat/internal-vibe.js): the most words a spoken answer may have, enforced on the answer
        // itself rather than trusted to the prompt, its closing notice counted in them, and within the 2000 characters Bot
        // speaks; the whole answer stays in the person's Vibe chat. 0 (the default) =
        // no word cap, only the 4000-character contract limit. Between 20 and 400 when set.
        vibeVoiceMaxWords: ((n) => (n > 0 ? Math.min(400, Math.max(20, n)) : 0))(int(process.env.CHAT_VIBE_VOICE_MAX_WORDS, 0)),
        // A person's own Vibe chat (server/rooms/vibe-length.js): the most words Vibe's answer there may have, as it
        // streams, when it is posted or stopped, and each model's in a comparison, enforced on the answer itself, its
        // closing notice counted in them. Separate from a room's AI members and from the spoken answer's cap. 0 (the
        // default) = no word cap, only the 8000 characters an answer is held to. Between 20 and 1500 when set.
        vibeChatMaxWords: ((n) => (n > 0 ? Math.min(1500, Math.max(20, n)) : 0))(int(process.env.CHAT_VIBE_CHAT_MAX_WORDS, 0)),
        // A room's AI members (server/rooms/ai-members.js, not a person's own Vibe chat): the most words an answer posted
        // in a room may have, enforced on the answer itself rather than trusted to the prompt's "a few sentences" and
        // max_tokens, its closing notice counted in them. 0 (the default) = no word cap, only the 2000 characters an
        // answer is held to. Between 20 and 400 when set.
        memberMaxWords: ((n) => (n > 0 ? Math.min(400, Math.max(20, n)) : 0))(int(process.env.CHAT_AI_MEMBER_MAX_WORDS, 0)),
    },
    bench: {
        url: strip(process.env.OV_BENCH_URL || 'https://bench.openvibe.services'),
        audience: 'openvibe.bench',
        scope: 'bench.round.create bench.judgement.cast',
    },
    exchange: { internalUrl: strip(process.env.OV_EXCHANGE_INTERNAL_URL || 'http://127.0.0.1:5150') },
    community: {
        internalUrl: strip(process.env.OV_COMMUNITY_INTERNAL_URL || 'http://127.0.0.1:4200'),
        publicUrl: strip(process.env.OV_COMMUNITY_URL || 'https://openvibe.community'),
        timeoutMs: Math.max(1000, int(process.env.CHAT_COMMUNITY_TIMEOUT_MS, 5000)),
    },

    // The chat apps (Telegram, Discord, Slack): your OpenVibe agent in each of them (the agent plan of
    // 2026-10-30, stage A4). Each app is OFF until its own token and its own secret are here: the owner's
    // settings (the same way AI's provider keys and Watch's secrets are configured). An app without its
    // token answers nothing and its webhook is never set.
    chatApps: {
        telegram: {
            botToken: process.env.CHAT_TELEGRAM_BOT_TOKEN || '',
            // The secret token setWebhook's secret_token made (Telegram sends it in
            // X-Telegram-Bot-Api-Secret-Token; it is checked before a delivery is read).
            secretToken: process.env.CHAT_TELEGRAM_SECRET_TOKEN || '',
            username: process.env.CHAT_TELEGRAM_USERNAME || '',
        },
        discord: {
            botToken: process.env.CHAT_DISCORD_BOT_TOKEN || '',
            // The application's public key (64 hex characters), the one Discord signs its interactions with.
            publicKey: process.env.CHAT_DISCORD_PUBLIC_KEY || '',
            applicationId: process.env.CHAT_DISCORD_APPLICATION_ID || '',
        },
        slack: {
            botToken: process.env.CHAT_SLACK_BOT_TOKEN || '',
            teamId: process.env.CHAT_SLACK_TEAM_ID || '',
            // The app's signing secret (Slack signs each delivery with it).
            signingSecret: process.env.CHAT_SLACK_SIGNING_SECRET || '',
        },
        // The secret the buttons are signed with (the app's own, never the app's token).
        callbackSecret: process.env.CHAT_APPS_CALLBACK_SECRET || '',
        // Where a person confirms a link (the Network's page; the person is signed in there).
        linkUrl: strip(process.env.CHAT_LINK_CONFIRM_URL || 'https://openvibe.network/chat-apps/link'),
        // How long a link token and a button live.
        linkTtlMs: Math.min(600_000, Math.max(60_000, int(process.env.CHAT_LINK_TTL_MS, 10 * 60 * 1000))),
        callbackTtlMs: Math.max(60_000, int(process.env.CHAT_CALLBACK_TTL_MS, 30 * 60 * 1000)),
        // A group's own rate: how many answers an hour its members get.
        ratePerHour: Math.max(1, int(process.env.CHAT_APPS_RATE_PER_HOUR, 20)),
        // A group's own rate: how many answers an hour one member gets.
        perUserRatePerHour: Math.max(1, int(process.env.CHAT_APPS_PER_USER_RATE_PER_HOUR, 10)),
    },

    // Channel sound clips live on disk. At cutover this is Live's sounds directory: stored rows
    // hold absolute paths into it, and Live's donation alerts read the alert sounds from there.
    sounds: {
        path: process.env.SOUNDS_PATH || './data/sounds',
        maxSizeKb: int(process.env.MAX_SOUND_SIZE_KB, 2048),
        defaultMaxSeconds: int(process.env.SOUND_DEFAULT_MAX_SECONDS, 10),
        maxPerChannel: int(process.env.MAX_SOUNDS_PER_CHANNEL, 150),
        maxPerUploaderPerChannel: int(process.env.MAX_SOUNDS_PER_UPLOADER_PER_CHANNEL, 10),
    },
    // Where Chat keeps its own caches (101soundboards clips, TTS preview clips).
    cacheDir: process.env.CHAT_CACHE_DIR || path.join('data', 'cache'),
    // What Chat keeps for good on its own disk (the voices' samples): DATA_DIR, else systemd's StateDirectory.
    dataDir: process.env.DATA_DIR || process.env.STATE_DIRECTORY || 'data',
};
