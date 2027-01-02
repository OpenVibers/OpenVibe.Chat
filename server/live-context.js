/**
 * OpenVibe.Chat — the ONE adapter to OpenVibe.Live.
 *
 * Every piece of data Chat does not own (accounts and roles, streams and live state, channels,
 * channel moderation policy, bans and IP rules, follows, cosmetics and tags, site settings,
 * anon numbers) and every side effect chat triggers in Live (coins, AI viewers, arena, media
 * queue, hardware, Bench votes, pastes, translation, PowerChat, notifications, viewer counts, IP log) goes
 * through this module. Nothing else in Chat talks to Live.
 *
 * Transport: Live's internal endpoints, service token from OpenVibe.Network for audience
 * openvibe.live —
 *     GET/POST /internal/chat-context/*   capability live.chat_context.read
 *     POST     /internal/chat-effects/*   capability live.chat_effects.write
 *
 * Plain chat lines do not wait on a network call. New structured mentions make one
 * bounded Network attestation (references.js); message text stays here. Reads use
 *   - SQLite projections (ctx_users, ctx_streams, ctx_managed_streams, ctx_channels), kept
 *     complete by paged syncs and fetched on a miss, so history SQL can join them; and
 *   - in-memory caches with a TTL that serve a stale value while refreshing in the background
 *     (channel policy, bans, follows, decor, IP approvals, settings, anon numbers).
 * warm() — awaited when a socket connects or joins a room — fills everything that socket's
 * messages will read. Explicit invalidation: invalidateUser/invalidateChannel/invalidateBans,
 * called after Chat's own effects and when Live pushes a change over the bridge.
 *
 * ── Interface ───────────────────────────────────────────────────────────────────────────────
 * lifecycle      start(), stop(), sync()                         (sync = one full projection pass)
 * identity       authenticate(token) → user|null                 (cached per token ≤60s)
 *                upsertUser(row), invalidateUser(id), subjectFor(id)
 * users          getUserById, getUserByUsername, getUserByDisplayName (sync, projection)
 *                ensureUsers(ids), ensureUserByUsername(name)    (async, fetch misses)
 * streams        getStreamById, latestStreamIdForUser, getLiveStreamsByUserId, liveElsewhere(uid) (Twitch, Kick, YouTube),
 *                getStreamsByUserId, getManagedStreamsByUserId   (sync) · ensureStream(id),
 *                refreshStream(id) (a fresh read past the cache)
 * channels       getChannelById, getChannelByUserId (sync) · ensureChannelForUser(uid),
 *                createChannel(uid) (effect)
 * policy         getChannelModerationSettings(channelId), isChannelModerator(uid, channelId),
 *                channelLanguage(channelUserId), getChannelAlertSoundsByUser(uid) · invalidateChannel,
 *                reloadPolicy(channelId) (a fresh read after a write), onChannelSettings(fn)
 *                (fn(channelId, settings) whenever a channel's settings are read anew)
 * bans           isUserBanned(uid, streamId), getIpBan(ip, streamId), isIpBanned(ip, streamId)
 * follows        isFollowing(followerId, streamerId)
 * subscriptions  isSubscriber(uid, streamerId), subscriberState(…) → true | false | null (unknown),
 *                ensureSubscriber(…) (sub-only chat; Live's active channel subscriptions)
 * approvals      isIpApproved(channelId, ip), approveIp(channelId, ip, by, source) (effect)
 * decor          getCosmeticProfile(uid), getTagProfile(uid), ensureDecor(ids), cachedCosmetic(uid)
 * settings       getSetting(key), ensureSettings(), setSettings(map, actor) (effect)
 * anon           resolveAnon(ip) → { num, first_seen }, getAnonFirstSeen(ip), anonFirstSeenByNum(num)
 * warm-up        warm({ user, streamId, channelUserId, ip })
 * effects        effects.* — see the list at the bottom of this file
 */
'use strict';

const crypto = require('crypto');
const net = require('net');
const config = require('./config');
const db = require('./db/database');
const serviceAuth = require('./net/service-auth');

const SCOPE_READ = 'live.chat_context.read';
const SCOPE_WRITE = 'live.chat_effects.write';

const TTL = {
    auth: 60_000,
    authNegative: 10_000,
    policy: 15_000,
    follows: 60_000,
    decor: 60_000,
    approval: 60_000,
    settings: 30_000,
    bans: 10_000,
    streamRow: 30_000,
    subs: 60_000,
};
// A subscription answer older than this is not used at all (sub-only fails closed while Live is away).
const SUB_MAX_STALE_MS = 10 * 60_000;
const WARM_TIMEOUT_MS = 2500;
const PAGE = 1000;

// Arena commands are Live's (server/arena/arena-chat.js); Chat only routes them there.
const ARENA_COMMANDS = ['!hype', '!beef', '!arena'];

// Channel moderation defaults — Live's getChannelModerationSettings() fallback row, verbatim.
function defaultModerationSettings(channelId) {
    return {
        channel_id: channelId,
        slow_mode_seconds: 0,
        followers_only: 0,
        emote_only: 0,
        allow_anonymous: 1,
        links_allowed: 1,
        gifs_enabled: 1,
        account_age_gate_hours: 0,
        caps_percentage_limit: 0,
        aggressive_filter: 0,
        max_message_length: 500,
        tts_max_length: 1000,   // a whole message is read aloud (2026-12-03; migration 0088)
        automod_off: 0,
        slur_filter_enabled: 0,
        slur_filter_use_builtin: 1,
        slur_filter_terms: '',
        slur_filter_regexes: '',
        slur_filter_nudge_message: '',
        slur_filter_disabled_categories: '[]',
        ip_approval_mode: 0,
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
        mods_can_edit_about: 0,
        emote_scale: 100,
        emote_size_min: 50,
        emote_size_max: 200,
        sounds_mods_only: 0,
        sound_min_speed: 0.5,
        sound_max_speed: 3.0,
        sound_min_pitch_cents: -1200,
        sound_max_pitch_cents: 1200,
        sub_only: 0,
        help_notice_enabled: 1,   // the owner hears it when somebody in the chat may need help (server/chat/help-notice.js)
        reader_translation: 0,    // a model translates the chat for each reader (server/chat/reader-translate.js)
    };
}

// ── Transport ────────────────────────────────────────────────────────────────────────────────

let _fetch = (...a) => globalThis.fetch(...a);
// lastSyncAt: the last sync pass, whatever its outcome. lastSuccessAt: the last pass in which every
// projection it ran came back from Live (what /ready judges freshness by).
const stats = { reads: 0, effects: 0, failures: 0, lastError: null, lastSyncAt: null, lastSuccessAt: null };

class LiveError extends Error {
    constructor(status, message, body) { super(message); this.status = status; this.body = body; }
}

async function call(method, path, body, scope, retried = false) {
    const url = `${config.live.internalUrl}${path}`;
    let res;
    try {
        res = await _fetch(url, {
            method,
            headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(await serviceAuth.headers(config.live.audience, scope)) },
            body: body !== undefined ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(config.live.requestTimeoutMs),
        });
    } catch (err) {
        stats.failures++; stats.lastError = err.message;
        throw new LiveError(0, `Live unreachable: ${err.message}`);
    }
    if (res.status === 401 && !retried) { serviceAuth.invalidate(config.live.audience, scope); return await call(method, path, body, scope, true); }
    if (res.status === 304) return { notModified: true };
    const data = await res.json().catch(() => null);
    if (!res.ok) {
        stats.failures++; stats.lastError = `${res.status} ${path}`;
        throw new LiveError(res.status, (data && (data.error || data.detail)) || `Live ${res.status}`, data);
    }
    return data;
}
const read = async (path, body) => { stats.reads++; return await call(body === undefined ? 'GET' : 'POST', `/internal/chat-context${path}`, body, SCOPE_READ); };
const effect = async (name, body) => { stats.effects++; return await call('POST', `/internal/chat-effects/${name}`, body || {}, SCOPE_WRITE); };
/** Fire-and-forget effect: logged, never thrown. */
function fire(name, body) { effect(name, body).catch((err) => console.warn(`[LiveContext] ${name}: ${err.message}`)); }

// The channel's chat TTS on its robot's speaker (12-02, the owner: "i also plugged in a usb speaker. make it so tts gets
// read outloud off that … the speech should come from openvibe.live site since users equip their voices"): each clip as
// it plays to the room goes to Live, which sends it to the robot the channel is bound to (Live's
// /internal/chat-effects/robot-speech, Bot's POST /robots/:id/speech). A channel whose answer was no (no robot, no
// speaker, not the owner's robot) is not asked again for two minutes, an offline robot for twenty seconds, so most
// channels send nothing. Never throws, never awaited by the room. `{ skip: true }` (a Mod's /skiptts or /cleartts)
// stops the clip on the robot as well.
const ROBOT_SPEECH_MAX_B64 = 700 * 1024;
const robotSpeechQuiet = new Map();   // channel owner id → until when its clips stay here
function robotSpeech(channelUserId, frame) {
    const owner = Number(channelUserId);
    const until = robotSpeechQuiet.get(owner);
    if (!owner || !frame || (until && until > Date.now())) return Promise.resolve(null);
    if (frame.skip === true) {
        return effect('robot-speech', { streamer_user_id: owner, skip: true })
            .catch((err) => { console.warn(`[LiveContext] robot-speech skip: ${err.message}`); return null; });
    }
    if (typeof frame.audio !== 'string' || !frame.audio || frame.audio.length > ROBOT_SPEECH_MAX_B64) return Promise.resolve(null);
    return effect('robot-speech', {
        streamer_user_id: owner, audio: frame.audio, mime: frame.mimeType || 'audio/mpeg', text: String(frame.message || '').slice(0, 200),
        username: frame.username || null, tts_key: frame.ttsKey || null,
    }).then((r) => {
        if (r && r.ok === false) {
            const brief = r.reason === 'robot_unavailable' || r.reason === 'bot.device_offline';
            robotSpeechQuiet.set(owner, Date.now() + (brief ? 20 * 1000 : 2 * 60 * 1000));
            if (robotSpeechQuiet.size > 5000) robotSpeechQuiet.delete(robotSpeechQuiet.keys().next().value);
        } else robotSpeechQuiet.delete(owner);
        return r;
    }).catch((err) => { console.warn(`[LiveContext] robot-speech: ${err.message}`); return null; });
}

