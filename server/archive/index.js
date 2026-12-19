'use strict';

/**
 * OpenVibe.Chat public chat archive (plan-public-chat-1218 piece 1).
 *
 * One module every archive page, search, API and SDK surface reads. It answers only public chat as it was shown:
 * global chat, every stream channel's chat, and public rooms and channels of public servers. DMs, private rooms and
 * servers, support mail, mod-only/system rooms and whispers are never in these tables or are excluded here.
 *
 * Removed stays removed: is_deleted, is_filtered and an unexpired auto_delete_at are rechecked on every read. A person
 * can opt out through chat_archive_opt_outs (absence = shown), and an opted-out subject never appears in pages,
 * search, context or person lookups. Deleted accounts read "deleted account"; relayed people keep their platform
 * badge and shown name; guests get the literal "anon" label, never anon_id or any address-derived id.
 *
 *   messages({ scope, channel, room, server, person, platform, before, after, cursor, limit })
 *   search({ q, ...same filters })
 *   message(id, { context = 10 })       // id is a numeric id, "chat:<id>" / "room:<id>", or { source, id }
 *   person(name)                       // public identity summary from visible messages
 *   setOptOut(subject, hidden = true)  // the switch's storage (absence = shown)
 */
const database = require('../db/database');
const relayVisibility = require('../chat/relay-visibility');

const SOURCES = ['chat', 'room'];
const SCOPES = new Set(['all', 'global', 'channel', 'room']);
const PLATFORM = new Map([
    ['twitch', 'twitch'], ['kick', 'kick'], ['youtube', 'youtube'], ['yt', 'youtube'],
    ['rs', 'rs'], ['robotstreamer', 'rs'],
]);
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;
const MAX_CONTEXT = 50;
const MAX_QUERY = 200;
const MAX_PERSON = 100;

const fold = (value) => String(value == null ? '' : value).trim().toLowerCase();
const platformOf = (value) => PLATFORM.get(fold(value)) || (fold(value) ? fold(value) : null);
const text = (value) => String(value == null ? '' : value);
const invalid = (message) => { throw new TypeError(message); };

function clampLimit(value) {
    if (value === undefined) return DEFAULT_LIMIT;
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < 1) invalid('limit must be an integer between 1 and 200');
    return Math.min(n, MAX_LIMIT);
}

function cursorOf(message) {
    const numeric = Number(String(message.id).split(':').pop());
    return Buffer.from(JSON.stringify({ timestamp: message.timestamp, source: message.source, id: numeric }), 'utf8').toString('base64url');
}

function parseCursor(value) {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{8,512}$/.test(value)) invalid('cursor is not an archive cursor');
    let parsed;
    try { parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')); } catch { invalid('cursor is not an archive cursor'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
        || typeof parsed.timestamp !== 'string' || !parsed.timestamp
        || !SOURCES.includes(parsed.source)
        || !Number.isSafeInteger(parsed.id) || parsed.id < 1) invalid('cursor is not an archive cursor');
    return { timestamp: parsed.timestamp, source: parsed.source, id: parsed.id };
}

function parseTimeBound(value, name) {
    if (typeof value !== 'string' || !value.trim() || value.length > 40) invalid(`${name} must be an ISO or SQL UTC timestamp`);
    const raw = value.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
    const utc = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw) ? raw.replace(' ', 'T') + 'Z' : raw;
    const ms = Date.parse(utc);
    if (!Number.isFinite(ms)) invalid(`${name} must be an ISO or SQL UTC timestamp`);
    return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

