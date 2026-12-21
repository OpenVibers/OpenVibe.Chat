/**
 * OpenVibe.Chat — the internal read API Live calls instead of reading its mirrored copy of Chat's
 * tables (plan T3 J4b, design §1d N1–N5). Loopback only, a service token for audience
 * openvibe.chat, one capability per route (openvibe-contracts 0.103.0):
 *
 *   POST /internal/chat/stats                         chat.stats.read             chat.stats-request@1 → chat.stats-result@1
 *                                                                                   kind site-daily → chat.site-daily-result@1 { days }
 *   GET  /internal/chat/messages                      chat.messages.read          → chat.messages-page@1
 *   GET  /internal/chat/viewer-style/messages         chat.messages.read          → { messages } (Live's AI viewer style source)
 *   GET  /internal/chat/dm/block-state                chat.messages.read          → { blocked }
 *   POST /internal/chat/dm/peers                      chat.dm.peers.read          chat.dm-peers-result@1
 *                                                                                   { subject, candidates } → { subject, peers }
 *   GET  /internal/chat/timeline                      chat.analysis.read          → chat.timeline-result@1
 *   GET  /internal/chat/first-chat                    chat.analysis.read          → chat.first-chat-result@1 { first }
 *   GET  /internal/chat/first-chats                   chat.analysis.read          → { firsts, channel_firsts }
 *   GET  /internal/chat/moderation/message/:id        chat.moderation.write       → { message } (delete precheck, any non-deleted row)
 *   GET  /internal/chat/moderation/pending-ip         chat.moderation.queue.read  → chat.moderation-queue-result@1 { pending_ip }
 *   GET  /internal/chat/moderation/relay-users        chat.moderation.queue.read  → { relay_users }
 *   GET  /internal/chat/moderation/relay-users/:id    chat.moderation.queue.read  → { relay_user }
 *   GET  /internal/chat/moderation/tts-override       chat.moderation.queue.read  → { tts_override }
 *   GET  /internal/chat/sounds(/count)                chat.sounds.read            → chat.sounds-result@1 { count } | { sounds }
 *   GET  /internal/chat/sounds/by-command             chat.sounds.read            → chat.sound-result@1 { sound }
 *   POST /internal/chat/sounds/asset                  chat.sounds.write           chat.sound-asset-request@1 → chat.ingress-ack@1
 *
 * The three plan-T3 reads added for Live's home series, its welcome check and its robot channel
 * sounds (chat.site-daily-result@1, chat.first-chat-result@1, chat.sound-result@1) are in
 * openvibe-contracts 0.103.0, now pinned.
 * In first-chat and sounds/by-command, `channel_id` is the channel owner's Live user id — the value
 * Live passes as channelUserId to isFirstChatInChannel and channel_owner_id to
 * getChannelSoundByCommand (both stream.user_id), not Chat's ctx_channels.id.
 *
 * Every parameter is validated (unknown ones are 400) and bound. Ordinary list/page/tail reads (and
 * point `id=` reads) never return deleted, moderation-filtered, expired or hidden-relay rows; hidden
 * relay identities are masked in SQL with relay-visibility.js's rules and scopes (failing closed for
 * relays on a relay-policy outage while native chat reads), so LIMIT fills with visible rows and
 * every read is a constant, small number of SQL calls. For scoped filters, `max_id` is an opaque raw
 * matching-id high-water boundary (ignoring visibility and relay masking), monotonic across cold
 * starts, hide/unhide, expiry, filtering and soft deletion, and fully masked pages still answer a
 * numeric continuation; a point `id=` read is not a continuation (`max_id` is the id only when
 * visible, else null). Only the numeric id is revealed, never hidden content or handles.
 *
 * The moderation delete precheck (OpenVibe.Live's messageById → /api/mod/delete-message) is its own
 * route, `GET /internal/chat/moderation/message/:id`, guarded by `chat.moderation.write` (the write
 * capability the delete itself uses). It returns a compact non-deleted target row for filtered,
 * expired or relay-hidden content with the stream/channel/author fields needed to authorize deletion,
 * and `{ message: null }` for a missing or deleted row; no metadata column is selected. Ordinary
 * `/messages` callers holding only `chat.messages.read` never see protected rows.
 *
 * Rows on `/messages` and `/viewer-style/messages` carry eligibility provenance as `metadata`: only
 * allowlisted, server-derived bot/opt-out/moderation/expiry/owner flags (raw stored metadata, IDs and
 * tokens never leave) plus `is_deleted`, `is_filtered` and `auto_delete_at`. `/viewer-style/messages`
 * (Live#1657's dedicated stream+channel reader) returns only chat rows inside ordinary visibility and
 * relay masking, newest first; stored metadata that is absent/empty/valid-object-without-flags is
 * known absence (`metadata: null`), while malformed metadata (invalid JSON, arrays, scalars) is
 * failed closed by omitting the row, so a strict consumer never mistakes corrupt provenance for an
 * eligible human line.
 * Times in requests are epoch ms; chat_messages.timestamp is UTC 'YYYY-MM-DD HH:MM:SS' text, so a
 * window compares text and keeps the timestamp indexes.
 */