// ── TTL cache with stale-while-revalidate ─────────────────────────────────────────────────────

class Swr {
    constructor(ttl, loader, { max = 20000 } = {}) { this.ttl = ttl; this.loader = loader; this.max = max; this.map = new Map(); this.inflight = new Map(); this.gen = new Map(); }
    version(key) { return this.gen.get(key) || 0; }
    /** The cached value (possibly stale; a stale one triggers a background refresh), or undefined. */
    peek(key) {
        const hit = this.map.get(key);
        if (!hit) { this.refresh(key).catch(() => {}); return undefined; }
        if (Date.now() - hit.at > this.ttl) this.refresh(key).catch(() => {});
        return hit.value;
    }
    /** Resolves once a fresh value is cached (or the load failed — then the old value stays). */
    async ensure(key) {
        const hit = this.map.get(key);
        if (hit && Date.now() - hit.at <= this.ttl) return hit.value;
        try { return await this.refresh(key); } catch { return hit ? hit.value : undefined; }
    }
    refresh(key) {
        if (this.inflight.has(key)) return this.inflight.get(key);
        const version = this.version(key);
        const p = Promise.resolve().then(() => this.loader(key)).then((value) => {
            // A delete/invalidate/announcement while this read was in flight wins; never cache its old answer.
            if (this.version(key) === version) this.set(key, value);
            return this.map.has(key) ? this.map.get(key).value : value;
        }).finally(() => { if (this.inflight.get(key) === p) this.inflight.delete(key); });
        this.inflight.set(key, p);
        return p;
    }
    set(key, value) {
        this.map.set(key, { value, at: Date.now() });
        if (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
    }
    /** Drop the value and any in-flight answer that started before this. */
    drop(key) {
        this.map.delete(key);
        this.gen.set(key, this.version(key) + 1);
        this.inflight.delete(key);
    }
    /** Mark stale and reload in the background; the old value keeps answering until then (no gap). */
    invalidate(key) {
        const hit = this.map.get(key);
        this.gen.set(key, this.version(key) + 1);
        this.inflight.delete(key);
        if (!hit) return;
        hit.at = 0;
        this.refresh(key).catch(() => {});
    }
    delete(key) { this.drop(key); }
    clear() { for (const key of new Set([...this.map.keys(), ...this.inflight.keys()])) this.drop(key); this.map.clear(); }
}

// ── Projections (SQLite) ────────────────────────────────────────────────────────────────────

const USER_COLS = ['id', 'username', 'display_name', 'avatar_url', 'profile_color', 'role', 'is_banned', 'ban_reason', 'is_owner', 'created_at', 'subject_id', 'identity_revision'];
const STREAM_COLS = ['id', 'user_id', 'channel_id', 'managed_stream_id', 'broadcast_id', 'title', 'is_live', 'started_at', 'ended_at', 'created_at', 'unlisted', 'archive_public'];
const MS_COLS = ['id', 'user_id', 'slug', 'title', 'sort_order', 'created_at', 'unlisted'];

/**
 * SQL that is true when a stream may be shown in public lists (migration 0130). `s` is the ctx_streams alias, `ms` the
 * ctx_managed_streams alias LEFT JOINed on s.managed_stream_id (or null). Unlisted when the stream's own row says so
 * or its slot does now (a slot switched to unlisted hides its streams at the next slot sync, before their own rows are
 * read again). A missing value (a row copied before the column, an older Live) is listed.
 */
function listedSql(s = 's', ms = 'ms') {
    // `<> 1`, not `= 0`: the planner reads an equality on an expression as rare and gave Global's page a full sort
    // (test/history-latency.test.js); the two mean the same for 1, 0 and NULL.
    return `COALESCE(${s}.unlisted, 0) <> 1${ms ? ` AND COALESCE(${ms}.unlisted, 0) <> 1` : ''}`;
}
const CHANNEL_COLS = ['id', 'user_id', 'title', 'emote_sources'];

// The emote source switches Live keeps on the channels row (emote_sources JSON), every key defaulting
// to true: Live's /api/emotes/sources answers exactly this shape.
const EMOTE_SOURCE_KEYS = ['defaults', 'custom', 'ffz', 'bttv', '7tv'];
function emoteSources(raw) {
    let sources = raw;
    if (typeof raw === 'string') { try { sources = JSON.parse(raw || '{}'); } catch { sources = {}; } }
    if (!sources || typeof sources !== 'object') sources = {};
    const out = {};
    for (const key of EMOTE_SOURCE_KEYS) out[key] = sources[key] === undefined ? true : sources[key] !== false;
    return out;
}

async function upsertRows(table, cols, rows) {
    if (!rows || !rows.length) return 0;
    // One monotonic guard for the handle/display_name/identity_revision triple: a strictly newer
    // revision replaces the pair, initial subject linking adopts the first linked pair whole, and
    // a linked user's handle never moves on an unversioned background response. The same guard
    // drives all three columns so the pair can never be split, and an older unversioned snapshot
    // or equal-revision snapshot can never roll a newer pair back.
    const pairGuard = `((excluded.identity_revision IS NOT NULL
            AND (ctx_users.identity_revision IS NULL OR excluded.identity_revision > ctx_users.identity_revision))
        OR (ctx_users.identity_revision IS NULL AND excluded.identity_revision IS NULL
            AND excluded.display_name IS NOT NULL AND excluded.display_name <> ''
            AND ctx_users.subject_id IS NULL AND excluded.subject_id IS NOT NULL))`;
    // At the same or missing revision, only an exact handle-equal (missing) stored label on a linked
    // account may be repaired by a genuinely different incoming label for the same subject and
    // username (02:17 / 05:37); a chosen label like Tessy is never replaced by a flattened tessy.
    // Subject-less local accounts (Live owns their names) keep their case/capitalization updates.
    const labelRepair = `(excluded.identity_revision IS NOT DISTINCT FROM ctx_users.identity_revision
        AND excluded.display_name IS NOT NULL AND excluded.display_name <> ''
        AND excluded.username = ctx_users.username
        AND (
            (ctx_users.subject_id IS NOT NULL AND ctx_users.subject_id = excluded.subject_id
                AND (ctx_users.display_name IS NULL OR ctx_users.display_name = ctx_users.username)
                AND excluded.display_name <> excluded.username)
            OR (ctx_users.subject_id IS NULL AND excluded.subject_id IS NULL
                AND (ctx_users.display_name IS NULL OR lower(ctx_users.display_name) = lower(ctx_users.username))
                AND excluded.display_name <> excluded.username)
        ))`;
    const updates = cols.filter(c => c !== 'id').map(c => {
        if (table === 'ctx_users') {
            if (c === 'subject_id') return 'subject_id = COALESCE(ctx_users.subject_id, excluded.subject_id)';
            if (c === 'display_name') {
                return `display_name = CASE WHEN ${pairGuard} THEN excluded.display_name
                    WHEN ${labelRepair} THEN excluded.display_name
                    ELSE ctx_users.display_name END`;
            }
            if (['username', 'identity_revision'].includes(c)) {
                return `${c} = CASE WHEN ${pairGuard} THEN excluded.${c} ELSE ctx_users.${c} END`;
            }
        }
        return `${c} = excluded.${c}`;
    });
    const sameSubject = table === 'ctx_users'
        ? ' WHERE ctx_users.subject_id IS NULL OR ctx_users.subject_id = excluded.subject_id' : '';
    const sql = `INSERT INTO ${table} (${cols.join(', ')}, synced_at) VALUES (${cols.map(() => '?').join(', ')}, ?)
        ON CONFLICT(id) DO UPDATE SET ${updates.join(', ')}, synced_at = excluded.synced_at${sameSubject}`;
    const st = db.getDb().prepare(sql);
    const now = Date.now();
    await db.tx(async () => {
        for (let r of rows) {
            if (!r || r.id == null) continue;
            if (table === 'ctx_users') {
                if (r.subject_id && !require('./chat/references').isSubject(r.subject_id)) continue;
                r = { ...r, identity_revision: nameRevision(r) };
                // Keep Live's real display name (relay chips and rosters show it);
                // the identity_revision CASE in the SQL above keeps the
                // username/display_name pair atomic against stale syncs.
                if (typeof r.display_name !== 'string' || !r.display_name.trim()) r = { ...r, display_name: r.username };
            } else if (table === 'ctx_streams') {
                // archive_public is NOT NULL: an older Live that omits the field (or a missing
                // value) leaves the stream unconfirmed (0), never a failed sync and never public.
                r = { ...r, archive_public: Number(r.archive_public) === 1 ? 1 : 0 };
            }
            await st.run(...cols.map((c) => (r[c] === undefined ? null : (typeof r[c] === 'boolean' ? (r[c] ? 1 : 0) : r[c]))), now);
        }
    });
    return rows.length;
}

function nameRevision(row) {
    const n = row.identity_revision;
    return row.subject_id && Number.isInteger(n) && n > 0 && n <= 2147483647 ? n : null;
}

/** Store a user as Live sent it (only the projection columns are kept). */
async function upsertUser(row) {
    if (!row || row.id == null) return;
    await upsertRows('ctx_users', USER_COLS, [row]);
}

const userSelect = 'SELECT * FROM ctx_users';
async function getUserById(id) { if (!id) return null; const u = await db.get(`${userSelect} WHERE id = ?`, [id]) || null; if (!u) ensureUsers([id]).catch(() => {}); return u; }
async function getUserByUsername(name) { return name ? (await db.get(`${userSelect} WHERE lower(username) = lower(?)`, [String(name)]) || null) : null; }
async function getUserBySubject(subject) { return subject ? (await db.get(`${userSelect} WHERE subject_id = ?`, [String(subject)]) || null) : null; }
async function getUserByDisplayName(name) { return name ? (await db.get(`${userSelect} WHERE lower(display_name) = lower(?)`, [String(name)]) || null) : null; }
async function subjectFor(userId) { return await db.subjectFor(userId); }

/** Fetch users the projection lacks. */
async function ensureUsers(ids) {
    const want = [...new Set((ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    const have = new Set((await db.all('SELECT id FROM ctx_users WHERE id = ANY(?)', [want])).map((r) => Number(r.id)));
    const missing = want.filter((id) => !have.has(id));
    if (!missing.length) return 0;
    const data = await read('/users/lookup', { ids: missing.slice(0, 500) });
    return await upsertRows('ctx_users', USER_COLS, data.users || []);
}
/** Refresh an existing projection on a Live user-change hint; a cached row is not a hit here. */
async function refreshUser(userId) {
    const id = Number(userId);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    const old = await db.get(`${userSelect} WHERE id = ?`, [id]);
    const data = await read('/users/lookup', { ids: [id] });
    const rows = data.users;
    if (!Array.isArray(rows) || rows.length !== 1 || Number(rows[0]?.id) !== id) return null;
    const row = rows[0];
    if (old?.subject_id && row.subject_id !== old.subject_id) return null;
    await upsertUser(row);
    const fresh = await db.get(`${userSelect} WHERE id = ?`, [id]);
    return fresh && (fresh.subject_id || null) === (row.subject_id || null) ? fresh : null;
}
/** One-time repair: compare existing subject-bound names with Live, with no inserts or history rewrites. */
async function reconcileUserNames({ apply = false } = {}) {
    const counts = { checked: 0, stale: 0, repaired: 0, unresolved: 0, concurrent: 0 };
    const subjectOk = require('./chat/references').isSubject;
    let after = 0;
    for (;;) {
        const locals = await db.all('SELECT id, subject_id, username, display_name, identity_revision FROM ctx_users WHERE id > ? AND subject_id IS NOT NULL ORDER BY id LIMIT 300', [after]);
        if (!locals.length) return counts;
        after = locals[locals.length - 1].id;
        const remote = await read('/users/lookup', { ids: locals.map(row => Number(row.id)) });
        if (!Array.isArray(remote?.users)) throw new Error('Invalid Live user lookup response');
        const byId = new Map();
        for (const row of remote.users) {
            const id = Number(row?.id);
            byId.set(id, byId.has(id) ? null : row);
        }
        for (const old of locals) {
            counts.checked++;
            const row = byId.get(Number(old.id));
            if (!row || !subjectOk(old.subject_id) || row.subject_id !== old.subject_id
                || typeof row.username !== 'string' || !/^[A-Za-z0-9_]{3,24}$/.test(row.username)) {
                counts.unresolved++;
                continue;
            }
            const shown = typeof row.display_name === 'string' && row.display_name.trim() ? row.display_name : row.username;
            const rev = nameRevision(row);
            if (old.identity_revision != null && (rev == null || rev <= Number(old.identity_revision))) {
                // Same verified subject (checked above) at the same revision: only a
                // flattened display label may be repaired, with the username unchanged
                // (02:17); anything else at this revision stays unresolved.
                const labelOnly = rev != null && rev === Number(old.identity_revision)
                    && row.username === old.username && shown !== old.display_name
                    && old.display_name === old.username && shown !== row.username;
                if (!labelOnly) {
                    if (row.username !== old.username || shown !== old.display_name) counts.unresolved++;
                    continue;
                }
            }
            if (rev == null && old.identity_revision == null) {
                // Both revisions missing (05:37): flattened/blank input never
                // replaces a real label; only a flattened/absent existing label
                // may take a real incoming one, username unchanged.
                // A REAL incoming label may instead take the whole pair atomically
                // (07:06): a mixed row (new handle, stranded old label) repairs to
                // the incoming pair instead of staying mixed forever.
                const storedFlattened = old.display_name == null || old.display_name === old.username;
                const labelOnly = row.username === old.username && storedFlattened && shown !== row.username;
                const pairRepair = !storedFlattened && shown !== row.username;
                if (!labelOnly && !pairRepair) {
                    if (row.username !== old.username || shown !== old.display_name) counts.unresolved++;
                    continue;
                }
            }
            if (row.username === old.username && shown === old.display_name && rev === old.identity_revision) continue;
            counts.stale++;
            if (!apply) continue;
            const updated = await db.run(`UPDATE ctx_users SET username = ?, display_name = ?, identity_revision = ?
                WHERE id = ? AND subject_id = ? AND username IS NOT DISTINCT FROM ? AND display_name IS NOT DISTINCT FROM ?
                  AND identity_revision IS NOT DISTINCT FROM ?`,
            [row.username, shown, rev, old.id, old.subject_id, old.username, old.display_name, old.identity_revision]);
            if (updated.changes === 1) counts.repaired++;
            else counts.concurrent++;
        }
    }
}
/** Look a user up by login (then display name) in the projection, asking Live on a miss. */
async function ensureUserByUsername(name) {
    const local = await getUserByUsername(name);
    if (local) return local;
    try {
        const data = await read('/users/lookup', { usernames: [String(name)] });
        await upsertRows('ctx_users', USER_COLS, data.users || []);
    } catch (err) { console.warn('[LiveContext] user lookup:', err.message); }
    return await getUserByUsername(name);
}

const STREAM_SELECT = `SELECT s.*, u.username, u.display_name, u.avatar_url, u.profile_color,
        u.subject_id AS channel_owner_subject,
        ms.slug AS managed_stream_slug, ms.title AS managed_stream_title
    FROM ctx_streams s
    LEFT JOIN ctx_users u ON s.user_id = u.id
    LEFT JOIN ctx_managed_streams ms ON s.managed_stream_id = ms.id`;

async function getStreamById(id) {
    const sid = parseInt(id, 10);
    if (!sid) return null;
    const row = await db.get(`${STREAM_SELECT} WHERE s.id = ?`, [sid]) || null;
    if (!row) ensureStream(sid).catch(() => {});
    return row;
}
const _streamFetch = new Swr(TTL.streamRow, async (sid) => {
    const data = await read(`/streams/${sid}`);
    if (data.stream) {
        await upsertRows('ctx_streams', STREAM_COLS, [data.stream]);
        if (data.owner) await upsertUser(data.owner);
        if (data.managed_stream) await upsertRows('ctx_managed_streams', MS_COLS, [data.managed_stream]);
        if (data.channel) await upsertRows('ctx_channels', CHANNEL_COLS, [data.channel]);
    } else {
        // Live no longer returns the row (missing/withdrawn): withdraw any cached archive confirmation.
        await db.run('UPDATE ctx_streams SET archive_public = 0 WHERE id = ?', [sid]).catch(() => {});
    }
    return !!data.stream;
});
/** Make sure a stream (and its owner, slot and channel) is in the projection. */
async function ensureStream(id) {
    const sid = parseInt(id, 10);
    if (!sid) return null;
    if (!await db.get('SELECT 1 FROM ctx_streams WHERE id = ?', [sid])) await _streamFetch.ensure(sid);
    return await db.get(`${STREAM_SELECT} WHERE s.id = ?`, [sid]) || null;
}
/**
 * Read one stream from Live now, past the cache (a call hook or an ownership check wants its live
 * state this moment, not up to 10 s old). Falls back to the projection when Live does not answer.
 */
async function refreshStream(id) {
    const sid = parseInt(id, 10);
    if (!sid) return null;
    try { await _streamFetch.refresh(sid); } catch (err) { console.warn(`[LiveContext] stream ${sid}: ${err.message}`); }
    return await db.get(`${STREAM_SELECT} WHERE s.id = ?`, [sid]) || null;
}
// Public presentation state only, in the producer's bounded batch size. No credentials or arbitrary URLs.
async function publicStreamStates(ids) {
    const wanted = [...new Set(ids.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))].slice(0, 120); // at most five public batches per Global read
    const batches = [];
    for (let i = 0; i < wanted.length; i += 24) batches.push(wanted.slice(i, i + 24));
    const out = new Map();
    await Promise.all(batches.map(async (batch) => {
        try {
            const response = await _fetch(`${config.live.internalUrl}/api/streams/states?ids=${batch.join(',')}`, {
                headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(1500),
            });
            if (!response.ok) return;
            const data = await response.json();
            for (const id of batch) {
                const st = data?.streams?.[id];
                if (!st || typeof st.live !== 'boolean') continue;
                const vod = Number(st.vod_id);
                out.set(id, { live: st.live, vod_id: !st.live && Number.isSafeInteger(vod) && vod > 0 ? vod : null, settled: st.settled === true });
            }
        } catch (_) { /* Unknown is not ended, and no negative answer is cached. */ }
    }));
    return out;
}

async function latestStreamIdForUser(userId) {
    if (!userId) return null;
    return (await db.get('SELECT id FROM ctx_streams WHERE user_id = ? ORDER BY id DESC LIMIT 1', [userId]))?.id || null;
}
async function getLiveStreamsByUserId(userId) {
    return await db.all(`${STREAM_SELECT} WHERE s.user_id = ? AND s.is_live = 1 ORDER BY s.started_at DESC, s.id DESC`, [userId]);
}
async function getStreamsByUserId(userId, limit = 50) {
    return await db.all(`${STREAM_SELECT} WHERE s.user_id = ? ORDER BY s.created_at DESC LIMIT ?`, [userId, limit]);
}
/** The live session on a channel slot (managed stream) right now, with the slot's slug, or null. */
async function liveStreamForSlot(managedStreamId) {
    if (!managedStreamId) return null;
    return await db.get(`SELECT s.id, ms.slug FROM ctx_streams s LEFT JOIN ctx_managed_streams ms ON ms.id = s.managed_stream_id
        WHERE s.managed_stream_id = ? AND s.is_live = 1 ORDER BY s.id DESC LIMIT 1`, [managedStreamId]) || null;
}
/**
 * Is a stream listed in the copy now (listedSql: its own row and its slot)? Read fresh on every call, so a slot switched to
 * unlisted counts from the next sync. A stream not in the copy is listed, like a row without the field, unless the caller
 * says otherwise (unknown: false, for a list that must not show a stream before Chat knows whether it is unlisted); a
 * failed read throws (never "listed" by error).
 */
async function isStreamListed(streamId, { unknown = true } = {}) {
    const sid = parseInt(streamId, 10);
    if (!sid) return unknown;
    const row = await db.get(`SELECT CASE WHEN ${listedSql('s', 'ms')} THEN 1 ELSE 0 END AS listed FROM ctx_streams s
        LEFT JOIN ctx_managed_streams ms ON ms.id = s.managed_stream_id WHERE s.id = ?`, [sid]);
    if (!row) return unknown;
    return Number(row.listed) === 1;
}
async function getManagedStreamsByUserId(userId) {
    return await db.all(`
        SELECT ms.*,
               (SELECT s.is_live FROM ctx_streams s WHERE s.managed_stream_id = ms.id AND s.is_live = 1 LIMIT 1) AS is_currently_live,
               (SELECT s.id FROM ctx_streams s WHERE s.managed_stream_id = ms.id AND s.is_live = 1 LIMIT 1) AS live_session_id,
               CASE WHEN COALESCE(ms.unlisted, 0) = 1 OR EXISTS (SELECT 1 FROM ctx_streams s WHERE s.managed_stream_id = ms.id AND s.is_live = 1
                   AND COALESCE(s.unlisted, 0) = 1) THEN 1 ELSE 0 END AS is_unlisted
        FROM ctx_managed_streams ms
        WHERE ms.user_id = ?
        ORDER BY ms.sort_order ASC, ms.created_at ASC`, [userId]);
}

async function getChannelById(id) { return id ? (await db.get('SELECT * FROM ctx_channels WHERE id = ?', [id]) || null) : null; }
async function getChannelByUserId(userId) { return userId ? (await db.get('SELECT * FROM ctx_channels WHERE user_id = ?', [userId]) || null) : null; }
/** The channel row of a user, asking Live when the projection lacks it (null = the user has none). */
async function ensureChannelForUser(userId) {
    const local = await getChannelByUserId(userId);
    if (local || !userId) return local;
    try {
        const data = await read(`/channels/by-user/${parseInt(userId, 10)}`);
        if (data.channel) await upsertRows('ctx_channels', CHANNEL_COLS, [data.channel]);
    } catch (err) { console.warn('[LiveContext] channel lookup:', err.message); }
    return await getChannelByUserId(userId);
}
/** Live's ensureChannel(userId): create the channel if the user has none (effect). */
async function createChannel(userId) {
    const data = await effect('ensure-channel', { user_id: userId });
    if (data.channel) await upsertRows('ctx_channels', CHANNEL_COLS, [data.channel]);
    return await getChannelByUserId(userId);
}

/** Write the channel's emote source switches (Live's channels.emote_sources) and refresh the cache. */
async function setChannelEmoteSources(userId, sources) {
    const clean = emoteSources(sources);
    await effect('channel-emote-sources', { user_id: userId, sources: clean });
    await db.run('UPDATE ctx_channels SET emote_sources = ? WHERE user_id = ?', [JSON.stringify(clean), Number(userId)]);
    return clean;
}

// ── Channel policy: language (Live), moderation settings, moderators, alert sounds (Chat) ────

// Everyone who wants to know when a channel's settings changed (the chat server announces a slow
// mode or sub-only mode the dashboard changed). Called with every fresh local read; the listener
// compares with what it last saw.
const _settingsListeners = new Set();
function onChannelSettings(fn) { _settingsListeners.add(fn); return () => _settingsListeners.delete(fn); }
function _emitSettings(channelId, settings) {
    for (const fn of _settingsListeners) {
        try { fn(Number(channelId), settings || defaultModerationSettings(channelId)); } catch (err) { console.warn('[LiveContext] channel settings listener:', err.message); }
    }
}

// Live's answer carries the channel projection and its language (the part Live still owns). The
// moderation settings and moderator ids are Chat's own rows now, read in place.
const _policy = new Swr(TTL.policy, async (channelId) => {
    const data = await read(`/channels/${channelId}/policy`);
    if (data.channel) await upsertRows('ctx_channels', CHANNEL_COLS, [data.channel]);
    // The moderation settings are Chat's own rows: a fresh channel read refreshes the listeners'
    // baseline (the chat server records what the room was last told; the first read announces nothing).
    _emitSettings(channelId, await getChannelModerationSettings(channelId));
    return { language: data.language || 'en' };
});
function _policyFor(channelId) { return channelId ? _policy.peek(Number(channelId)) : undefined; }
// Chat is the only writer of these tables (C-04 done): an indexed local row, no network, no cache.
async function getChannelModerationSettings(channelId) {
    return (channelId && await db.get('SELECT * FROM channel_moderation_settings WHERE channel_id = ?', [Number(channelId)])) || defaultModerationSettings(channelId);
}
async function isChannelModerator(userId, channelId) {
    return !!(userId && channelId && await db.get('SELECT 1 FROM channel_moderators WHERE user_id = ? AND channel_id = ?', [Number(userId), Number(channelId)]));
}
async function channelLanguage(channelUserId) {
    const ch = await getChannelByUserId(channelUserId);
    if (!ch) return 'en';
    const p = _policyFor(ch.id);
    return (p && p.language) || 'en';
}
async function getChannelAlertSoundsByUser(userId) {
    const ch = await getChannelByUserId(userId);
    if (!ch) return {};
    const s = await getChannelModerationSettings(ch.id);
    const pick = { donation_sound_url: s.donation_sound_url || null, donation_sound_mime: s.donation_sound_mime || null, goal_sound_url: s.goal_sound_url || null, goal_sound_mime: s.goal_sound_mime || null };
    return pick;
}
function ensurePolicy(channelId) { return channelId ? _policy.ensure(Number(channelId)) : Promise.resolve(); }
async function invalidateChannel(channelId) {
    if (!channelId) return;
    _policy.invalidate(Number(channelId));
    _emitSettings(channelId, await getChannelModerationSettings(channelId));
}
/**
 * A fresh policy read that starts after the call (Chat just had Live write a setting): a load already
 * in flight may have left before the write, so it is waited for and followed by another.
 */
function reloadPolicy(channelId) {
    const k = Number(channelId);
    if (!k) return Promise.resolve();
    const inflight = _policy.inflight.get(k);
    return (inflight ? inflight.catch(() => {}) : Promise.resolve()).then(() => _policy.refresh(k));
}

// ── Bans (Live's `bans`: user, IP and CIDR rows) ────────────────────────────────────────────

let _bans = { rows: [], version: null, at: 0, cidr: [] };
let _bansLoading = null;

// A ban ends at expires_at, read as a UTC instant: /timeout stores an ISO string ('…T…Z'), other
// writers SQLite's 'YYYY-MM-DD HH:MM:SS'. Live compares the TEXT with ov_now(), where
// 'T' sorts after ' ', so a 60-second timeout lasted until the end of that UTC day; Chat, which
// enforces chat bans, ends it on time (parity script, roadmap WS-I task 6). A value that is not a
// date keeps Live's TEXT comparison.
function sqliteNow() { return new Date().toISOString().replace('T', ' ').slice(0, 19); }
const BAN_END_RE = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?$/;
function banEndsAt(v) {
    const m = BAN_END_RE.exec(String(v).trim());
    return m ? Date.parse(`${m[1]}T${m[2]}${m[3] || 'Z'}`) : NaN;
}
function activeBan(r, nowMs) {
    if (r.expires_at == null) return true;
    const end = banEndsAt(r.expires_at);
    return Number.isFinite(end) ? end > nowMs : String(r.expires_at) > sqliteNow();
}

function _normalizeBanIp(ip) {
    let s = String(ip || '').trim();
    if (!s) return '';
    if (s === '::1') return '127.0.0.1';
    if (s.startsWith('::ffff:')) s = s.slice(7);
    return s;
}

async function refreshBans() {
    if (_bansLoading) return _bansLoading;
    _bansLoading = (async () => {
        try {
            const data = await read(`/bans${_bans.version ? `?version=${encodeURIComponent(_bans.version)}` : ''}`);
            if (data && !data.notModified && !data.unchanged) {
                const rows = data.bans || [];
                const cidr = [];
                for (const r of rows) {
                    if (!r.ip_address || !String(r.ip_address).includes('/')) continue;
                    const [addr, bitsStr] = String(r.ip_address).split('/');
                    const fam = net.isIP(addr), bits = parseInt(bitsStr, 10);
                    if (!fam || !Number.isFinite(bits)) continue;
                    const bl = new net.BlockList();
                    try { bl.addSubnet(addr, bits, fam === 6 ? 'ipv6' : 'ipv4'); } catch { continue; }
                    cidr.push({ bl, fam, row: r });
                }
                _bans = { rows, version: data.version || null, at: Date.now(), cidr };
            } else {
                _bans.at = Date.now();
            }
        } catch (err) {
            console.warn('[LiveContext] bans refresh:', err.message);
        } finally { _bansLoading = null; }
    })();
    return _bansLoading;
}
function _bansFresh() { if (Date.now() - _bans.at > TTL.bans) refreshBans().catch(() => {}); return _bans; }
// A fresh read that starts after the call: a load already in flight may have left before a ban
// was written, so it is waited for and followed by another.
async function invalidateBans() {
    const reload = async () => { _bans.version = null; _bans.at = 0; return await refreshBans(); };
    return _bansLoading ? _bansLoading.then(reload) : await reload();
}

function isUserBanned(userId, streamId) {
    if (!userId) return false;
    const now = Date.now();
    return _bansFresh().rows.some((r) => r.user_id != null && Number(r.user_id) === Number(userId)
        && (r.stream_id == null || Number(r.stream_id) === Number(streamId)) && activeBan(r, now));
}
/** The active site-wide (or this stream's) ban row for an IP, or null — Live's getIpBan(). */
function getIpBan(ip, streamId) {
    const norm = _normalizeBanIp(ip);
    if (!norm) return null;
    const now = Date.now();
    const b = _bansFresh();
    const exact = b.rows.find((r) => r.ip_address != null && (r.ip_address === String(ip) || r.ip_address === norm)
        && (r.stream_id == null || Number(r.stream_id) === Number(streamId)) && activeBan(r, now));
    if (exact) return exact;
    const fam = net.isIP(norm);
    if (!fam) return null;
    for (const e of b.cidr) {
        if (e.fam !== fam || !activeBan(e.row, now)) continue;
        if (e.row.stream_id !== null && e.row.stream_id !== undefined && e.row.stream_id !== streamId) continue;
        if (e.bl.check(norm, fam === 6 ? 'ipv6' : 'ipv4')) return e.row;
    }
    return null;
}
function isIpBanned(ip, streamId) { return !!getIpBan(ip, streamId); }

// ── Follows, IP approvals, decor ──────────────────────────────────────────────────────────────

const _follows = new Swr(TTL.follows, async (userId) => new Set(((await read(`/users/${userId}/follows`)).streamer_ids || []).map(Number)));
function isFollowing(followerId, streamerId) {
    const s = followerId ? _follows.peek(Number(followerId)) : undefined;
    return !!(s && s.has(Number(streamerId)));
}

// Sub-only chat: does this person hold an ACTIVE subscription to the streamer's channel (Live's
// subscriptions, GET /subscriber)? Network VIP does not count. Cached per (user, streamer) for a
// minute; an answer older than SUB_MAX_STALE_MS, or none yet, is unknown (null), which sub-only
// treats as "no": it fails closed when Live cannot be asked.
const subKey = (userId, streamerId) => `${Number(userId)}|${Number(streamerId)}`;
const _subs = new Swr(TTL.subs, async (key) => {
    const [userId, streamerId] = key.split('|');
    return !!(await read(`/subscriber?user_id=${userId}&streamer_id=${streamerId}`)).subscriber;
});
function subscriberState(userId, streamerId) {
    if (!userId || !streamerId) return false;
    const key = subKey(userId, streamerId);
    const hit = _subs.map.get(key);
    const age = hit ? Date.now() - hit.at : Infinity;
    if (age > TTL.subs) _subs.refresh(key).catch(() => {});
    return age > SUB_MAX_STALE_MS ? null : hit.value;
}
function isSubscriber(userId, streamerId) { return subscriberState(userId, streamerId) === true; }
/** Ask Live when the cached answer is missing or older than `maxAgeMs`; waits at most `timeoutMs`. → true | false | null */
async function ensureSubscriber(userId, streamerId, { maxAgeMs = TTL.subs, timeoutMs = 2000 } = {}) {
    if (!userId || !streamerId) return false;
    const key = subKey(userId, streamerId);
    const hit = _subs.map.get(key);
    if (hit && Date.now() - hit.at <= maxAgeMs) return hit.value;
    let timer;
    await Promise.race([
        _subs.refresh(key).catch((err) => console.warn(`[LiveContext] subscriber ${key}: ${err.message}`)),
        new Promise((r) => { timer = setTimeout(r, timeoutMs); if (timer.unref) timer.unref(); }),
    ]);
    clearTimeout(timer);
    return subscriberState(userId, streamerId);
}

const _approvals = new Swr(TTL.approval, async (key) => {
    const [channelId, ip] = key.split('|');
    return !!(await read(`/channels/${channelId}/approved-ip?ip=${encodeURIComponent(ip)}`)).approved;
});
function isIpApproved(channelId, ip) { return !!_approvals.peek(`${channelId}|${ip}`); }
/** A channel's IP approvals changed in Live (review queue, revoke): reload the ones we hold. */
function invalidateApprovals(channelId) {
    for (const key of [..._approvals.map.keys()]) if (key.startsWith(`${channelId}|`)) _approvals.invalidate(key);
}
/** Live's approveIp (approved_ips): recorded here at once, written in Live in the background. */
function approveIp(channelId, ip, approvedBy = null, source = 'auto') {
    _approvals.set(`${channelId}|${ip}`, true);
    fire('approve-ip', { channel_id: channelId, ip, approved_by: approvedBy, source });
}

const _decor = new Swr(TTL.decor, async (userId) => {
    const data = await read('/decor', { user_ids: [userId] });
    return (data.decor || {})[userId] || { cosmetic: {}, tag: null };
});
/**
 * Live announced a person's decor changed (equip/unequip): drop the old cached entry and keep
 * the announced cosmetic profile, so their next message and every open chat use it at once.
 */
function invalidateDecor(userId, decor) {
    const id = Number(userId);
    if (!id) return;
    const old = _decor.map.get(id);
    _decor.delete(id);
    if (decor && typeof decor === 'object') _decor.set(id, { cosmetic: decor, tag: old?.value?.tag || null });
}
/**
 * Load the decor of these people (one Live read per 200 misses). A person whose read is already on its way (another
 * caller's batch, or a peek's refresh) waits for that read instead of asking Live again, and each batch is registered
 * as every one of its people's read in flight, so a peek during it does not start a second read either. An
 * announcement (invalidateDecor) that lands while Live is answering wins over that answer.
 */
async function ensureDecor(ids) {
    const want = [...new Set((ids || []).map(Number).filter(Boolean))];
    const waiting = [], stale = [];
    for (const id of want) {
        const h = _decor.map.get(id);
        if (h && Date.now() - h.at <= TTL.decor) continue;
        if (_decor.inflight.has(id)) waiting.push(_decor.inflight.get(id).catch(() => {}));
        else stale.push(id);
    }
    for (let i = 0; i < stale.length; i += 200) {
        const chunk = stale.slice(i, i + 200);
        const versions = new Map(chunk.map((id) => [id, _decor.version(id)]));
        const batch = read('/decor', { user_ids: chunk }).then((data) => {
            const got = data.decor || {};
            for (const id of chunk) {
                // An equip/unequip announcement landed while Live was answering: keep the announced decor.
                if (_decor.version(id) !== versions.get(id)) continue;
                _decor.set(id, got[id] || { cosmetic: {}, tag: null });
            }
            return got;
        });
        for (const id of chunk) {
            const one = batch.then((got) => { const hit = _decor.map.get(id); return hit ? hit.value : (got[id] || { cosmetic: {}, tag: null }); });
            _decor.inflight.set(id, one);
            one.catch(() => {}).finally(() => { if (_decor.inflight.get(id) === one) _decor.inflight.delete(id); });
        }
        try { await batch; } catch (err) { console.warn('[LiveContext] decor:', err.message); break; }
    }
    await Promise.all(waiting);
}
/** cosmetics.getCosmeticProfile(userId): { nameFX, particleFX, hatFX, badgeFX, voiceFX } (empty until warm). */
function getCosmeticProfile(userId) { const d = _decor.peek(Number(userId)); return (d && d.cosmetic) || {}; }
/** The cosmetics cached for this person (stale or not), never asking Live: for a caller that already ran ensureDecor. */
function cachedCosmetic(userId) { const h = _decor.map.get(Number(userId)); return (h && h.value && h.value.cosmetic) || {}; }
/** tags.getTagProfile(userId): the equipped tag or null. */
function getTagProfile(userId) { const d = _decor.peek(Number(userId)); return (d && d.tag) || null; }

// ── Site settings (allow-listed keys Live shares with Chat) ───────────────────────────────────

let _settings = { values: {}, at: 0 };
let _settingsLoading = null;
function ensureSettings(force = false) {
    if (!force && Date.now() - _settings.at <= TTL.settings) return Promise.resolve(_settings.values);
    if (_settingsLoading) return _settingsLoading;
    _settingsLoading = read('/settings').then((data) => { _settings = { values: data.settings || {}, at: Date.now() }; return _settings.values; })
        .catch((err) => { console.warn('[LiveContext] settings:', err.message); return _settings.values; })
        .finally(() => { _settingsLoading = null; });
    return _settingsLoading;
}
/** Live's db.getSetting(key) for the keys chat reads (tts_*, gif_*_api_key, soundboard_101_api_key). */
function getSetting(key) {
    if (Date.now() - _settings.at > TTL.settings) ensureSettings().catch(() => {});
    const v = _settings.values[key];
    return v === undefined ? null : v;
}
/** Write site settings (TTS admin). Live re-checks the actor (admin; owner for secrets). */
async function setSettings(values, actorUserId) {
    const data = await effect('site-settings', { settings: values, actor_user_id: actorUserId });
    await ensureSettings(true);
    return data;
}

// ── Anonymous numbers (Live allocates: Network's unified resolve, else its local table) ──────

const _anon = new Map();     // ip → { num, first_seen }
const _anonPending = new Map();
function _tempAnonNum(ip) {
    // Live unreachable: a stable per-address number far above the sequential range, not cached,
    // so the next connection asks Live again.
    const h = crypto.createHash('sha256').update(String(ip)).digest();
    return 900000000 + (h.readUInt32BE(0) % 99999999);
}
async function resolveAnon(ip) {
    if (_anon.has(ip)) return _anon.get(ip);
    if (_anonPending.has(ip)) return _anonPending.get(ip);
    const p = effect('anon', { ip }).then((data) => {
        const v = { num: Number(data.anon_number), first_seen: data.first_seen || null };
        _anon.set(ip, v);
        if (_anon.size > 100000) _anon.delete(_anon.keys().next().value);
        return v;
    }).catch((err) => {
        console.warn(`[LiveContext] anon resolve failed for ${ip}: ${err.message}`);
        return { num: _tempAnonNum(ip), first_seen: null, temporary: true };
    }).finally(() => _anonPending.delete(ip));
    _anonPending.set(ip, p);
    return p;
}
function peekAnon(ip) { return _anon.get(ip) || null; }
// When an address first got an anon number, without allocating one (signed-in viewers).
const _anonSeen = new Swr(10 * 60_000, async (ip) => (await read(`/anon-first-seen?ip=${encodeURIComponent(ip)}`)).first_seen || null);
function getAnonFirstSeen(ip) {
    const known = _anon.get(ip);
    if (known) return known.first_seen || null;
    return _anonSeen.peek(ip) || null;
}
function ensureAnonFirstSeen(ip) { return ip ? _anonSeen.ensure(ip).catch(() => null) : Promise.resolve(null); }

/** A TTS clip Live stashed (arena voice cache), as { body, mimeType }, or null. */
async function fetchTtsAudio(file) {
    try {
        const res = await _fetch(`${config.live.internalUrl}/internal/chat-context/tts-audio/${encodeURIComponent(file)}`, {
            headers: { ...(await serviceAuth.headers(config.live.audience, SCOPE_READ)) },
            signal: AbortSignal.timeout(config.live.requestTimeoutMs),
        });
        if (!res.ok) return null;
        return { body: Buffer.from(await res.arrayBuffer()), mimeType: res.headers.get('content-type') || 'audio/mpeg' };
    } catch { return null; }
}
// ── Live somewhere else: Live's GET /internal/live-now/:subject (live.live_now.read) says whether the person is live on
// Twitch, Kick or YouTube with an account they linked to OpenVibe. Chat asks it to cover direct messages
// (server/chat/dm-cover.js). An answer is kept a minute. A site's true or false stands ten minutes when nobody can say
// again (Live away, the read not there yet, a site answering null). Until Live has the read, OpenVibe alone counts.
// It stays out of `stats`, so a Live without the read does not show as a failing sync. ──
const LIVE_NOW = { ttl: 60_000, stands: 10 * 60_000, sites: ['twitch', 'kick', 'youtube'] };
const _liveNow = new Map();   // subject → { at, said: { site: [true|false, ms] }, pending }
async function liveElsewhere(userId, now = Date.now()) {
    const subject = await subjectFor(userId).catch(() => null);
    if (!subject) return false;
    const hit = _liveNow.get(subject) || { at: 0, said: {}, pending: null };
    if (!_liveNow.has(subject)) {
        if (_liveNow.size > 5000) for (const [k, v] of _liveNow) if (now - v.at > LIVE_NOW.stands) _liveNow.delete(k);
        _liveNow.set(subject, hit);
    }
    if (now - hit.at >= LIVE_NOW.ttl && !hit.pending) {
        hit.pending = (async () => {
            try {
                const res = await _fetch(`${config.live.internalUrl}/internal/live-now/${encodeURIComponent(subject)}`, {
                    headers: { Accept: 'application/json', ...(await serviceAuth.headers(config.live.audience, 'live.live_now.read')) },
                    signal: AbortSignal.timeout(Math.min(config.live.requestTimeoutMs, 2000)),
                });
                const a = res.ok ? await res.json().catch(() => null) : null;
                for (const site of LIVE_NOW.sites) if (a && typeof a[site] === 'boolean') hit.said[site] = [a[site], now];
            } catch { /* nobody can say: what was said stands */ }
            hit.at = now; hit.pending = null;
        })();
    }
    if (hit.pending) await hit.pending;
    return LIVE_NOW.sites.some((s) => hit.said[s] && hit.said[s][0] === true && now - hit.said[s][1] < LIVE_NOW.stands);
}
async function anonFirstSeenByNum(num) {
    try { return (await read(`/anon/${parseInt(num, 10)}`)).first_seen || null; } catch { return null; }
}

// ── Identity ─────────────────────────────────────────────────────────────────────────────────

const _auth = new Map();     // sha256(token) → { user, until, stale_until }
const _authPending = new Map();
const tokenKey = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

/**
 * Resolve a browser/bot token (Network JWT or hbt_ API token) to a Live user, the way Live's
 * authenticateWs/requireAuth do — Live verifies it, keeps its account links, and answers with
 * the user projection, its subject and (API tokens) scopes. Cached per token for up to 60s and
 * never past the token's own expiry. Returns a fresh object each call (callers mutate it).
 */
async function authenticate(token) {
    if (!token) return null;
    const key = tokenKey(token);
    const now = Date.now();
    const hit = _auth.get(key);
    if (hit && hit.until > now) return hit.user ? { ...hit.user } : null;
    if (_authPending.has(key)) return _authPending.get(key).then((u) => (u ? { ...u } : null));
    const p = read('/auth', { token }).then(async (data) => {
        let user = data?.user || null;
        if (user) {
            await upsertUser(user);
            // A projection rejecting a changed/malformed subject must not leak
            // the rejected actor into the auth cache. Keep verified API scopes.
            const row = await getUserById(user.id);
            if (!row || (row.subject_id || null) !== (user.subject_id || null)) user = null;
            else user = { ...user, username: row.username, display_name: row.display_name, identity_revision: row.identity_revision };
        }
        const exp = data && data.expires_at ? Date.parse(data.expires_at) : null;
        const ttl = user ? TTL.auth : TTL.authNegative;
        const until = Math.min(now + ttl, exp && Number.isFinite(exp) ? exp : Infinity);
        _auth.set(key, { user, until, userId: user ? user.id : null, reason: (data && data.reason) || null });
        if (_auth.size > 50000) _auth.delete(_auth.keys().next().value);
        return user;
    }).catch((err) => {
        // Live down: a recently verified token keeps working for its remaining lifetime.
        console.warn('[LiveContext] auth:', err.message);
        return hit && hit.user && hit.until > Date.now() ? hit.user : null;
    }).finally(() => _authPending.delete(key));
    _authPending.set(key, p);
    const user = await p;
    return user ? { ...user } : null;
}
/**
 * Whether Live itself answered for this token within its cache time (a user, or "no such token"), as opposed to Live
 * being unreachable: authenticate() answers null for both, and a caller that acts on "revoked" must tell them apart.
 */
function authAnswered(token) {
    const hit = token ? _auth.get(tokenKey(token)) : null;
    return !!hit && hit.until > Date.now();
}
/** Why the last resolution of this token failed: 'invalid' (bad/expired) or 'unresolved' (no account). */
function authFailureReason(token) {
    const hit = token ? _auth.get(tokenKey(token)) : null;
    return (hit && !hit.user && hit.reason) || 'invalid';
}

/** Forget everything cached about a user (Live pushed a change, or Chat changed them). */
function invalidateUser(userId) {
    const id = Number(userId);
    for (const [k, v] of _auth) if (v.userId === id) _auth.delete(k);
    _decor.invalidate(id);
    _follows.invalidate(id);
    for (const k of [..._subs.map.keys()]) if (k.startsWith(`${id}|`)) _subs.delete(k);
}

// ── Warm-up (connect / join) ─────────────────────────────────────────────────────────────────

/**
 * Fill every cache the socket's messages will read: its stream (owner, slot, channel), the
 * channel's policy, the viewer's follows/decor, the IP-approval answer when the channel gates
 * by IP, the channel's latest stream for offline-room moderation. Bounded: a slow Live delays a
 * join by at most WARM_TIMEOUT_MS; anything still loading lands in the caches afterwards.
 */
async function warm({ user, streamId, channelUserId, ip } = {}) {
    const job = (async () => {
        const stream = streamId ? await ensureStream(streamId) : null;
        const ownerId = (stream && stream.user_id) || channelUserId || null;
        const tasks = [ensureSettings()];
        let channel = stream && stream.channel_id ? await getChannelById(stream.channel_id) : null;
        if (!channel && ownerId) channel = await ensureChannelForUser(ownerId);
        if (channel) tasks.push(ensurePolicy(channel.id));
        // Live's chat server asks canModerateChannel(user, channelUserId) — the channel OWNER's user
        // id where a channel id belongs — for the AI-viewer / PowerChat "is mod" flag. Kept as it
        // was; that lookup is warmed too so a message never waits on it.
        if (ownerId && (!channel || channel.id !== ownerId)) tasks.push(ensurePolicy(ownerId));
        if (user && user.id) { tasks.push(_follows.ensure(Number(user.id))); tasks.push(await ensureDecor([user.id])); if (ip) tasks.push(ensureAnonFirstSeen(ip)); }
        await Promise.all(tasks.map((t) => Promise.resolve(t).catch(() => {})));
        if (channel && (await getChannelModerationSettings(channel.id)).ip_approval_mode && ip) await _approvals.ensure(`${channel.id}|${ip}`).catch(() => {});
        // Sub-only room: the viewer's subscription answer, so their first line does not wait for it.
        if (channel && user && user.id && ownerId && Number(ownerId) !== Number(user.id) && (await getChannelModerationSettings(channel.id)).sub_only) {
            await ensureSubscriber(user.id, ownerId).catch(() => {});
        }
    })();
    await Promise.race([job.catch(() => {}), new Promise((r) => setTimeout(r, WARM_TIMEOUT_MS).unref?.())]);
}

// ── Projection sync ─────────────────────────────────────────────────────────────────────────

async function syncTable(kind, table, cols, { full = false } = {}) {
    let after = full ? 0 : ((await db.get(`SELECT COALESCE(MAX(id), 0) AS m FROM ${table}`))?.m || 0);
    let total = 0;
    const seen = full && table === 'ctx_streams' ? new Set() : null;
    for (let pages = 0; pages < 10000; pages++) {
        const data = await read(`/${kind}?after_id=${after}&limit=${PAGE}`);
        const rows = data.rows || [];
        if (seen) for (const r of rows) if (r && r.id != null) seen.add(Number(r.id));
        total += await upsertRows(table, cols, rows);
        if (rows.length < PAGE) break;
        after = rows[rows.length - 1].id;
    }
    if (seen) {
        // A full stream sync is the complete Live list: any cached positive Live no longer returns
        // (deleted/missing/withdrawn) is cleared, so stale confirmations cannot keep chat archived.
        const cached = await db.all('SELECT id FROM ctx_streams WHERE archive_public = 1');
        for (const r of cached) {
            if (!seen.has(Number(r.id))) await db.run('UPDATE ctx_streams SET archive_public = 0 WHERE id = ?', [Number(r.id)]);
        }
    }
    return total;
}
// Everyone who wants to know a stream went live here (the chat server moves sockets left on the channel's ended
// stream onto it). Called once per stream in this process, when Live's active list first has it live (the table
// sync may have stored it live already, so the stored flag cannot tell).
const _liveListeners = new Set();
const _announcedLive = new Set();
function onStreamLive(fn) { _liveListeners.add(fn); return () => _liveListeners.delete(fn); }
// And everyone who wants to know it ended (Global's go-live cards turn into the past, chat/live-cards.js): once, when a
// stream this process saw live leaves Live's active list.
const _endedListeners = new Set();
function onStreamEnded(fn) { _endedListeners.add(fn); return () => _endedListeners.delete(fn); }
// And everyone who checks after each sync (the embedded channel rooms' stream identity, chat-server.js), after the ended ones.
const _streamSyncListeners = new Set();
function onStreamSync(fn) { _streamSyncListeners.add(fn); return () => _streamSyncListeners.delete(fn); }

async function syncActiveStreams() {
    const data = await read('/streams/active');
    await upsertRows('ctx_streams', STREAM_COLS, data.rows || []);
    // Streams that were live here but are not in Live's active list any more ended between
    // polls (and were not "recently ended" either): mark them offline.
    const liveNow = new Set((data.rows || []).filter((r) => r.is_live).map((r) => Number(r.id)));
    for (const r of await db.all('SELECT id FROM ctx_streams WHERE is_live = 1')) {
        // A live row Live stopped returning without ever reporting it ended is gone/withdrawn.
        if (!liveNow.has(Number(r.id))) await db.run('UPDATE ctx_streams SET is_live = 0, archive_public = 0 WHERE id = ?', [r.id]);
    }
    const ended = [];
    for (const id of _announcedLive) if (!liveNow.has(id)) { _announcedLive.delete(id); ended.push(id); }
    for (const r of data.rows || []) {
        if (!r.is_live || _announcedLive.has(Number(r.id))) continue;
        _announcedLive.add(Number(r.id));
        for (const fn of _liveListeners) {
            try { await fn(r); } catch (err) { console.warn('[LiveContext] stream live listener:', err.message); }
        }
    }
    for (const id of ended) {
        for (const fn of _endedListeners) {
            try { await fn(id); } catch (err) { console.warn('[LiveContext] stream ended listener:', err.message); }
        }
    }
    for (const fn of _streamSyncListeners) {
        try { await fn(); } catch (err) { console.warn('[LiveContext] stream sync listener:', err.message); }
    }
}

// One read of Live's active list at a time: the schedule's, and the one somebody waits for (freshActive). A read is as
// old as the moment Live was asked, not the moment Chat finished storing it: a stream that began while the answer was on
// its way or being stored is not in it.
let _activeAt = 0, _activeStarted = 0, _activeRead = null;
function readActive() {
    if (!_activeRead) {
        const at = Date.now();
        _activeStarted = at;
        _activeRead = syncActiveStreams().then(() => { _activeAt = Math.max(_activeAt, at); }).finally(() => { _activeRead = null; });
    }
    return _activeRead;
}
/**
 * Who is live, at most `maxAgeMs` old (counted from when Live was asked), for an answer that must not be late (dm-cover:
 * messages are covered from the first moment of a stream, not after the next pass). Everybody who asks at once shares one
 * read. The age is counted again when a read the caller waited for lands, not only when it asked: a read asked before
 * the caller that is `maxAgeMs` old by the time it lands (shared at 1999 ms, landed at 2300 ms) is followed by a new one.
 * A read asked at or after the caller is the freshest there is. Nobody waits longer than `waitMs`, no new read is asked
 * after it, and with Live away what is known stands.
 */
let _activeAsked = 0;
async function freshActive(maxAgeMs = 2000, waitMs = 800) {
    const asked = Date.now(), until = asked + waitMs;
    const settle = async () => {
        for (;;) {
            const now = Date.now();
            if (!_activeRead) {
                if (_activeAt >= asked || now - Math.max(_activeAt, _activeAsked) < maxAgeMs || now >= until) return;
                _activeAsked = now;
                readActive();
            }
            const started = _activeStarted;
            await _activeRead.catch(() => {});
            if (started >= asked) return;
        }
    };
    let timer;
    await Promise.race([settle().catch(() => {}), new Promise((r) => { timer = setTimeout(r, waitMs); })]);
    clearTimeout(timer);
}

const SCHEDULE = [
    // [name, every ms, fn]
    ['users+', 30_000, async () => await syncTable('users', 'ctx_users', USER_COLS)],
    ['users*', 15 * 60_000, async () => await syncTable('users', 'ctx_users', USER_COLS, { full: true })],
    ['streams+', 10_000, async () => await syncTable('streams', 'ctx_streams', STREAM_COLS)],
    ['streams~', 10_000, readActive],
    ['streams*', 30 * 60_000, async () => await syncTable('streams', 'ctx_streams', STREAM_COLS, { full: true })],
    ['managed*', 5 * 60_000, async () => await syncTable('managed-streams', 'ctx_managed_streams', MS_COLS, { full: true })],
    ['channels*', 5 * 60_000, async () => await syncTable('channels', 'ctx_channels', CHANNEL_COLS, { full: true })],
    // refreshBans and ensureSettings keep the cached value on a Live error instead of throwing
    // (callers want the stale value); for the schedule a refresh that did not land is a failure.
    ['bans', TTL.bans, async () => { const t0 = Date.now(); await refreshBans(); if (_bans.at < t0) throw new Error('bans not refreshed'); }],
    ['settings', TTL.settings, async () => { const t0 = Date.now(); await ensureSettings(true); if (_settings.at < t0) throw new Error('settings not refreshed'); }],
];
const _lastRun = new Map();
const _lastOk = new Map();   // step name -> ms of its last success
let _since = null;           // ms the sync loop began (a step that never succeeded is late from here)
let _timer = null;
let _running = false;

/** Run one scheduled step; true when it succeeded. */
async function runStep(name, fn, label) {
    try { await fn(); _lastOk.set(name, Date.now()); return true; } catch (err) { console.warn(`[LiveContext] ${label} ${name}: ${err.message}`); return false; }
}
function endPass(ran, failed) {
    stats.lastSyncAt = new Date().toISOString();
    if (ran && !failed) stats.lastSuccessAt = stats.lastSyncAt;
}

/**
 * How current the projections are, for /ready: the last clean pass and its age, and the steps
 * that have not succeeded for longer than their own interval plus `staleMs` (a step that fails
 * on every run of its own — say the 5-minute channel sync — never spoils a whole pass for long,
 * because the 10-second steps pass in between, so it is judged on its own).
 */
function syncStatus(staleMs, now = Date.now()) {
    const lastOk = stats.lastSuccessAt ? Date.parse(stats.lastSuccessAt) : null;
    const late = [];
    if (_since !== null) {
        for (const [name, every] of SCHEDULE) {
            const at = _lastOk.get(name) || _since;
            if (now - at > every + staleMs) late.push(name);
        }
    }
    return { last_success_at: stats.lastSuccessAt, age_ms: lastOk === null ? null : now - lastOk, late_steps: late };
}

async function tick() {
    if (_running) return;
    _running = true;
    try {
        let ran = 0, failed = 0;
        for (const [name, every, fn] of SCHEDULE) {
            if (Date.now() - (_lastRun.get(name) || 0) < every) continue;
            _lastRun.set(name, Date.now());
            ran++;
            if (!(await runStep(name, fn, 'sync'))) failed++;
        }
        endPass(ran, failed);
    } finally { _running = false; }
}

/** One full pass over every projection (boot, tests, `npm run` tools). */
async function sync() {
    if (_since === null) _since = Date.now();
    _lastRun.clear();
    let failed = 0;
    for (const [name, , fn] of SCHEDULE) if (!(await runStep(name, fn, 'initial sync'))) failed++;
    for (const [name] of SCHEDULE) _lastRun.set(name, Date.now());
    endPass(SCHEDULE.length, failed);
}

function start({ intervalMs = 2000 } = {}) {
    if (_timer) return;
    if (_since === null) _since = Date.now();
    _timer = setInterval(() => { tick().catch(() => {}); }, intervalMs);
    if (_timer.unref) _timer.unref();
    _batchTimer = setInterval(flushBatches, 2000);
    if (_batchTimer.unref) _batchTimer.unref();
}
function stop() {
    if (_timer) clearInterval(_timer);
    if (_batchTimer) clearInterval(_batchTimer);
    _timer = null; _batchTimer = null;
}

// ── Effects ──────────────────────────────────────────────────────────────────────────────────
// Batched fire-and-forget writes (IP log, viewer counts, viewer snapshots) go out every 2s.

let _batchTimer = null;
const _ipLog = [];
const _viewerCounts = new Map();
const _snapshots = [];
function flushBatches() {
    if (_ipLog.length) fire('ip-log', { entries: _ipLog.splice(0, 500) });
    if (_viewerCounts.size) { const counts = Object.fromEntries(_viewerCounts); _viewerCounts.clear(); fire('viewer-counts', { counts }); }
    if (_snapshots.length) fire('viewer-snapshots', { snapshots: _snapshots.splice(0, 500) });
}

/** A chat client handle Live can reply to (sendToConn over the bridge) and read like chat-server's client. */
function clientHandle(client) {
    if (!client) return null;
    return {
        conn_id: client.connId || null,
        user: client.user ? { id: client.user.id, username: client.user.username, display_name: client.user.display_name, role: client.user.role } : null,
        anonId: client.anonId || null,
        ip: client.ip || null,
        streamId: client.streamId || null,
        channelUserId: client.channelUserId || null,
    };
}

const effects = {
    // Side effects Live used to run in-process from chat-server.js.
    logIp(entry) { if (entry && entry.ip && entry.ip !== 'unknown') { _ipLog.push(entry); if (_ipLog.length > 5000) _ipLog.splice(0, _ipLog.length - 5000); } },
    viewerCount(streamId, count) { if (streamId) _viewerCounts.set(String(streamId), count); },
    viewerSnapshot(streamId, count, chatActivity) { _snapshots.push({ stream_id: streamId, viewer_count: count, chat_messages_5m: chatActivity }); },
    setUserColor: async (userId, color) => {
        const result = await effect('user-color', { user_id: userId, color });
        if (result?.ok !== true) throw new LiveError(0, 'Live did not confirm the color change');
        await db.run('UPDATE ctx_users SET profile_color = ? WHERE id = ?', [color, userId]);
        return result;
    },
    // The ban is in Chat's cache before the moderator is answered (and before their next check).
    ban: (body) => effect('ban', body).then((r) => invalidateBans().then(() => r)),
    // /slow and alert sounds: Chat writes channel_moderation_settings itself (C-04 done; the callers
    // already checked the moderator / the channel owner). Chat sets slow_mode_seconds and sub_only.
    updateChannelModerationSettings: (channelId, fields, actorUserId) => {
        const f = {};
        if (fields && fields.slow_mode_seconds !== undefined) f.slow_mode_seconds = Math.max(0, parseInt(fields.slow_mode_seconds, 10) || 0);
        if (fields && fields.sub_only !== undefined) f.sub_only = fields.sub_only ? 1 : 0;
        if (!channelId || !Object.keys(f).length) return Promise.reject(new LiveError(400, 'no chat-settable fields'));
        return Promise.resolve().then(async () => {
            await db.upsertChannelModerationSettings(Number(channelId), f);
            return { ok: true };
        });
    },
    setChannelAlertSound: (channelId, kind, url, mime, actorUserId) => {
        return Promise.resolve().then(async () => {
            const file = url ? require('path').resolve(String(url)) : null;
            if (file) {
                // Live's rule: alert sounds are files in the shared sounds directory.
                const fs = require('fs');
                let inside = false;
                try { inside = require('path').dirname(fs.realpathSync(file)) === fs.realpathSync(require('path').resolve(config.sounds.path)); } catch { inside = false; }
                if (!inside) throw new LiveError(400, 'alert sounds live in the sounds directory');
            }
            await db.setChannelAlertSound(Number(channelId), kind === 'goal' ? 'goal' : 'donation', file, file ? String(mime || 'audio/mpeg') : null);
            return { ok: true };
        });
    },
    // One call per real chat line: coins chat bonus, AI viewers, PowerChat relay (Live decides each).
    chatMessage: async (body) => await effect('chat-message', body),
    aiModCommand: (channelUserId, streamId, args, opts) => effect('ai/mod-command', { channel_user_id: channelUserId, stream_id: streamId, args, by: opts && opts.by }).then((r) => r.reply),
    // Live runs the command (arena-chat.js). When it delivers through Chat's ingress the sender-only
    // replies come back in this response; the caller sends them to that sender's socket. On the old
    // bridge path the body carries none and Live's sendToConn answers the connection itself.
    arenaCommand: (client, cmd, parts) => effect('arena-command', { client: clientHandle(client), cmd, parts }),
    mediaQueue: async (op, args) => await effect('media-queue', { op, ...args }),
    // `streamId` is the stream the chatter watches (plan card 84): Live may send to the robot that stream shows rather
    // than the channel's guess. Left out when there is none, as before.
    hardwareCommand: async (streamerUserId, command, fromUser, { subject = null, userId = null, streamId = null } = {}) => await effect('hardware', {
        streamer_user_id: streamerUserId, command, from_user: fromUser, ...(subject ? { from_subject: subject } : {}), ...(userId ? { from_user_id: userId } : {}),
        ...(Number.isSafeInteger(Number(streamId)) && Number(streamId) > 0 ? { stream_id: Number(streamId) } : {}),
    }),
    // A TTS clip for the channel's robot speaker, as it plays (robotSpeech above).
    robotSpeech,
    benchVote: (streamId, userId, choice) => effect('bench-vote', { stream_id: streamId, viewer_user_id: userId, choice }),
    createPaste: (body) => effect('paste', body).then((r) => r.paste),
    translate: (text, channelUserId) => effect('translate', { text, channel_user_id: channelUserId }).then((r) => r.translation || null),
    notifyDm: (body) => fire('notify/dm', body),
    markDmRead: (userId, conversationId) => fire('notify/dm-read', { user_id: userId, conversation_id: conversationId }),
    // A call-user ring: Live's cross-site VC_CALL_INVITE notification (server/calls/routes.js).
    notifyCallInvite: (body) => fire('notify/call-invite', body),
    // Awaitable (a sound's Media copy is removed from Live's row before the row goes), never throws.
    assetSync: (op, assetId) => effect('asset-sync', { op, asset_id: assetId || null }).catch((err) => console.warn(`[LiveContext] asset-sync: ${err.message}`)),
    userProfile: async (username, viewerId) => await read(`/users/profile?username=${encodeURIComponent(username)}${viewerId ? `&viewer_id=${viewerId}` : ''}`),
};

module.exports = {
    ARENA_COMMANDS,
    LiveError,
    stats,
    // lifecycle
    start, stop, sync, tick, warm, syncStatus,
    // identity + users
    authenticate, authAnswered, authFailureReason, upsertUser, refreshUser, reconcileUserNames, invalidateUser, subjectFor,
    getUserById, getUserByUsername, getUserBySubject, getUserByDisplayName, ensureUsers, ensureUserByUsername,
    // streams + channels
    getStreamById, ensureStream, refreshStream, publicStreamStates, latestStreamIdForUser, getLiveStreamsByUserId, liveElsewhere, freshActive, getStreamsByUserId, getManagedStreamsByUserId, liveStreamForSlot, listedSql, isStreamListed,
    getChannelById, getChannelByUserId, ensureChannelForUser, createChannel,
    emoteSources, setChannelEmoteSources,
    // policy
    getChannelModerationSettings, isChannelModerator, channelLanguage, getChannelAlertSoundsByUser, ensurePolicy, invalidateChannel,
    reloadPolicy, onChannelSettings, onStreamLive, onStreamEnded, onStreamSync, defaultModerationSettings,
    // subscriptions (sub-only chat)
    isSubscriber, subscriberState, ensureSubscriber,
    // bans, follows, approvals, decor
    isUserBanned, getIpBan, isIpBanned, invalidateBans, refreshBans,
    isFollowing, isIpApproved, approveIp, invalidateApprovals,
    getCosmeticProfile, getTagProfile, ensureDecor, cachedCosmetic, invalidateDecor,
    // settings, anon
    getSetting, ensureSettings, setSettings,
    resolveAnon, peekAnon, getAnonFirstSeen, ensureAnonFirstSeen, anonFirstSeenByNum, fetchTtsAudio,
    // effects
    effects, clientHandle,
    // tests
    _setFetch(fn) { _fetch = fn; },
    _reset() {
        _policy.clear(); _follows.clear(); _approvals.clear(); _decor.clear(); _auth.clear(); _anon.clear(); _anonSeen.clear(); _streamFetch.clear(); _subs.clear();
        _bans = { rows: [], version: null, at: 0, cidr: [] }; _settings = { values: {}, at: 0 }; _lastRun.clear(); _liveNow.clear();
    },
};
