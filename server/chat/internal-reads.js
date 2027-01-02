/**
 * OpenVibe.Chat — the internal read API Live calls instead of reading its mirrored copy of Chat's
 * tables (plan T3 J4b, design §1d N1–N5). Loopback only, a service token for audience
 * openvibe.chat, one capability per route (openvibe-contracts 0.103.0):
 *
 *   POST /internal/chat/stats                         chat.stats.read             chat.stats-request@1 → chat.stats-result@1
 *                                                                                   kind site-daily → chat.site-daily-result@1 { days }
 *   GET  /internal/chat/messages                      chat.messages.read          → chat.messages-page@1
 *   GET  /internal/chat/viewer-style/messages         chat.messages.read          → { messages, max_id } (direct Live service, default off)
 *   GET  /internal/chat/viewer-realism/cohorts        chat.messages.read          → { stream_id, channel_user_id, started_at_ms, humans, bots } (direct Live service, default off)
 *   GET  /internal/chat/dm/block-state                chat.messages.read          → { blocked }
 *   POST /internal/chat/dm/peers                      chat.dm.peers.read          chat.dm-peers-result@1
 *                                                                                   { subject, candidates } → { subject, peers }
 *   GET  /internal/chat/timeline                      chat.analysis.read          → chat.timeline-result@1
 *   GET  /internal/chat/first-chat                    chat.analysis.read          → chat.first-chat-result@1 { first }
 *   GET  /internal/chat/first-chats                   chat.analysis.read          → { firsts, channel_firsts }
 *   GET  /internal/chat/moderation/message-scope     chat.moderation.write       → { scope } (Live-only delete precheck)
 *   GET  /internal/chat/moderation/pending-ip         chat.moderation.queue.read  → chat.moderation-queue-result@1 { pending_ip }
 *   GET  /internal/chat/moderation/relay-users        chat.moderation.queue.read  → { relay_users }
 *   GET  /internal/chat/moderation/relay-users/:id    chat.moderation.queue.read  → { relay_user }
 *   GET  /internal/chat/moderation/tts-override       chat.moderation.queue.read  → { tts_override }
 *   GET  /internal/chat/sounds(/count)                chat.sounds.read            → chat.sounds-result@1 { count } | { sounds }
 *   GET  /internal/chat/sounds/by-command             chat.sounds.read            → chat.sound-result@1 { sound }
 *   POST /internal/chat/sounds/asset                  chat.sounds.write           chat.sound-asset-request@1 → chat.ingress-ack@1
 *   POST /internal/chat/translations                  chat.translation.read       { lang, ids } → { lang, translations: [{ id, text }] }
 *                                                                                   (proposed: docs/capabilities-proposal/chat.translation.read.json)
 *
 * The three plan-T3 reads added for Live's home series, its welcome check and its robot channel
 * sounds (chat.site-daily-result@1, chat.first-chat-result@1, chat.sound-result@1) are in
 * openvibe-contracts 0.103.0, now pinned.
 * In first-chat and sounds/by-command, `channel_id` is the channel owner's Live user id — the value
 * Live passes as channelUserId to isFirstChatInChannel and channel_owner_id to
 * getChannelSoundByCommand (both stream.user_id), not Chat's ctx_channels.id.
 *
 * Every parameter is validated (unknown ones are 400) and bound; deleted, moderation-filtered and expired
 * messages are never returned, and hidden relay identities are dropped in SQL (same rules as
 * relay-visibility.filter, failing closed for relay rows while keeping native chat on a relay-policy outage).
 *
 * Ordinary `/messages` rows carry only allowlisted eligibility provenance in `metadata`, plus
 * `is_deleted`, `is_filtered` and `auto_delete_at`. The dedicated Live viewer-style route separately
 * requires current Chat eligibility and returns eligible rows with `metadata: null`.
 * Times in requests are epoch ms; chat_messages.timestamp is UTC 'YYYY-MM-DD HH:MM:SS' text, so a
 * window compares text and keeps the timestamp indexes.
 */
'use strict';

const express = require('express');
const db = require('../db/database');
const dm = require('./dm');
const serviceAuth = require('../net/service-auth');

const MESSAGE_TYPES = ['chat', 'system', 'donation', 'command', 'tts', 'channel-sound', 'soundboard', 'clip'];
const MAX_MESSAGES = 500;
const MAX_ROWS = 500;
const MAX_BUCKETS = 10_000;
const MAX_SERIES_DAYS = 400;
const DAY_MS = 86_400_000;

const bad = (message) => { const e = new Error(message); e.status = 400; throw e; };
const id = (v) => Number.isSafeInteger(v) && v > 0;
const ms = (v) => Number.isSafeInteger(v) && v >= 0;
const sqlTime = (t) => new Date(t).toISOString().slice(0, 19).replace('T', ' ');
const num = (v) => (v == null ? null : Number(v));
const text = (v) => (v == null ? null : String(v));

/** Query string → validated values; anything not in `spec` is 400. */
function query(req, spec) {
    const out = {};
    for (const [k, raw] of Object.entries(req.query)) {
        const kind = spec[k];
        if (!kind || typeof raw !== 'string') bad(`Invalid parameter ${k}`);
        if (kind === 'id' || kind === 'ms') {
            const v = /^\d{1,16}$/.test(raw) ? Number(raw) : NaN;
            if (!(kind === 'id' ? id(v) : ms(v))) bad(`Invalid ${k}`);
            out[k] = v;
        } else if (kind === 'flag') {
            if (raw !== '1' && raw !== '0') bad(`Invalid ${k}`);
            out[k] = raw === '1';
        } else if (kind === 'types') {
            const types = raw.split(',');
            if (!types.every((t) => MESSAGE_TYPES.includes(t))) bad(`Invalid ${k}`);
            out[k] = types;
        } else {
            if (!raw || raw.length > kind) bad(`Invalid ${k}`);
            out[k] = raw;
        }
    }
    return out;
}

function limit(v, dflt, max) { return v == null ? dflt : Math.min(v, max); }

const dayStart = (t) => Math.floor(t / DAY_MS) * DAY_MS;
const dayCount = (since, until) => (dayStart(until - 1) - dayStart(since)) / DAY_MS + 1;

function route(name, fn) {
    return async (req, res) => {
        try {
            res.json({ ok: true, ...await fn(req) });
        } catch (err) {
            if (err.status) return res.status(err.status).json({ ok: false, error: err.message });
            console.error(`[ChatReads] ${name}:`, err);
            res.status(503).json({ ok: false, error: 'Chat read unavailable' });
        }
    };
}

// ── N1: stats ──
const CHATTER = `COALESCE('u:' || user_id, 'a:' || anon_id, source_platform || ':' || username)`;
const STATS_FIELDS = ['kind', 'user_id', 'stream_id', 'channel_user_id', 'since', 'until', 'limit'];

function statsFilter(b, deleted = 'is_deleted = 0') {
    const where = [deleted];
    const params = [];
    for (const k of ['user_id', 'stream_id', 'channel_user_id']) if (b[k] != null) { where.push(`${k} = ?`); params.push(b[k]); }
    if (b.since != null) { where.push('timestamp >= ?'); params.push(sqlTime(b.since)); }
    if (b.until != null) { where.push('timestamp < ?'); params.push(sqlTime(b.until)); }
    return { where: where.join(' AND '), params };
}