'use strict';

const express = require('express');
const db = require('../db/database');
const dm = require('./dm');
const relayVisibility = require('./relay-visibility');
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

// Public-history visibility: deleted, moderation-filtered and expired rows never leave the read API.
const MESSAGE_VISIBILITY = [
    'cm.is_deleted = 0',
    'COALESCE(cm.is_filtered, 0) = 0',
    "(cm.auto_delete_at IS NULL OR datetime(cm.auto_delete_at) > ov_now())",
].join(' AND ');

// Hidden relay identities are matched in SQL with relay-visibility.js's exact rules: platformOf(),
// fold(), the [platform] name / platform:name prefixes, and per-row scope (the stream's channel, the
// channel-owner lookup, Global when the line is unscoped, or unknown policy = hidden). Pushing the
// rules into SQL lets LIMIT fill with visible rows and keeps every read a constant number of SQL
// calls, even behind thousands of masked rows.
const RELAY_WS_CHARS = ' \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
const RELAY_WS_SQL = `'${RELAY_WS_CHARS}'`;
const RELAY_WS_CLASS = `[${RELAY_WS_CHARS}]`;
const relayTrim = (expr) => `btrim(${expr}, ${RELAY_WS_SQL})`;
const relayPlatform = (expr) => `CASE lower(${relayTrim(expr)}) WHEN 'twitch' THEN 'twitch' WHEN 'kick' THEN 'kick' WHEN 'youtube' THEN 'youtube' WHEN 'yt' THEN 'youtube' WHEN 'rs' THEN 'rs' WHEN 'robotstreamer' THEN 'rs' END`;

/** One bounded read of the hidden-relay policy, normalized exactly as relay-visibility.js does. */
async function loadRelayRules() {
    try {
        const rows = await db.all('SELECT channel_id, platform, external_username FROM hidden_relay_users');
        const global = new Map();
        const scoped = new Map();
        for (const row of rows) {
            const platform = relayVisibility.platformOf(row.platform);
            if (!platform) continue;
            const handle = String(row.external_username || '').trim().toLowerCase();
            const pairKey = `${platform}\u0000${handle}`;
            if (row.channel_id == null) {
                if (!global.has(pairKey)) global.set(pairKey, [platform, handle]);
                continue;
            }
            const channel = Number(row.channel_id);
            if (!(Number.isSafeInteger(channel) && channel > 0)) continue;
            let pairs = scoped.get(channel);
            if (!pairs) { pairs = new Map(); scoped.set(channel, pairs); }
            if (!pairs.has(pairKey)) pairs.set(pairKey, [platform, handle]);
        }
        return {
            available: true, global: [...global.values()],
            scoped: [...scoped.entries()].map(([channel, pairs]) => [channel, [...pairs.values()]]),
        };
    } catch {
        return null;   // Relay-policy outage: fail closed for relays, never hide native chat.
    }
}

function relayPairsSql(pairs, rowPlatform, rowHandle, params) {
    if (!pairs.length) return 'FALSE';
    const tuples = pairs.map(([platform, handle]) => { params.push(platform, handle); return '(?, ?)'; }).join(', ');
    return `((${rowPlatform}, ${rowHandle}) IN (${tuples}))`;
}