function parseOptions(value) {
    if (value === undefined) return {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('options must be an object');
    return value;
}

function parseScope(value) {
    if (value === undefined || value === null || value === '') return 'all';
    const scope = String(value).toLowerCase();
    if (!SCOPES.has(scope)) invalid('scope must be global, channel, room or all');
    return scope;
}

function parsePerson(value) {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string' || !value.trim() || value.length > MAX_PERSON) invalid('person must be a name');
    return value.trim();
}

function parsePlatform(value) {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string' || !value.trim() || value.length > 40) invalid('platform must be a platform name');
    return platformOf(value);
}

function parsePrefix(value) {
    const raw = String(value || '').trim();
    const m = /^\[([A-Za-z0-9_-]+)\]\s*(.+)$/.exec(raw) || /^([A-Za-z0-9_-]+):(.+)$/.exec(raw);
    if (!m) return null;
    return { platform: PLATFORM.get(m[1].toLowerCase()) || null, name: m[2].trim() };
}

function authorOf(row) {
    const source = row._source;
    const native = source === 'room' ? row.user_id != null : !!row.user_id;
    if (native) {
        if (!row.core_username && !row.display_name) {
            return { name: 'deleted account', username: null, subject: row.subject_id || row.u_subject || null, guest: false, relayed: false, platform: null };
        }
        const name = row.display_name || row.core_username;
        return { name, username: row.core_username || null, subject: row.subject_id || row.u_subject || null, guest: false, relayed: false, platform: null };
    }
    let platform = platformOf(row.source_platform);
    let name = text(row.username).trim();
    const prefix = parsePrefix(name);
    if (prefix) {
        if (prefix.platform) platform = platform || prefix.platform;
        name = prefix.name;
    }
    if (!row.user_id && !platform) {
        return { name: 'anon', username: null, subject: null, guest: true, relayed: false, platform: null };
    }
    return { name: name || 'anon', username: name || null, subject: null, guest: false, relayed: true, platform: platform || 'unknown' };
}

function project(row) {
    const author = authorOf(row);
    const scope = row._scope;
    const key = `${row._source}:${Number(row.id)}`;
    const out = {
        key,
        id: key,
        source: row._source,
        scope,
        timestamp: row.timestamp,
        message: row.message,
        message_type: row.message_type || 'chat',
        author,
    };
    if (scope === 'channel') out.channel = { username: row.channel_username || null };
    Object.defineProperty(out, '_num', { value: Number(row.id), enumerable: false });
    if (scope === 'room') {
        out.room = {
            slug: row.room_slug,
            name: row.room_name || row.room_slug,
            ...(row.server_slug ? { server: row.server_slug } : {}),
            ...(row.channel_slug ? { channel: row.channel_slug } : {}),
        };
    }
    return out;
}

function matchesFilters(message, { person, platform }) {
    if (person && fold(message.author.name) !== fold(person)) return false;
    if (platform && (!message.author.platform || message.author.platform !== platform)) return false;
    return true;
}

const PUBLIC_CHAT = `m.is_deleted = 0 AND COALESCE(m.is_filtered, 0) = 0
    AND (m.auto_delete_at IS NULL OR datetime(m.auto_delete_at) > ov_now())
    AND COALESCE(m.message_type, 'chat') <> 'command'
    AND NOT EXISTS (SELECT 1 FROM chat_archive_opt_outs o
        WHERE o.subject_id = COALESCE(NULLIF(m.subject_id, ''), u.subject_id))`;

const PUBLIC_ROOM = `m.is_deleted = 0 AND COALESCE(r.kind, 'community') <> 'system'
    AND r.visibility = 'public'
    AND (r.server_id IS NULL OR s.visibility = 'public')
    AND NOT EXISTS (SELECT 1 FROM chat_archive_opt_outs o
        WHERE o.subject_id = COALESCE(NULLIF(m.subject_id, ''), u.subject_id))`;

const CHAT_SELECT = `SELECT m.id, m.message, m.message_type, m.timestamp, m.source_platform, m.username,
        m.user_id, m.is_global, m.channel_user_id, m.stream_id, m.subject_id,
        u.username AS core_username, u.display_name, u.subject_id AS u_subject,
        cu.username AS channel_username
    FROM chat_messages m
    LEFT JOIN ctx_users u ON u.id = m.user_id
    LEFT JOIN ctx_users cu ON cu.id = m.channel_user_id`;

const ROOM_SELECT = `SELECT m.id, m.room_id, m.message, 'chat' AS message_type, m.created_at AS timestamp,
        m.user_id, m.subject_id, u.username AS core_username, u.display_name, u.subject_id AS u_subject,
        r.slug AS room_slug, r.name AS room_name, r.channel_slug, s.slug AS server_slug
    FROM room_messages m
    JOIN rooms r ON r.id = m.room_id
    LEFT JOIN chat_servers s ON s.id = r.server_id
    LEFT JOIN ctx_users u ON u.id = m.user_id`;

const CHAT_NAME = `CASE
    WHEN m.user_id IS NOT NULL THEN COALESCE(NULLIF(u.display_name, ''), NULLIF(u.username, ''), 'deleted account')
    WHEN COALESCE(NULLIF(m.source_platform, ''), '') <> ''
      OR m.username ~* '^\\[[A-Za-z0-9_-]+\\]\\s*'
      OR m.username ~* '^[A-Za-z0-9_-]+:'
      THEN regexp_replace(COALESCE(m.username, ''), '^(\\[[A-Za-z0-9_-]+\\]\\s*|[A-Za-z0-9_-]+:)', '', 'i')
    ELSE 'anon'
END`;
const ROOM_NAME = `CASE
    WHEN m.user_id IS NOT NULL THEN COALESCE(NULLIF(u.display_name, ''), NULLIF(u.username, ''), 'deleted account')
    ELSE 'anon'
END`;

const PLATFORM_ALIASES = { twitch: ['twitch'], kick: ['kick'], youtube: ['youtube', 'yt'], rs: ['rs', 'robotstreamer'] };

function platformAliases(platform) {
    return PLATFORM_ALIASES[platform] || [platform];
}

function chatPlatformClause(platform) {
    const aliases = platformAliases(platform);
    const src = aliases.map(() => `LOWER(TRIM(COALESCE(m.source_platform, ''))) = ?`).join(' OR ');
    const pref = aliases.map(() => `(LOWER(m.username) LIKE ? OR LOWER(m.username) LIKE ?)`).join(' OR ');
    return { sql: `((${src}) OR (${pref}))`, params: [...aliases, ...aliases.flatMap((a) => [`[${a}]%`, `${a}:%`])] };
}

function cursorClause(cursor, source, col) {
    if (!cursor) return { sql: '', params: [] };
    if (cursor.source === source) {
        return { sql: `(${col} < ? OR (${col} = ? AND m.id < ?))`, params: [cursor.timestamp, cursor.timestamp, cursor.id] };
    }
    if (cursor.source < source) {
        return { sql: `${col} <= ?`, params: [cursor.timestamp] };
    }
    return { sql: `${col} < ?`, params: [cursor.timestamp] };
}

async function channelIdFor(channel) {
    if (channel === undefined || channel === null || channel === '') invalid('channel is required for a channel scope');
    if (typeof channel === 'number' && Number.isSafeInteger(channel) && channel > 0) return channel;
    if (typeof channel === 'string') {
        const raw = channel.trim().replace(/^@/, '');
        if (/^\d+$/.test(raw)) return Number(raw);
        if (!raw || raw.length > 64) invalid('channel must be a username or channel id');
        const row = await database.get('SELECT id FROM ctx_users WHERE LOWER(username) = LOWER(?) ORDER BY id LIMIT 1', [raw]);
        return row ? Number(row.id) : null;
    }
    invalid('channel must be a username or channel id');
}

async function roomFor({ room, server, channel }) {
    let sql = 'SELECT r.id, r.slug, r.visibility, r.kind, r.server_id, s.slug AS server_slug, s.visibility AS server_visibility FROM rooms r LEFT JOIN chat_servers s ON s.id = r.server_id';
    const where = [];
    const params = [];
    let selector = room !== undefined && room !== null ? room : channel;
    if (typeof selector === 'string' && selector.includes('/')) {
        const [srv, ch] = selector.split('/', 2);
        if (!srv || !ch) return null;
        where.push('s.slug = ?', 'r.channel_slug = ?'); params.push(srv, ch);
    } else if (server !== undefined && server !== null) {
        if (typeof server !== 'string' || typeof selector !== 'string' || !server.trim() || !selector.trim()) return null;
        where.push('s.slug = ?', 'r.channel_slug = ?'); params.push(server.trim(), selector.trim());
    } else if (typeof selector === 'number' && Number.isSafeInteger(selector) && selector > 0) {
        where.push('r.id = ?'); params.push(selector);
    } else if (typeof selector === 'string' && selector.trim()) {
        where.push('r.slug = ?'); params.push(selector.trim());
    } else return null;
    sql += ` WHERE ${where.join(' AND ')} ORDER BY r.id LIMIT 1`;
    const row = await database.get(sql, params);
    if (!row || row.visibility !== 'public' || row.kind === 'system') return null;
    if (row.server_id != null && row.server_visibility !== 'public') return null;
    return row;
}

function chatWhere(opts, { channelId, source = 'chat' } = {}) {
    const clauses = [PUBLIC_CHAT];
    const params = [];
    if (opts.scope === 'global') clauses.push('m.is_global = 1');
    else if (opts.scope === 'channel') {
        if (channelId == null) return { impossible: true };
        clauses.push('m.channel_user_id = ?'); params.push(channelId);
    }
    if (opts.search) { clauses.push("m.archive_tsv @@ websearch_to_tsquery('simple', ?)"); params.push(opts.search); }
    if (opts.before) { clauses.push('m.timestamp < ?'); params.push(opts.before); }
    if (opts.after) { clauses.push('m.timestamp > ?'); params.push(opts.after); }
    if (opts.person) { clauses.push(`LOWER((${CHAT_NAME})) = LOWER(?)`); params.push(opts.person); }
    if (opts.platform) { const c = chatPlatformClause(opts.platform); clauses.push(c.sql); params.push(...c.params); }
    const cur = cursorClause(opts.cursor, source, 'm.timestamp'); if (cur.sql) { clauses.push(cur.sql); params.push(...cur.params); }
    return { sql: clauses.join(' AND '), params };
}

function roomWhere(opts, roomId = null) {
    const clauses = [PUBLIC_ROOM];
    const params = [];
    if (roomId != null) { clauses.push('m.room_id = ?'); params.push(roomId); }
    if (opts.search) { clauses.push("m.archive_tsv @@ websearch_to_tsquery('simple', ?)"); params.push(opts.search); }
    if (opts.before) { clauses.push('m.created_at < ?'); params.push(opts.before); }
    if (opts.after) { clauses.push('m.created_at > ?'); params.push(opts.after); }
    if (opts.person) { clauses.push(`LOWER((${ROOM_NAME})) = LOWER(?)`); params.push(opts.person); }
    const cur = cursorClause(opts.cursor, 'room', 'm.created_at'); if (cur.sql) { clauses.push(cur.sql); params.push(...cur.params); }
    return { sql: clauses.join(' AND '), params };
}

async function queryChat(opts, channelId, limit) {
    const w = chatWhere(opts, { channelId });
    if (w.impossible) return [];
    const rows = await database.all(`${CHAT_SELECT} WHERE ${w.sql} ORDER BY m.timestamp DESC, m.id DESC LIMIT ?`, [...w.params, limit]);
    const visible = await relayVisibility.filter(rows);
    return visible.map((r) => ({ ...r, _source: 'chat', _scope: Number(r.is_global) ? 'global' : 'channel' }));
}

async function queryRoom(opts, roomId, limit) {
    const w = roomWhere(opts, roomId);
    const rows = await database.all(`${ROOM_SELECT} WHERE ${w.sql} ORDER BY m.created_at DESC, m.id DESC LIMIT ?`, [...w.params, limit]);
    return rows.map((r) => ({ ...r, _source: 'room', _scope: 'room' }));
}

function byNewest(a, b) {
    if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? 1 : -1;
    if (a._source !== b._source) return a._source < b._source ? -1 : 1;
    return Number(b.id) - Number(a.id);
}

async function page(opts, query) {
    opts = parseOptions(opts);
    query = query || null;
    const scope = parseScope(opts.scope);
    const limit = clampLimit(opts.limit);
    const person = parsePerson(opts.person);
    const platform = parsePlatform(opts.platform);
    const before = opts.before == null ? null : parseTimeBound(opts.before, 'before');
    const after = opts.after == null ? null : parseTimeBound(opts.after, 'after');
    const cursor = parseCursor(opts.cursor);
    if (query !== null) {
        if (typeof query !== 'string' || !query.trim() || query.length > MAX_QUERY) invalid('q must be between 1 and 200 characters');
    }
    const base = { scope, before, after, cursor, person, platform, search: query ? query.trim() : null };
    const out = [];

    if (scope === 'room') {
        if (platform) return { messages: [], next_cursor: null, has_more: false };
        const room = await roomFor({ room: opts.room, server: opts.server, channel: opts.channel });
        if (!room) return { messages: [], next_cursor: null, has_more: false };
        out.push(...await queryRoom(base, Number(room.id), limit + 1));
    } else {
        let channelId = null;
        if (scope === 'channel') channelId = await channelIdFor(opts.channel);
        if (scope !== 'channel' || channelId != null) out.push(...await queryChat(base, channelId, limit + 1));
        if (scope === 'all' && !platform) {
            if (opts.room !== undefined || opts.server !== undefined) {
                const room = await roomFor({ room: opts.room, server: opts.server, channel: opts.channel });
                if (room) out.push(...await queryRoom(base, Number(room.id), limit + 1));
            } else {
                const w = roomWhere(base, null);
                const rows = await database.all(`${ROOM_SELECT} WHERE ${w.sql} ORDER BY m.created_at DESC, m.id DESC LIMIT ?`, [...w.params, limit + 1]);
                out.push(...rows.map((r) => ({ ...r, _source: 'room', _scope: 'room' })));
            }
        }
    }

    let rows = out.map(project).filter((m) => matchesFilters(m, { person, platform }));
    rows.sort((a, b) => {
        if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? 1 : -1;
        if (a.source !== b.source) return a.source < b.source ? -1 : 1;
        return b._num - a._num;
    });
    const hasMore = rows.length > limit;
    const messages = rows.slice(0, limit);
    return {
        messages,
        next_cursor: hasMore && messages.length ? cursorOf(messages[messages.length - 1]) : null,
        has_more: hasMore,
    };
}

async function messages(options = {}) {
    return await page(options, null);
}

async function search(options = {}) {
    const opts = parseOptions(options);
    if (typeof opts.q !== 'string' || !opts.q.trim() || opts.q.length > 200) invalid('q must be 1-200 characters');
    return await page(opts, opts.q);
}

async function findRaw(ref) {
    const source = ref.source;
    const id = ref.id;
    if (!source || source === 'chat') {
        const row = await database.get(`${CHAT_SELECT} WHERE m.id = ? AND ${PUBLIC_CHAT} LIMIT 1`, [id]);
        if (row) return { ...row, _source: 'chat', _scope: Number(row.is_global) ? 'global' : 'channel' };
    }
    if (!source || source === 'room') {
        const row = await database.get(`${ROOM_SELECT} WHERE m.id = ? AND ${PUBLIC_ROOM} LIMIT 1`, [id]);
        if (row) return { ...row, _source: 'room', _scope: 'room' };
    }
    return null;
}

function messageRef(value) {
    let source = null;
    let id;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        source = value.source || value.table || null;
        id = Number(value.id);
    } else if (typeof value === 'string' && /^(chat|room):(\d+)$/.test(value)) {
        const [, s, n] = /^(chat|room):(\d+)$/.exec(value);
        source = s; id = Number(n);
    } else {
        id = Number(value);
    }
    if (source !== null && !SOURCES.includes(source)) invalid('message source must be chat or room');
    if (!Number.isSafeInteger(id) || id < 1) invalid('message id must be a positive integer');
    return { source, id };
}