async function stats(req) {
    const b = req.body;
    if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some((k) => !STATS_FIELDS.includes(k))) bad('Invalid fields');
    if (!['site', 'user', 'stream', 'channel-top', 'site-daily'].includes(b.kind)) bad('Invalid kind');
    for (const k of ['user_id', 'stream_id', 'channel_user_id']) if (b[k] != null && !id(b[k])) bad(`Invalid ${k}`);
    for (const k of ['since', 'until']) if (b[k] != null && !ms(b[k])) bad(`Invalid ${k}`);
    if (b.limit != null && !(Number.isSafeInteger(b.limit) && b.limit >= 1 && b.limit <= 50)) bad('Invalid limit');
    if (b.kind === 'user' && b.user_id == null) bad('kind user needs user_id');
    if (b.kind === 'stream' && b.stream_id == null) bad('kind stream needs stream_id');
    if (b.kind === 'channel-top' && b.user_id != null) bad('kind channel-top takes stream_id or channel_user_id');
    if (b.kind === 'site-daily') {
        if (b.since == null || b.until == null) bad('kind site-daily needs since and until');
        if (b.user_id != null || b.stream_id != null || b.channel_user_id != null || b.limit != null) bad('kind site-daily takes since and until only');
        if (b.until <= b.since) bad('until must be after since');
        if (dayCount(b.since, b.until) > MAX_SERIES_DAYS) bad('Invalid window');
    }
    // Live's series reader counts a NULL is_deleted as live (COALESCE(is_deleted,0)=0); the
    // other kinds keep Chat's is_deleted = 0.
    const { where, params } = statsFilter(b, b.kind === 'site-daily' ? 'COALESCE(is_deleted, 0) = 0' : 'is_deleted = 0');
    if (b.kind === 'site-daily') {
        // Live's home series (HOME_SERIES messages/active): every non-deleted row counts, whatever
        // its type; a chatter is a distinct user, anon or relayed name. One row per UTC day in
        // [since, until), zeros filled, so the chart never skips a day.
        const rows = await db.all(
            `SELECT substr(timestamp, 1, 10) AS day, COUNT(*) AS messages, COUNT(DISTINCT ${CHATTER}) AS chatters
             FROM chat_messages WHERE ${where} GROUP BY day`, params);
        const by = new Map(rows.map((r) => [String(r.day), r]));
        const days = [];
        for (let t = dayStart(b.since), last = dayStart(b.until - 1); t <= last; t += DAY_MS) {
            const day = new Date(t).toISOString().slice(0, 10);
            const r = by.get(day);
            days.push({ day, messages: r ? Number(r.messages) : 0, chatters: r ? Number(r.chatters) : 0 });
        }
        return { days };
    }
    if (b.kind !== 'channel-top') {
        const r = await db.get(
            `SELECT COUNT(*) AS messages, COUNT(DISTINCT ${CHATTER}) AS chatters,
                    COUNT(*) FILTER (WHERE message_type = 'soundboard') AS sounds
             FROM chat_messages WHERE ${where}`, params);
        const out = { messages: Number(r.messages), chatters: Number(r.chatters) };
        if (b.kind === 'stream') out.sounds = Number(r.sounds);
        return out;
    }
    // Registered chatters group by user id; anonymous and relayed ones by name. System lines are no one's.
    const rows = await db.all(
        `SELECT t.user_id, COALESCE(u.username, t.username) AS username, u.display_name, u.avatar_url, u.profile_color, t.count
         FROM (SELECT user_id, MAX(username) AS username, COUNT(*) AS count, MAX(id) AS last_id
               FROM chat_messages
               WHERE ${where} AND message_type <> 'system' AND ${CHATTER} IS NOT NULL
               GROUP BY user_id, CASE WHEN user_id IS NULL THEN ${CHATTER} END) t
         LEFT JOIN ctx_users u ON u.id = t.user_id
         ORDER BY t.count DESC, t.last_id DESC LIMIT ?`, [...params, b.limit || 10]);
    return {
        top_chatters: rows.map((r) => ({
            user_id: num(r.user_id), username: String(r.username || ''), display_name: text(r.display_name),
            avatar_url: text(r.avatar_url), profile_color: text(r.profile_color), count: Number(r.count),
        })),
    };
}

// ── N2: messages ──
const MESSAGE_FILTERS = { channel_user_id: 'id', stream_id: 'id', user_id: 'id', anon_id: 80, username: 120, id: 'id' };
const MESSAGE_COLUMNS = 'cm.id, cm.user_id, cm.anon_id, cm.username, cm.message, cm.message_type, cm.is_global, cm.stream_id, cm.channel_user_id, cm.source_platform, cm.reply_to_id, cm.timestamp, cm.metadata, cm.is_deleted, cm.is_filtered, cm.auto_delete_at';

// Eligibility provenance allowlist for Live's AI viewer style source (OpenVibe.Live#1657). Raw
// chat_messages.metadata is a general JSON sidecar (viewer thread ids, Tips interaction ids,
// badges, sound payloads, deploy cards, service fields); only these eligibility classes may be
// derived from it, and always as canonical booleans / an allowlisted bot source.
const BOT_FLAG_KEYS = [
    'is_ai', 'isAi', 'is_bot', 'isBot', 'is_ai_viewer', 'isAiViewer', 'fromAi', 'from_ai',
    'ai', 'bot', 'is_bot_account', 'isBotAccount', 'is_chatbot', 'isChatbot',
    'assistant', 'is_assistant', 'isAssistant', 'vibe', 'is_vibe', 'isVibe',
];
const BOT_SOURCE_KEYS = ['source_platform', 'sourcePlatform', 'origin', 'kind', 'source'];
const BOT_SOURCES = new Set(['ai', 'bot', 'vibe', 'vibe-voice', 'ambient', 'clone']);
const OPT_OUT_FLAG_KEYS = [
    'opted_out', 'is_opted_out', 'isOptedOut', 'opt_out', 'optOut',
    'ai_opt_out', 'aiOptOut', 'data_processing_opt_out', 'do_not_train', 'ai_training_opt_out',
];
const OPT_OUT_MARKER_KEYS = ['opted_out_at', 'optedOutAt', 'opt_out_at', 'optOutAt'];
const SYSTEM_FLAG_KEYS = ['system', 'is_system', 'isSystem'];
const DELETED_FLAG_KEYS = ['deleted', 'is_deleted', 'isDeleted', 'deleted_flag'];
const DELETED_MARKER_KEYS = ['deleted_at', 'deletedAt', 'deleted_by', 'deletedBy'];
const HIDDEN_FLAG_KEYS = [
    'hidden', 'is_hidden', 'isHidden', 'removed', 'is_removed', 'isRemoved',
    'redacted', 'is_redacted', 'isRedacted', 'moderation_hidden', 'moderationHidden',
    'mod_hidden', 'modHidden', 'hidden_by_moderator', 'suppressed',
];
const HIDDEN_MARKER_KEYS = [
    'hidden_at', 'hiddenAt', 'removed_at', 'removedAt', 'redacted_at', 'redactedAt',
    'redacted_by', 'redactedBy', 'moderation_hidden_at', 'moderationHiddenAt',
];
const FILTERED_FLAG_KEYS = ['is_filtered', 'isFiltered', 'filtered', 'moderated', 'blocked_by_moderation'];
const FILTERED_MARKER_KEYS = ['filtered_at', 'filteredAt', 'moderated_at', 'moderatedAt'];
const EXPIRED_FLAG_KEYS = ['expired', 'is_expired', 'isExpired'];
const EXPIRY_KEYS = ['auto_delete_at', 'autoDeleteAt', 'expires_at', 'expiresAt', 'expire_at', 'expireAt', 'expired_at', 'expiredAt'];
const OWNER_FLAG_KEYS = [
    'is_owner', 'isOwner', 'owner', 'is_streamer', 'isStreamer', 'streamer', 'broadcaster',
    'is_broadcaster', 'isBroadcaster', 'host', 'is_host', 'isHost', 'channel_owner', 'channelOwner',
];
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const flagTrue = (value) => value === true || value === 1 || value === '1'
    || (typeof value === 'string' && value.trim().toLowerCase() === 'true');