/** SQL predicate for hidden relay identities; a null rule set is the fail-closed relay-only mask. */
function relayVisibilitySql(ruleSet) {
    // Requires `chat_messages cm LEFT JOIN ctx_streams s LEFT JOIN ctx_channels c` in the FROM clause.
    const sourcePlatform = relayPlatform("COALESCE(cm.source_platform, '')");
    const relayName = relayTrim("COALESCE(cm.username, '')");
    const bracketTag = `substring(${relayName} from '^\\[([A-Za-z]+)\\]')`;
    const colonTag = `substring(${relayName} from '^([A-Za-z]+):')`;
    const bracketMatch = `${relayName} ~ '^\\[[A-Za-z]+\\]${RELAY_WS_CLASS}*[^${RELAY_WS_CHARS}]'`;
    const colonMatch = `${relayName} ~ '^[A-Za-z]+:.+'`;
    const bracketPlatform = `CASE WHEN ${bracketMatch} THEN ${relayPlatform(bracketTag)} END`;
    const colonPlatform = `CASE WHEN ${colonMatch} THEN ${relayPlatform(colonTag)} END`;
    const rowPlatform = `COALESCE(${sourcePlatform}, ${bracketPlatform}, ${colonPlatform})`;
    const bracketHandle = `lower(${relayTrim(`substring(${relayName} from '^\\[[A-Za-z]+\\](.*)$')`)})`;
    const colonHandle = `lower(${relayTrim(`substring(${relayName} from '^[A-Za-z]+:(.*)$')`)})`;
    const rowHandle = `CASE WHEN ${bracketPlatform} IS NOT NULL THEN ${bracketHandle} WHEN ${colonPlatform} IS NOT NULL THEN ${colonHandle} ELSE lower(${relayName}) END`;
    const streamChannel = 'CASE WHEN s.channel_id > 0 THEN s.channel_id END';
    const owner = 'COALESCE(CASE WHEN s.user_id > 0 THEN s.user_id END, CASE WHEN cm.channel_user_id > 0 THEN cm.channel_user_id END)';
    const scope = `COALESCE(${streamChannel}, CASE WHEN c.id > 0 THEN c.id END)`;
    const unknownPolicy = `(${scope} IS NULL AND (COALESCE(cm.stream_id, 0) > 0 OR ${owner} IS NOT NULL))`;
    const params = [];
    if (!ruleSet) return { sql: `NOT (${rowPlatform} IS NOT NULL)`, params };
    const match = [];
    if (ruleSet.global.length) match.push(relayPairsSql(ruleSet.global, rowPlatform, rowHandle, params));
    for (const [channel, pairs] of ruleSet.scoped) {
        params.push(channel);
        match.push(`(${scope} IS NOT NULL AND ${scope} = ? AND ${relayPairsSql(pairs, rowPlatform, rowHandle, params)})`);
    }
    const ruleMatch = match.length ? `(${match.join(' OR ')})` : 'FALSE';
    return { sql: `NOT (${rowPlatform} IS NOT NULL AND (${unknownPolicy} OR ${ruleMatch}))`, params };
}

const MESSAGE_FROM = 'chat_messages cm LEFT JOIN ctx_streams s ON s.id = cm.stream_id AND cm.stream_id > 0 LEFT JOIN ctx_channels c ON c.user_id = COALESCE(CASE WHEN s.user_id > 0 THEN s.user_id END, CASE WHEN cm.channel_user_id > 0 THEN cm.channel_user_id END)';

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
        const relay = relayVisibilitySql(await loadRelayRules());
        const rows = await db.all(
            `SELECT ${MESSAGE_COLUMNS} FROM ${MESSAGE_FROM}
                WHERE ${[...where, MESSAGE_VISIBILITY, relay.sql].join(' AND ')} LIMIT 1`,
            [...params, ...relay.params]);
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
    // masking: one aggregate read, scoped to the filter, and monotonic across hide/unhide, expiry,
    // filtering, soft deletion and cold starts. It never reveals hidden content, handles or row shapes.
    const rawWhere = [`${field} = ?`];
    const rawParams = [q[field]];
    if (q.types) { rawWhere.push(`message_type IN (${q.types.map(() => '?').join(', ')})`); rawParams.push(...q.types); }
    const maxRow = await db.get(`SELECT MAX(id) AS id FROM chat_messages WHERE ${rawWhere.join(' AND ')}`, rawParams);
    const max_id = num(maxRow && maxRow.id);
    if (q.tail) return { messages: [], max_id };

    const pageWhere = [...where];
    const pageParams = [...params];
    if (q.after_id != null) { pageWhere.push('cm.id > ?'); pageParams.push(q.after_id); }
    if (q.before_id != null) { pageWhere.push('cm.id < ?'); pageParams.push(q.before_id); }
    // after_id pages forward (oldest first); otherwise newest first, back from before_id.
    const order = q.after_id != null ? 'ASC' : 'DESC';
    const relay = relayVisibilitySql(await loadRelayRules());
    const rows = await db.all(
        `SELECT ${MESSAGE_COLUMNS} FROM ${MESSAGE_FROM}
         WHERE ${[...pageWhere, MESSAGE_VISIBILITY, relay.sql].join(' AND ')}
         ORDER BY cm.id ${order} LIMIT ?`,
        [...pageParams, ...relay.params, limit(q.limit, 100, MAX_MESSAGES)]);
    return { messages: rows.map(messageRow), max_id };
}