async function contextFor(raw, context) {
    if (!raw) return null;
    const skip = (await relayVisibility.filter([raw])).length === 0;
    if (skip) return null;
    const source = raw._source;
    const timestamp = raw.timestamp;
    let select;
    let fromWhere;
    let timeCol;
    let tableId = Number(raw.id);
    if (source === 'chat') {
        select = CHAT_SELECT;
        timeCol = 'm.timestamp';
        const scopeClause = Number(raw.is_global) ? 'm.is_global = 1' : 'm.channel_user_id = ?';
        fromWhere = { sql: `WHERE ${PUBLIC_CHAT} AND ${scopeClause}`, params: Number(raw.is_global) ? [] : [Number(raw.channel_user_id)] };
    } else {
        select = ROOM_SELECT;
        timeCol = 'm.created_at';
        fromWhere = { sql: `WHERE ${PUBLIC_ROOM} AND m.room_id = ?`, params: [Number(raw.room_id)] };
    }
    const beforeRows = context > 0 ? await database.all(`${select} ${fromWhere.sql} AND (${timeCol} < ? OR (${timeCol} = ? AND m.id < ?)) ORDER BY ${timeCol} DESC, m.id DESC LIMIT ?`,
        [...fromWhere.params, timestamp, timestamp, tableId, context]) : [];
    const afterRows = context > 0 ? await database.all(`${select} ${fromWhere.sql} AND (${timeCol} > ? OR (${timeCol} = ? AND m.id > ?)) ORDER BY ${timeCol} ASC, m.id ASC LIMIT ?`,
        [...fromWhere.params, timestamp, timestamp, tableId, context]) : [];
    const beforeVisible = await relayVisibility.filter(beforeRows);
    const afterVisible = await relayVisibility.filter(afterRows);
    const annotate = (r) => ({ ...r, _source: source, _scope: raw._scope });
    return {
        message: project(raw),
        before: beforeVisible.map(annotate).reverse().map(project),
        after: afterVisible.map(annotate).map(project),
    };
}