const markerPresent = (value) => {
    if (value === undefined || value === null || value === false || value === '') return false;
    return typeof value !== 'string' || value.trim() !== '';
};
function anyFlag(obj, keys) { return keys.some((key) => has(obj, key) && flagTrue(obj[key])); }
function anyMarker(obj, keys) { return keys.some((key) => has(obj, key) && markerPresent(obj[key])); }

/**
 * Strict stored-metadata parse for eligibility: { ok:true, meta } for known absence (null, blank text,
 * JSON null, or a JSON object) and { ok:false } for malformed provenance (bad JSON, arrays, scalars).
 */
function metadataObject(raw) {
    if (raw == null) return { ok: true, meta: null };
    let meta = raw;
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) return { ok: true, meta: null };
        try { meta = JSON.parse(trimmed); } catch { return { ok: false, meta: null }; }
    }
    if (meta === null) return { ok: true, meta: null };
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return { ok: false, meta: null };
    return { ok: true, meta };
}

/** Parsed metadata object → canonical eligibility flags object, or null when none/known absence. */
function provenanceOf(meta) {
    if (!meta) return null;
    const out = {};
    let bot = anyFlag(meta, BOT_FLAG_KEYS);
    let source = null;
    for (const key of BOT_SOURCE_KEYS) {
        if (!has(meta, key) || typeof meta[key] !== 'string') continue;
        const value = meta[key].trim().toLowerCase();
        if (!BOT_SOURCES.has(value)) continue;
        bot = true;
        if (!source) source = value;
    }
    if (bot) out.bot = true;
    if (source) out.source = source;
    if (anyFlag(meta, OPT_OUT_FLAG_KEYS) || anyMarker(meta, OPT_OUT_MARKER_KEYS)) out.opted_out = true;
    if (anyFlag(meta, SYSTEM_FLAG_KEYS)) out.system = true;
    if (anyFlag(meta, DELETED_FLAG_KEYS) || anyMarker(meta, DELETED_MARKER_KEYS)) out.deleted = true;
    if (anyFlag(meta, HIDDEN_FLAG_KEYS) || anyMarker(meta, HIDDEN_MARKER_KEYS)) out.hidden = true;
    if (anyFlag(meta, FILTERED_FLAG_KEYS) || anyMarker(meta, FILTERED_MARKER_KEYS)) out.filtered = true;
    if (anyFlag(meta, EXPIRED_FLAG_KEYS) || anyMarker(meta, EXPIRY_KEYS)) out.expired = true;
    if (anyFlag(meta, OWNER_FLAG_KEYS)) out.owner = true;
    return Object.keys(out).length ? out : null;
}

/** Stored metadata JSON (or null) → sanitized JSON string of allowlisted eligibility provenance, or null. */
function metadataProvenance(raw) {
    const parsed = metadataObject(raw);
    if (!parsed.ok || !parsed.meta) return null;
    const out = provenanceOf(parsed.meta);
    return out ? JSON.stringify(out) : null;
}


function messageRow(r) {
    return {
        id: Number(r.id), user_id: num(r.user_id), anon_id: text(r.anon_id), username: text(r.username),
        message: String(r.message), message_type: r.message_type || 'chat', is_global: Number(r.is_global) ? 1 : 0,
        stream_id: num(r.stream_id), channel_user_id: num(r.channel_user_id), source_platform: text(r.source_platform),
        reply_to_id: num(r.reply_to_id), timestamp: String(r.timestamp || ''),
        metadata: metadataProvenance(r.metadata), is_deleted: Number(r.is_deleted) ? 1 : 0,
        is_filtered: Number(r.is_filtered) ? 1 : 0, auto_delete_at: text(r.auto_delete_at),
    };
}

// Public-history visibility: deleted, moderation-filtered and expired rows never leave the read API.
const MESSAGE_VISIBILITY = [
    'cm.is_deleted = 0',
    'COALESCE(cm.is_filtered, 0) = 0',
    "(cm.auto_delete_at IS NULL OR datetime(cm.auto_delete_at) > datetime('now'))",
].join(' AND ');

// Hidden relay identities are matched in SQL with relay-visibility.js's exact rules: platformOf(),
// fold(), the [platform] name / platform:name prefixes, and per-row scope (the stream's channel, the
// channel-owner lookup, Global when the line is unscoped, or unknown policy = hidden). Pushing the
// rules into SQL lets LIMIT fill with visible rows and keeps every read a constant number of SQL
// calls, even behind thousands of masked rows.
//
// The stored columns use COLLATE "C", whose lower() folds ASCII only; relay-visibility.js folds
// handles with Unicode String#toLowerCase() (YouTube display names are not ASCII). Explicitly using
// the ICU root collation gives SQL lower() the same full Unicode and contextual case mapping as JS
// (accented Latin, Cyrillic, Greek final sigma, İ/i, ẞ/ß) without loading rules into JS.
const RELAY_WS_CHARS = ' \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
const RELAY_WS_SQL = `'${RELAY_WS_CHARS}'`;
const RELAY_WS_CLASS = `[${RELAY_WS_CHARS}]`;
const RELAY_FOLD_COLLATE = 'COLLATE "und-x-icu"';
const relayTrim = (expr) => `btrim(${expr}, ${RELAY_WS_SQL})`;
const relayFold = (expr) => `lower((${relayTrim(expr)}) ${RELAY_FOLD_COLLATE})`;
// relay-visibility.js platformOf (Live's word, a newer Live's too) and taggedOf (a label in front of a name: listed only).
const relayPlatform = (expr, unknown = false) => require('./platforms').sqlCanon(relayFold(expr), { unknown });

/**
 * SQL predicate for hidden relay identities; failClosed masks every relay identity without reading
 * hidden_relay_users (used when the policy table cannot be read, keeping native chat readable).
 * Rules are matched by a correlated EXISTS scoped to this row's channel/Global scope, platform and
 * folded handle, so no unrelated-channel rules are fetched or bound into the query parameters.
 */
function relayIdentitySql(failClosed) {
    // Requires `chat_messages cm LEFT JOIN ctx_streams s LEFT JOIN ctx_channels c` in the FROM clause.
    const relayName = relayTrim("COALESCE(cm.username, '')");
    const bracketTag = `substring(${relayName} from '^\\[([A-Za-z]+)\\]')`;
    const colonTag = `substring(${relayName} from '^([A-Za-z]+):')`;
    const bracketMatch = `${relayName} ~ '^\\[[A-Za-z]+\\]${RELAY_WS_CLASS}*[^${RELAY_WS_CHARS}]'`;
    const colonMatch = `${relayName} ~ '^[A-Za-z]+:.+'`;
    const bracketPlatform = `CASE WHEN ${bracketMatch} THEN ${relayPlatform(bracketTag)} END`;
    const colonPlatform = `CASE WHEN ${colonMatch} THEN ${relayPlatform(colonTag)} END`;
    const rowPlatformExpr = `COALESCE(${relayPlatform("COALESCE(cm.source_platform, '')", true)}, ${bracketPlatform}, ${colonPlatform})`;
    const bracketHandle = relayFold(`substring(${relayName} from '^\\[[A-Za-z]+\\](.*)$')`);
    const colonHandle = relayFold(`substring(${relayName} from '^[A-Za-z]+:(.*)$')`);
    const rowHandle = `CASE WHEN ${bracketPlatform} IS NOT NULL THEN ${bracketHandle} WHEN ${colonPlatform} IS NOT NULL THEN ${colonHandle} ELSE ${relayFold(relayName)} END`;
    const streamChannel = 'CASE WHEN s.channel_id > 0 THEN s.channel_id END';
    const owner = 'COALESCE(CASE WHEN s.user_id > 0 THEN s.user_id END, CASE WHEN cm.channel_user_id > 0 THEN cm.channel_user_id END)';
    const scope = `COALESCE(${streamChannel}, CASE WHEN c.id > 0 THEN c.id END)`;
    const unknownPolicy = `(${scope} IS NULL AND (COALESCE(cm.stream_id, 0) > 0 OR ${owner} IS NOT NULL))`;
    // A line of the platform whose support was removed has no platform here (platforms.js canon() is ''), so it would read as
    // OpenVibe's own and pass every hidden name: it is shown to nobody until the mover takes it (server/db/frozen-rs.js).
    const goneLine = require('../db/frozen-rs').lineSql('cm');
    if (failClosed) return { platform: rowPlatformExpr, visible: `NOT (${rowPlatformExpr} IS NOT NULL) AND NOT ${goneLine}` };
    const ruleMatch = `EXISTS (SELECT 1 FROM hidden_relay_users h
        WHERE (h.channel_id IS NULL OR h.channel_id = ${scope})
          AND ${relayPlatform('h.platform', true)} = ${rowPlatformExpr}
          AND ${relayFold('h.external_username')} = ${rowHandle})`;
    return { platform: rowPlatformExpr, visible: `NOT (${rowPlatformExpr} IS NOT NULL AND (${unknownPolicy} OR ${ruleMatch})) AND NOT ${goneLine}` };
}