/**
 * OpenVibe.Live#1657's dedicated AI viewer style read: one verified public stream and its channel,
 * newest first, visible ordinary chat only. Malformed stored metadata is omitted (fail closed) so a
 * strict consumer cannot read corrupt provenance as known absence; absent/empty/valid-object-without-
 * flags rows are returned with `metadata: null`, and flagged rows carry sanitized eligibility JSON.
 */
async function viewerStyleMessages(req) {
    const q = query(req, { stream_id: 'id', channel_user_id: 'id', limit: 'id' });
    if (q.stream_id == null || q.channel_user_id == null) bad('stream_id and channel_user_id are required');
    const relay = relayVisibilitySql(await loadRelayRules());
    const take = limit(q.limit, 100, MAX_MESSAGES);
    const messages = [];
    let before = null;
    // Hidden/filtered/relay/deleted rows are excluded in SQL, so LIMIT normally fills in one read.
    // Malformed stored metadata is omitted in JS; bounded follow-up pages keep a malformed newest
    // run from starving older valid rows (fail closed, constant pass cap).
    for (let pass = 0; pass < 20 && messages.length < take; pass++) {
        const want = take - messages.length;
        const cursorSql = before == null ? '' : ' AND cm.id < ?';
        const pageParams = [q.stream_id, q.channel_user_id, ...relay.params];
        if (before != null) pageParams.push(before);
        pageParams.push(want);
        const rows = await db.all(
            `SELECT ${MESSAGE_COLUMNS} FROM ${MESSAGE_FROM}
             WHERE cm.stream_id = ? AND cm.channel_user_id = ? AND cm.message_type = 'chat'
               AND ${MESSAGE_VISIBILITY} AND ${relay.sql}${cursorSql}
             ORDER BY cm.id DESC LIMIT ?`, pageParams);
        for (const row of rows) {
            const parsed = metadataObject(row.metadata);
            if (!parsed.ok) continue;   // Malformed provenance fails closed; never collapse to known absence.
            const out = messageRow(row);
            const provenance = parsed.meta ? provenanceOf(parsed.meta) : null;
            out.metadata = provenance ? JSON.stringify(provenance) : null;
            messages.push(out);
        }
        if (rows.length < want) break;
        before = Number(rows[rows.length - 1].id);
    }
    return { messages };
}

// ── Moderation message lookup (Live's delete precheck) ──
function moderationMessageRow(r) {
    return {
        id: Number(r.id), stream_id: num(r.stream_id), channel_user_id: num(r.channel_user_id),
        user_id: num(r.user_id), anon_id: text(r.anon_id), username: text(r.username), message: String(r.message),
        message_type: r.message_type || 'chat', source_platform: text(r.source_platform),
        timestamp: String(r.timestamp || ''), is_deleted: Number(r.is_deleted) ? 1 : 0,
        is_filtered: Number(r.is_filtered) ? 1 : 0, auto_delete_at: text(r.auto_delete_at),
    };
}

/**
 * Authorized moderation precheck for deleting one message: returns a non-deleted target even when
 * filtered, expired or relay-hidden, with only the compact authorization fields; a missing/deleted
 * row answers `{ message: null }`. No metadata/internal sidecar is selected or returned.
 */
async function moderationMessage(req) {
    query(req, {});
    const raw = String(req.params.id == null ? '' : req.params.id);
    const messageId = /^\d{1,16}$/.test(raw) ? Number(raw) : NaN;
    if (!id(messageId)) bad('Invalid id');
    const row = await db.get(
        `SELECT id, stream_id, channel_user_id, user_id, anon_id, username, message, message_type, source_platform,
                timestamp, is_deleted, is_filtered, auto_delete_at
         FROM chat_messages WHERE id = ? AND is_deleted = 0 LIMIT 1`, [messageId]);
    return { message: row ? moderationMessageRow(row) : null };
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

const router = express.Router();
router.post('/stats', serviceAuth.guard('chat.stats.read'), route('stats', stats));
router.get('/messages', serviceAuth.guard('chat.messages.read'), route('messages', messages));
router.get('/viewer-style/messages', serviceAuth.guard('chat.messages.read'), route('viewer-style-messages', viewerStyleMessages));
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
router.get('/moderation/message/:id', serviceAuth.guard('chat.moderation.write'), route('moderation-message', moderationMessage));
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

module.exports = router;