async function message(value, options = {}) {
    const opts = parseOptions(options);
    const context = opts.context === undefined ? 10 : opts.context;
    if (!Number.isSafeInteger(context) || context < 0 || context > MAX_CONTEXT) invalid('context must be an integer between 0 and 50');
    const raw = await findRaw(messageRef(value));
    return await contextFor(raw, context);
}

async function person(value) {
    const name = parsePerson(value);
    if (!name) invalid('person must be a name');
    const chats = await database.all(`${CHAT_SELECT} WHERE ${PUBLIC_CHAT} AND LOWER((${CHAT_NAME})) = LOWER(?) ORDER BY m.timestamp DESC, m.id DESC LIMIT 2000`, [name]);
    const rooms = await database.all(`${ROOM_SELECT} WHERE ${PUBLIC_ROOM} AND LOWER((${ROOM_NAME})) = LOWER(?) ORDER BY m.created_at DESC, m.id DESC LIMIT 2000`, [name]);
    const rows = [
        ...(await relayVisibility.filter(chats)).map((r) => ({ ...r, _source: 'chat', _scope: Number(r.is_global) ? 'global' : 'channel' })),
        ...rooms.map((r) => ({ ...r, _source: 'room', _scope: 'room' })),
    ].map(project).filter((m) => fold(m.author.name) === fold(name));
    if (!rows.length) return null;
    rows.sort((a, b) => {
        if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? 1 : -1;
        if (a.source !== b.source) return a.source < b.source ? -1 : 1;
        return b._num - a._num;
    });
    const first = rows[0].author;
    const times = rows.map((m) => m.timestamp).sort();
    return {
        name: first.name,
        platform: first.platform,
        guest: Boolean(first.guest),
        relayed: Boolean(first.relayed),
        count: rows.length,
        first_at: times[0],
        last_at: times[times.length - 1],
    };
}

async function setOptOut(subject, hidden = true) {
    if (typeof subject !== 'string' || !subject.trim() || subject.length > 100) invalid('subject must be a nonempty subject id');
    const id = subject.trim();
    if (hidden === false) await database.run('DELETE FROM chat_archive_opt_outs WHERE subject_id = ?', [id]);
    else await database.run('INSERT INTO chat_archive_opt_outs (subject_id) VALUES (?) ON CONFLICT (subject_id) DO NOTHING', [id]);
    return { subject: id, hidden: hidden !== false };
}

module.exports = { messages, search, message, person, setOptOut };