const relayVisibilitySql = (failClosed = false) => relayIdentitySql(failClosed).visible;

const MESSAGE_FROM = 'chat_messages cm LEFT JOIN ctx_streams s ON s.id = cm.stream_id AND cm.stream_id > 0 LEFT JOIN ctx_channels c ON c.user_id = COALESCE(CASE WHEN s.user_id > 0 THEN s.user_id END, CASE WHEN cm.channel_user_id > 0 THEN cm.channel_user_id END)';

async function messages(req) {
    const q = query(req, { ...MESSAGE_FILTERS, after_id: 'id', before_id: 'id', limit: 'id', tail: 'flag', types: 'types' });
    const filters = Object.keys(MESSAGE_FILTERS).filter((k) => q[k] != null);
    if (filters.length !== 1) bad('Give exactly one of channel_user_id, stream_id, user_id, anon_id, username or id');
    const field = filters[0];
    const where = [`cm.${field} = ?`];
    const params = [q[field]];
    if (q.types) { where.push(`cm.message_type IN (${q.types.map(() => '?').join(', ')})`); params.push(...q.types); }

    if (field === 'id') {
        // A point read is not a continuation: only a visible row answers with its id as max_id; a
        // missing/deleted/filtered/expired/relay-hidden point row answers {messages:[], max_id:null}.
        const read = async (relaySql) => db.all(
            `SELECT ${MESSAGE_COLUMNS} FROM ${MESSAGE_FROM}
                WHERE ${[...where, MESSAGE_VISIBILITY, relaySql].join(' AND ')} LIMIT 1`, params);
        let rows;
        try { rows = await read(relayVisibilitySql(false)); }
        catch { rows = await read(relayVisibilitySql(true)); }
        const row = rows[0] || null;
        const max_id = row ? Number(row.id) : null;
        if (q.tail || !row) return { messages: [], max_id };
        const rowId = Number(row.id);
        if ((q.after_id != null && !(rowId > q.after_id)) || (q.before_id != null && !(rowId < q.before_id))) {
            return { messages: [], max_id };
        }
        return { messages: [messageRow(row)], max_id };
    }

    // Opaque raw high-water boundary for the exact filter and types, ignoring visibility and relay
    // masking: monotonic across hide/unhide, expiry, filtering, soft deletion and cold starts. It
    // never reveals hidden content, handles or row shapes.
    const rawWhere = [`${field} = ?`];
    const rawParams = [q[field]];
    if (q.types) { rawWhere.push(`message_type IN (${q.types.map(() => '?').join(', ')})`); rawParams.push(...q.types); }
    if (q.tail) {
        const maxRow = await db.get(`SELECT MAX(id) AS id FROM chat_messages WHERE ${rawWhere.join(' AND ')}`, rawParams);
        return { messages: [], max_id: num(maxRow && maxRow.id) };
    }

    const pageWhere = [...where];
    const pageParams = [...params];
    if (q.after_id != null) { pageWhere.push('cm.id > ?'); pageParams.push(q.after_id); }
    if (q.before_id != null) { pageWhere.push('cm.id < ?'); pageParams.push(q.before_id); }
    // after_id pages forward (oldest first); otherwise newest first, back from before_id.
    const order = q.after_id != null ? 'ASC' : 'DESC';
    const lim = limit(q.limit, 100, MAX_MESSAGES);
    // One statement gives the watermark, visibility predicates, relay-rule lookup and page rows one
    // MVCC snapshot: a concurrent insert/hide/unhide/expiry cannot split max_id from the page.
    const readPage = async (relaySql) => db.all(
        `WITH raw AS (SELECT MAX(id) AS id FROM chat_messages WHERE ${rawWhere.join(' AND ')})
         SELECT raw.id AS __max_id, p.*
         FROM raw
         LEFT JOIN LATERAL (
             SELECT ${MESSAGE_COLUMNS} FROM ${MESSAGE_FROM}
             WHERE ${[...pageWhere, MESSAGE_VISIBILITY, relaySql].join(' AND ')}
             ORDER BY cm.id ${order} LIMIT ?
         ) p ON TRUE
         ORDER BY p.id ${order}`,
        [...rawParams, ...pageParams, lim]);
    let rows;
    try { rows = await readPage(relayVisibilitySql(false)); }
    catch { rows = await readPage(relayVisibilitySql(true)); }
    return {
        messages: rows.filter((r) => r.id != null).map(messageRow),
        max_id: num(rows[0] && rows[0].__max_id),
    };
}

// The delete precheck needs the stored scope, not a second history reader.
async function moderationMessageScope(req) {
    if (req.principal?.sub !== 'svc:live' || req.principal.person != null) {
        const err = new Error('Only the Live moderation service may read a message scope');
        err.status = 403;
        throw err;
    }
    const { id: messageId } = query(req, { id: 'id' });
    if (messageId == null) bad('Give id');
    const row = await db.get('SELECT id, stream_id, channel_user_id FROM chat_messages WHERE id = ? AND is_deleted = 0', [messageId]);
    return { scope: row ? { id: num(row.id), stream_id: num(row.stream_id), channel_user_id: num(row.channel_user_id) } : null };
}

// ── N2b: DM block state ──
/** Live's call-invite check: has either user blocked the other, in Chat or on the network? */
async function dmBlockState(req) {
    const q = query(req, { a: 'id', b: 'id' });
    if (q.a == null || q.b == null) bad('a and b are required');
    if (q.a === q.b) bad('a and b must differ');
    return { blocked: await dm.isBlockedEither(q.a, q.b) };
}

/** Network's presence privacy rule: which candidates share a conversation with `subject`. */
async function dmPeers(req) {
    const b = req.body;
    if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some((k) => !['subject', 'candidates'].includes(k))) bad('Invalid fields');
    if (typeof b.subject !== 'string' || !/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(b.subject)) bad('Invalid subject');
    if (!Array.isArray(b.candidates) || b.candidates.length > 100) bad('candidates must be an array of at most 100 subjects');
    const candidates = [...new Set(b.candidates)];
    if (!candidates.every((c) => typeof c === 'string' && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(c))) bad('Invalid candidates');
    if (candidates.includes(b.subject)) bad('a person is not their own peer');
    if (!candidates.length) return { subject: b.subject, peers: [] };
    // A shared conversation is a DM relationship, direct or group (a group is at most 20 people).
    const rows = await db.all(`SELECT DISTINCT p2.subject_id AS peer
        FROM dm_participants p1
        JOIN dm_participants p2 ON p2.conversation_id = p1.conversation_id
        WHERE p1.subject_id = ? AND p2.subject_id <> ? AND p2.subject_id = ANY(?)`, [b.subject, b.subject, candidates]);
    return { subject: b.subject, peers: rows.map((r) => r.peer).filter(Boolean) };
}

// ── N3: timeline ──
// People's chat only: Live's AI viewers (source_platform 'ai') are left out, so their chatter never makes a "spike" the
// AI then clips (item 151, C07: AI clips are excluded from human signals).
async function timeline(req) {
    const q = query(req, { channel_user_id: 'id', stream_id: 'id', since: 'ms', until: 'ms', bucket_ms: 'id' });
    if ((q.channel_user_id == null) === (q.stream_id == null)) bad('Give channel_user_id or stream_id');
    if (q.since == null || q.bucket_ms == null) bad('since and bucket_ms are required');
    const until = q.until == null ? Date.now() : q.until;
    if (until <= q.since) bad('until must be after since');
    if (q.bucket_ms < 1000 || (until - q.since) / q.bucket_ms > MAX_BUCKETS) bad('Invalid bucket_ms');
    const col = q.channel_user_id != null ? 'channel_user_id' : 'stream_id';
    // Buckets start at since: bucket n covers [since + n·bucket_ms, since + (n+1)·bucket_ms).
    // people: the different chatters in the bucket (CHATTER: a user, an anonymous viewer or a relayed name, once each).
    // Live's VOD clip cutter reads 12+ messages from 3+ people as a reacted room (item 151, C08).
    const rows = await db.all(
        `SELECT n, COUNT(*) AS count, COUNT(DISTINCT chatter) AS people, MAX(id) AS max_id FROM (
            SELECT id, ${CHATTER} AS chatter, floor((extract(epoch FROM ov_ts(timestamp)) * 1000 - ?) / ?)::bigint AS n
            FROM chat_messages
            WHERE ${col} = ? AND is_deleted = 0 AND timestamp >= ? AND timestamp < ?
              AND COALESCE(source_platform, '') <> 'ai') m
         WHERE n IS NOT NULL AND n >= 0 GROUP BY n ORDER BY n`,
        [q.since, q.bucket_ms, q[col], sqlTime(q.since), sqlTime(until)]);
    return {
        buckets: rows.map((r) => ({ t: q.since + Number(r.n) * q.bucket_ms, count: Number(r.count), ...(Number(r.people) > 0 ? { people: Number(r.people) } : {}) })),
        max_id: rows.length ? Math.max(...rows.map((r) => Number(r.max_id))) : null,
    };
}

/** How many people chatted for the first time in [since, until) (12-16, the owner on Live's Happening Now:
 *  first-time chatters). A person counts only when their EARLIEST first_chat_at across every channel falls in
 *  the window — someone who has chatted for months and finds a new channel this week is not a first-time
 *  chatter, however new that channel is to them. `channel_firsts` is the plainer row count behind it (first
 *  chats in a channel, old hands finding new channels included). Banned signed-in chatters are left out through
 *  the ctx_users projection (which carries Live's is_banned); Chat holds no is_test flag (USER_COLS in
 *  live-context.js), so test accounts cannot be left out here — an honest count of the records Chat has, said
 *  so in the answer's callers. */
async function firstChats(req) {
    const q = query(req, { since: 'ms', until: 'ms' });
    if (q.since == null) bad('since is required');
    const until = q.until == null ? Date.now() : q.until;
    if (until <= q.since) bad('until must be after since');
    if (dayCount(q.since, until) > MAX_SERIES_DAYS) bad('Invalid window');
    const notBanned = `NOT EXISTS (SELECT 1 FROM ctx_users u WHERE COALESCE(u.is_banned, 0) <> 0 AND s.chatter_key = 'user:' || u.id::text)`;
    const row = await db.get(
        `SELECT (SELECT COUNT(*) FROM (SELECT s.chatter_key FROM stream_first_chats s
                        WHERE ${notBanned}
                        GROUP BY s.chatter_key HAVING MIN(s.first_chat_at) >= ? AND MIN(s.first_chat_at) < ?) people) AS firsts,
                (SELECT COUNT(*) FROM stream_first_chats s
                 WHERE s.first_chat_at >= ? AND s.first_chat_at < ? AND ${notBanned}) AS channel_firsts`,
        [sqlTime(q.since), sqlTime(until), sqlTime(q.since), sqlTime(until)]);
    return { firsts: Number(row && row.firsts) || 0, channel_firsts: Number(row && row.channel_firsts) || 0 };
}

/** Live's welcome check: has this identity ever chatted in this channel (stream_first_chats)? */
async function firstChat(req) {
    const q = query(req, { channel_id: 'id', identity: 160 });
    if (q.channel_id == null) bad('channel_id is required');
    // Same key shapes internal-ingress records: user:<id>, anon:<anonId>, ext:<prefixed username>.
    if (!/^(?:user|anon|ext):./.test(String(q.identity || ''))) bad('Invalid identity');
    const row = await db.get('SELECT 1 AS present FROM stream_first_chats WHERE chatter_key = ? AND channel_user_id = ?',
        [q.identity, q.channel_id]);
    return { first: !row };
}

// ── N4: moderation queues ──
function pendingIpRow(r) {
    return {
        id: Number(r.id), channel_id: Number(r.channel_id), stream_id: num(r.stream_id), ip_address: String(r.ip_address),
        user_id: num(r.user_id), anon_id: text(r.anon_id), username: text(r.username), message: String(r.message),
        status: r.status || 'pending', reviewed_by: num(r.reviewed_by), created_at: text(r.created_at),
    };
}
function relayUserRow(r) {
    return {
        id: Number(r.id), channel_id: num(r.channel_id), platform: String(r.platform), external_username: String(r.external_username),
        action: r.action || 'hide', reason: text(r.reason), created_by: num(r.created_by),
        created_by_username: text(r.created_by_username), created_at: text(r.created_at),
    };
}
const RELAY_SELECT = `SELECT h.*, u.username AS created_by_username
    FROM hidden_relay_users h LEFT JOIN ctx_users u ON u.id = h.created_by`;

async function pendingIp(req) {
    const q = query(req, { channel_id: 'id', limit: 'id' });
    if (q.channel_id == null) bad('channel_id is required');
    const rows = await db.all(
        `SELECT * FROM pending_ip_messages WHERE channel_id = ? AND status = 'pending' ORDER BY created_at ASC, id ASC LIMIT ?`,
        [q.channel_id, limit(q.limit, 50, MAX_ROWS)]);
    return { pending_ip: rows.map(pendingIpRow) };
}

async function relayUsers(req) {
    const q = query(req, { channel_id: 'id', limit: 'id' });
    if (q.channel_id == null) bad('channel_id is required');
    const rows = await db.all(
        `${RELAY_SELECT} WHERE h.channel_id = ? OR h.channel_id IS NULL ORDER BY h.created_at DESC, h.id DESC LIMIT ?`,
        [q.channel_id, limit(q.limit, 100, MAX_ROWS)]);
    return { relay_users: rows.map(relayUserRow) };
}

async function relayUser(req) {
    query(req, {});
    const relayId = /^\d{1,16}$/.test(req.params.id) ? Number(req.params.id) : NaN;
    if (!id(relayId)) bad('Invalid id');
    const row = await db.get(`${RELAY_SELECT} WHERE h.id = ?`, [relayId]);
    return { relay_user: row ? relayUserRow(row) : null };
}

async function ttsOverride(req) {
    const q = query(req, { identity_key: 120 });
    const key = String(q.identity_key || '').trim().toLowerCase();
    if (!key) bad('identity_key is required');
    const r = await db.get('SELECT * FROM tts_voice_overrides WHERE identity_key = ?', [key]);
    return {
        tts_override: r ? {
            identity_key: String(r.identity_key), voice: text(r.voice), pitch: num(r.pitch), speed: num(r.speed),
            gap: num(r.gap) || 0, voice_id: r.voice_id ? text(r.voice_id) : null, rate: r.rate == null ? 1 : Number(r.rate),
            semitones: r.semitones == null ? 0 : Number(r.semitones), set_by: num(r.set_by), updated_at: text(r.updated_at),
        } : null,
    };
}

/**
 * The admin voice editor's data (12-02): the person's voice now (the admin's, or the one assigned to them), every
 * catalog voice, the plain voices and the bounds, so Live's editor offers all of it and Chat clamps what is saved.
 */
async function ttsVoiceEditor(req) {
    const q = query(req, { identity_key: 120 });
    const key = String(q.identity_key || '').trim().toLowerCase();
    if (!key) bad('identity_key is required');
    const tts = require('./tts-engine');
    const override = await tts.overrideFor(key);
    const auto = tts.autoUserVoiceParams(key);
    const strip = (p) => { const { _voiceInList, ...rest } = p; return rest; };
    return {
        identity_key: key, is_override: !!override,
        params: strip(override || tts.clampVoiceParams(auto)), auto: strip(tts.clampVoiceParams(auto)),
        voices: tts.PER_USER_BASE_VOICES, catalog: tts.voiceCatalogList(), bounds: tts.VOICE_BOUNDS,
    };
}
/** A preview clip of a voice as the editor has it set, nothing saved: { audio, mimeType }. */
async function ttsPreview(req) {
    const b = req.body || {};
    const text = String(b.text || 'Hey there, this is how I sound on the site!').slice(0, 160);
    const r = await require('./tts-engine').synthesizeWithParams(text, b.params || {});
    if (!r || !r.audio) bad('That voice could not speak right now');
    return { audio: r.audio, mimeType: r.mimeType || 'audio/mpeg' };
}

/** S7: how many listed watch parties a public agent stream has. A count only: no host, member or name. */
async function partyCount(req) {
    const q = query(req, { agent_stream: 40 });
    const streamId = String(q.agent_stream || '');
    if (!/^ags_[0-9A-HJKMNP-TV-Z]{26}$/.test(streamId)) bad('Invalid agent_stream');
    const row = await db.get('SELECT COUNT(*) AS n FROM room_parties p JOIN rooms r ON r.id = p.room_id WHERE p.agent_stream_id = ? AND p.listed IS TRUE AND p.ended_at IS NULL AND r.archived_at IS NULL', [streamId]);
    return { ok: true, count: Number(row && row.n) || 0 };
}

// ── N5: channel sounds ──
function soundRow(r) {
    return {
        id: Number(r.id), channel_owner_id: Number(r.channel_owner_id), command: String(r.command), url: String(r.url),
        mime: text(r.mime), duration_seconds: num(r.duration_seconds), created_by: num(r.created_by),
        created_by_name: text(r.created_by_name), media_url: text(r.media_url), media_asset_id: num(r.media_asset_id),
    };
}

async function countSounds(ownerId) {
    if (ownerId == null) bad('channel_owner_id is required');
    const r = await db.get('SELECT COUNT(*) AS n FROM channel_sounds WHERE channel_owner_id = ?', [ownerId]);
    return { count: Number(r.n) };
}
const soundCount = (req) => countSounds(query(req, { channel_owner_id: 'id' }).channel_owner_id);

/** ?channel_owner_id → { count }; ?pending_asset=1 → { sounds } not yet uploaded to Media (oldest first). */
async function sounds(req) {
    const q = query(req, { channel_owner_id: 'id', pending_asset: 'flag', after_id: 'id', limit: 'id' });
    if (!q.pending_asset) {
        if (q.after_id != null || q.limit != null) bad('after_id and limit page pending_asset=1');
        return countSounds(q.channel_owner_id);
    }
    const where = ['media_asset_id IS NULL'];
    const params = [];
    if (q.channel_owner_id != null) { where.push('channel_owner_id = ?'); params.push(q.channel_owner_id); }
    if (q.after_id != null) { where.push('id > ?'); params.push(q.after_id); }
    const rows = await db.all(`SELECT * FROM channel_sounds WHERE ${where.join(' AND ')} ORDER BY id LIMIT ?`,
        [...params, limit(q.limit, 100, MAX_ROWS)]);
    return { sounds: rows.map(soundRow) };
}

/** Live's asset sync uploaded the file to Media: record where. Repeating the same write is a no-op 200. */
async function soundAsset(req) {
    const b = req.body;
    if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some((k) => !['id', 'media_url', 'media_asset_id'].includes(k))) bad('Invalid fields');
    if (!id(b.id) || !id(b.media_asset_id) || typeof b.media_url !== 'string' || !b.media_url || b.media_url.length > 2048) bad('Invalid sound asset');
    const r = await db.run('UPDATE channel_sounds SET media_url = ?, media_asset_id = ? WHERE id = ?', [b.media_url, b.media_asset_id, b.id]);
    if (!r.changes) { const e = new Error('Sound not found'); e.status = 404; throw e; }
    return {};
}

/** Live's getChannelSoundByCommand: the approved sound a !command plays, picked at random, or 404. */
async function soundByCommand(req) {
    const q = query(req, { channel_id: 'id', command: 120 });
    if (q.channel_id == null) bad('channel_id is required');
    const command = String(q.command || '').trim().toLowerCase().replace(/^!+/, '');
    if (!command) bad('command is required');
    const row = await db.get(
        'SELECT * FROM channel_sounds WHERE channel_owner_id = ? AND command = ? AND is_approved = 1 ORDER BY RANDOM() LIMIT 1',
        [q.channel_id, command]);
    if (!row) { const e = new Error('Sound not found'); e.status = 404; throw e; }
    return { sound: soundRow(row) };
}

async function archiveRemovalRequests(req) {
    const raw = req.query || {};
    if (Object.keys(raw).some((k) => !['status', 'limit', 'cursor'].includes(k))) bad('Invalid parameter');
    const status = raw.status === undefined ? 'open' : String(raw.status);
    if (!['open', 'removed', 'declined'].includes(status)) bad('Invalid status');
    let limit = 50;
    if (raw.limit !== undefined) {
        if (typeof raw.limit !== 'string' || !/^\d{1,3}$/.test(raw.limit)) bad('Invalid limit');
        limit = Number(raw.limit);
        if (limit < 1 || limit > 100) bad('Invalid limit');
    }
    let cursor = null;
    if (raw.cursor !== undefined) {
        if (typeof raw.cursor !== 'string' || !/^\d{1,16}$/.test(raw.cursor) || Number(raw.cursor) < 1 || !Number.isSafeInteger(Number(raw.cursor))) bad('Invalid cursor');
        cursor = raw.cursor;
    }
    const out = await require('../archive/removal').createRemovalRequests({ database: db }).list({ status, limit, cursor });
    if (!out.ok) bad(out.error === 'cursor' ? 'Invalid cursor' : 'Invalid request');
    return { requests: out.requests, next_cursor: out.next_cursor || null };
}

// Chat's mirror proves stream identity/freshness, not Live's publication policy. Only direct Live
// may call this after its authoritative public/AI-permission check, which it must repeat on receipt.
const REALISM_AGE_MS = 5 * 60_000;
const REALISM_MIRROR_AGE_MS = 30_000; // Live context normally refreshes active broadcasts every 10 s.
const REALISM_FLAGS = [...OPT_OUT_FLAG_KEYS, ...SYSTEM_FLAG_KEYS, ...DELETED_FLAG_KEYS, ...HIDDEN_FLAG_KEYS,
    ...FILTERED_FLAG_KEYS, ...EXPIRED_FLAG_KEYS, ...OWNER_FLAG_KEYS];
const REALISM_MARKERS = [...OPT_OUT_MARKER_KEYS, ...DELETED_MARKER_KEYS, ...HIDDEN_MARKER_KEYS,
    ...FILTERED_MARKER_KEYS, ...EXPIRY_KEYS];
const REALISM_ASSISTANT = ['assistant', 'is_assistant', 'isAssistant', 'vibe', 'is_vibe', 'isVibe'];
const sqlKeys = (keys) => keys.map((k) => `'${k}'`).join(', ');
const metaFlag = (keys) => `(kv.key IN (${sqlKeys(keys)}) AND COALESCE(lower(btrim(kv.value #>> '{}')), '') NOT IN ('', '0', 'false'))`;
// Chat's timestamps are text in UTC. Compare the exact start including milliseconds; reject
// malformed timestamps instead of accepting an implicit date, timezone offset or a recycled scope.
const utcTextMs = (col) => `CASE WHEN ${col} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,3})?(Z|[+]00:00)?$'
    AND pg_input_is_valid(${col}, 'timestamp without time zone')
    THEN (EXTRACT(EPOCH FROM (${col}::timestamp AT TIME ZONE 'UTC')) * 1000)::bigint END`;

async function viewerRealismCohorts(req) {
    const spec = { stream_id: 'id', channel_user_id: 'id', started_at_ms: 'id', limit: 'id' };
    if (Object.keys(req.query).some((k) => !Object.hasOwn(spec, k))) bad('Invalid cohort parameter');
    const q = query(req, spec);
    if (q.stream_id == null || q.channel_user_id == null || q.started_at_ms == null) bad('Give stream_id, channel_user_id and started_at_ms');
    if (q.started_at_ms > Date.now() || q.limit > MAX_MESSAGES) bad('Invalid start or limit');
    const max = q.limit ?? 100;
    const relay = relayIdentitySql(false);
    // Both cohorts, consent, moderation, relay policy and the *delivered* Live ingress receipt
    // use one statement snapshot. No read of a generic history page or last-good result.
    const snapshot = await db.get(`WITH bounds AS (
        SELECT ?::bigint AS stream_id, ?::bigint AS owner_id, ?::bigint AS started_ms,
          (EXTRACT(EPOCH FROM statement_timestamp()) * 1000)::bigint AS observed_ms
    ), scope AS (
        SELECT b.*, s.synced_at BETWEEN b.observed_ms - ${REALISM_MIRROR_AGE_MS} AND b.observed_ms + 5000 AS fresh
        FROM bounds b JOIN ctx_streams s ON s.id = b.stream_id AND s.user_id = b.owner_id
        WHERE s.is_live = 1 AND s.ended_at IS NULL AND (${utcTextMs('s.started_at')}) = b.started_ms
    ), visible AS (
        SELECT cm.id, cm.user_id, cm.anon_id, cm.username, cm.message, cm.timestamp,
          cm.source_platform, ${relay.platform} AS relay_platform,
          CASE WHEN cm.metadata IS NULL OR btrim(cm.metadata) IN ('', 'null') THEN '{}'::jsonb
               WHEN cm.metadata IS JSON OBJECT THEN cm.metadata::jsonb END AS meta
        FROM scope p JOIN chat_messages cm ON cm.stream_id = p.stream_id AND cm.channel_user_id = p.owner_id
        JOIN ctx_streams s ON s.id = p.stream_id
        LEFT JOIN ctx_channels c ON c.user_id = p.owner_id
        LEFT JOIN ctx_users u ON u.id = cm.user_id
        WHERE p.fresh IS TRUE
          AND cm.message_type = 'chat' AND cm.is_global = 0 AND cm.is_deleted = 0 AND cm.is_filtered = 0 AND cm.deleted_at IS NULL
          AND (cm.auto_delete_at IS NULL OR (${utcTextMs('cm.auto_delete_at')}) > p.observed_ms)
          AND cm.timestamp >= to_char(to_timestamp(GREATEST(p.started_ms, p.observed_ms - ${REALISM_AGE_MS}) / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
          AND (${utcTextMs('cm.timestamp')}) BETWEEN GREATEST(p.started_ms, p.observed_ms - ${REALISM_AGE_MS}) AND p.observed_ms
          AND char_length(btrim(cm.username)) BETWEEN 1 AND 120 AND char_length(btrim(cm.message)) BETWEEN 1 AND 2000
          AND (cm.user_id IS NULL OR (cm.user_id <> p.owner_id AND u.is_banned = 0 AND NOT EXISTS (
            SELECT 1 FROM person_chat_memory_settings pref WHERE pref.user_id = cm.user_id
            AND (pref.opted_out IS DISTINCT FROM 0 OR cm.id <= pref.resume_after_id))))
          AND ${relay.visible}
    ), classified AS (
        SELECT v.id, v.username, v.message, v.timestamp, v.relay_platform, v.meta ->> 'source' AS producer,
          CASE WHEN v.meta ->> 'bot_id' ~ '^[1-9][0-9]{0,15}$' THEN (v.meta ->> 'bot_id')::bigint END AS bot_id,
          CASE WHEN v.source_platform = 'ai' AND v.user_id IS NULL AND COALESCE(v.anon_id, '') = ''
              AND v.meta -> 'bot' = '1'::jsonb AND v.meta ->> 'source' IN ('ambient', 'clone')
              AND NOT EXISTS (SELECT 1 FROM jsonb_each(v.meta) kv
                WHERE ${metaFlag(REALISM_ASSISTANT)} OR
                  (kv.key IN ('role', 'origin', 'kind', 'source_platform', 'sourcePlatform')
                    AND lower(btrim(kv.value #>> '{}')) NOT IN ('', 'ai', 'bot', 'ambient', 'clone')))
              AND EXISTS (SELECT 1 FROM chat_ingress_applied r, scope p
                WHERE r.principal = 'svc:live' AND r.family = 'messages' AND r.delivered = 1
                  AND (CASE WHEN r.result IS JSON OBJECT THEN r.result::jsonb ->> 'id' END) = v.id::text
                  AND (CASE WHEN r.result IS JSON OBJECT THEN r.result::jsonb ->> 'stream_id' END) = p.stream_id::text
                  AND (CASE WHEN r.result IS JSON OBJECT THEN r.result::jsonb ->> 'channel_user_id' END) = p.owner_id::text)
            THEN 'bot'
            WHEN (COALESCE(v.source_platform, '') = '' AND (v.user_id IS NOT NULL OR NULLIF(btrim(v.anon_id), '') IS NOT NULL OR v.relay_platform IS NOT NULL)
                OR v.relay_platform IS NOT NULL AND ${relayPlatform('v.source_platform', true)} IS NOT NULL)
              AND NOT EXISTS (SELECT 1 FROM jsonb_each(v.meta) kv
                WHERE ${metaFlag(BOT_FLAG_KEYS)} OR
                  (kv.key IN ('bot_id', 'botId') AND NULLIF(btrim(kv.value #>> '{}'), '') IS NOT NULL) OR
                  (kv.key IN (${sqlKeys(BOT_SOURCE_KEYS)}, 'role') AND lower(btrim(kv.value #>> '{}')) IN
                    ('ai', 'bot', 'vibe', 'vibe-voice', 'assistant', 'ambient', 'clone', 'viewer-bot')))
            THEN 'human' END AS cohort
        FROM visible v
        WHERE v.meta IS NOT NULL AND NOT EXISTS (SELECT 1 FROM jsonb_each(v.meta) kv
          WHERE ${metaFlag(REALISM_FLAGS)} OR
            (kv.key IN (${sqlKeys(REALISM_MARKERS)}) AND COALESCE(btrim(kv.value #>> '{}'), '') NOT IN ('', 'false')))
    )
    SELECT p.fresh,
      COALESCE((SELECT jsonb_agg(to_jsonb(m) ORDER BY m.timestamp DESC, m.id DESC)
        FROM (SELECT id, username, message, timestamp, relay_platform FROM classified
          WHERE cohort = 'human' ORDER BY timestamp DESC, id DESC LIMIT ?) m), '[]'::jsonb) AS humans,
      COALESCE((SELECT jsonb_agg(to_jsonb(m) ORDER BY m.timestamp DESC, m.id DESC)
        FROM (SELECT id, username, message, timestamp, producer, bot_id FROM classified
          WHERE cohort = 'bot' AND bot_id BETWEEN 1 AND 9007199254740991
          ORDER BY timestamp DESC, id DESC LIMIT ?) m), '[]'::jsonb) AS bots
    FROM scope p`, [q.stream_id, q.channel_user_id, q.started_at_ms, max, max]);
    if (!snapshot) throw Object.assign(new Error('No matching active broadcast'), { status: 404 });
    if (snapshot.fresh !== true) throw Object.assign(new Error('Broadcast state is unavailable'), { status: 503 });
    const base = { stream_id: q.stream_id, channel_user_id: q.channel_user_id, message_type: 'chat' };
    const sample = (m) => ({ ...base, id: Number(m.id), username: m.username, message: m.message, timestamp: m.timestamp });
    return {
        stream_id: q.stream_id, channel_user_id: q.channel_user_id, started_at_ms: q.started_at_ms,
        humans: snapshot.humans.map((m) => ({ ...sample(m), source_platform: m.relay_platform })),
        bots: snapshot.bots.map((m) => ({ ...sample(m), source_platform: 'ai', metadata: { bot: 1, bot_id: Number(m.bot_id), source: m.producer } })),
    };
}

// "Show chat in my language" on the way out (reader-translate.js): OpenRestream sends a line on to a platform in the language
// the streamer picked for it, so it asks by Chat's line ids. The same answer a reader's page gets: only public lines, never one
// Global holds back, a model only where the streamer's switch is on and within the stream's budget, and a kept translation
// only while that switch is on. A line missing from `translations` goes out as it was said. 503 until CHAT_READER_TRANSLATION=1.
async function translations(req) {
    const readerTranslate = require('./reader-translate');
    if (!readerTranslate.enabled()) throw Object.assign(new Error('Reader translation is not enabled'), { status: 503 });
    const b = req.body;
    if (!b || typeof b !== 'object' || Array.isArray(b)) bad('Give lang and ids');
    for (const k of Object.keys(b)) if (k !== 'lang' && k !== 'ids') bad(`Invalid field ${k}`);
    const lang = typeof b.lang === 'string' ? readerTranslate.langOf(b.lang) : null;
    if (!lang) bad('lang is a language code like en or es');
    if (!Array.isArray(b.ids) || !b.ids.length || b.ids.length > readerTranslate.MAX_IDS || !b.ids.every(id)) {
        bad(`ids is a list of 1 to ${readerTranslate.MAX_IDS} message ids`);
    }
    return { lang, translations: await readerTranslate.lines(b.ids, lang) };
}

const router = express.Router();
router.post('/stats', serviceAuth.guard('chat.stats.read'), route('stats', stats));
router.get('/messages', serviceAuth.guard('chat.messages.read'), route('messages', messages));
router.get('/viewer-realism/cohorts', (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    res.vary('Authorization');
    next();
}, serviceAuth.guard('chat.messages.read'), route('viewer-realism-cohorts', async (req) => {
    if (req.principal?.sub !== 'svc:live' || req.principal.person != null) {
        throw Object.assign(new Error('Only the Live service may read viewer realism cohorts'), { status: 403 });
    }
    if (process.env.OV_CHAT_VIEWER_REALISM_READS !== '1') {
        throw Object.assign(new Error('Viewer realism cohorts are not enabled'), { status: 503 });
    }
    return await viewerRealismCohorts(req);
}));
router.get('/viewer-style/messages', (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    res.vary('Authorization');
    next();
}, serviceAuth.guard('chat.messages.read'), route('viewer-style-messages', async (req) => {
    if (req.principal?.sub !== 'svc:live' || req.principal.person != null) {
        const err = new Error('Only the Live service may read viewer style messages');
        err.status = 403;
        throw err;
    }
    // Keep rollout fail-closed until the Chat filter writer fixes in #988 are deployed.
    if (process.env.OV_CHAT_VIEWER_STYLE_READS !== '1') {
        const err = new Error('Viewer style messages are not enabled');
        err.status = 503;
        throw err;
    }
    const q = query(req, { stream_id: 'id', channel_user_id: 'id', limit: 'id' });
    if (q.stream_id == null || q.channel_user_id == null) bad('Give stream_id and channel_user_id');
    return await require('./viewer-style-reads').messages(q.stream_id, q.channel_user_id, limit(q.limit, 100, MAX_MESSAGES));
}));
router.get('/dm/block-state', serviceAuth.guard('chat.messages.read'), route('dm-block-state', dmBlockState));
router.post('/dm/peers', serviceAuth.guard('chat.dm.peers.read'), async (req, res) => {
    try { res.json(await dmPeers(req)); }
    catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('[ChatReads] dm-peers:', err);
        res.status(503).json({ error: 'Chat read unavailable' });
    }
});
router.get('/timeline', serviceAuth.guard('chat.analysis.read'), route('timeline', timeline));
router.get('/first-chat', serviceAuth.guard('chat.analysis.read'), route('first-chat', firstChat));
router.get('/first-chats', serviceAuth.guard('chat.analysis.read'), route('first-chats', firstChats));
const queue = serviceAuth.guard('chat.moderation.queue.read');
router.get('/moderation/message-scope', (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    res.vary('Authorization');
    next();
}, serviceAuth.guard('chat.moderation.write'), route('moderation-message-scope', moderationMessageScope));
router.get('/moderation/pending-ip', queue, route('pending-ip', pendingIp));
router.get('/moderation/relay-users', queue, route('relay-users', relayUsers));
router.get('/moderation/relay-users/:id', queue, route('relay-user', relayUser));
router.get('/moderation/tts-override', queue, route('tts-override', ttsOverride));
router.get('/moderation/archive-removal-requests', queue, route('archive-removal-requests', archiveRemovalRequests));
router.get('/moderation/tts-voice', queue, route('tts-voice', ttsVoiceEditor));
router.post('/moderation/tts-preview', queue, express.json({ limit: '8kb' }), route('tts-preview', ttsPreview));
router.get('/parties/count', serviceAuth.guard('chat.messages.read'), route('party-count', partyCount));
router.get('/sounds', serviceAuth.guard('chat.sounds.read'), route('sounds', sounds));
router.get('/sounds/count', serviceAuth.guard('chat.sounds.read'), route('sound-count', soundCount));
router.get('/sounds/by-command', serviceAuth.guard('chat.sounds.read'), route('sound-by-command', soundByCommand));
router.post('/sounds/asset', serviceAuth.guard('chat.sounds.write'), route('sound-asset', soundAsset));
router.post('/translations', (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    res.vary('Authorization');
    next();
}, serviceAuth.guard('chat.translation.read'), route('translations', translations));

module.exports = router;
