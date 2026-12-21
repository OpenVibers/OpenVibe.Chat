'use strict';

const { randomUUID } = require('node:crypto');
const db = require('../db/database');
const { eventOf } = require('../web/event-cards');
const { lineOk } = require('./global-standard');
const { isSubject } = require('./references');

const MAX_OFFSET = 5000;
const MAX_SESSIONS = 64;
const SESSION_MS = 10 * 60 * 1000;
const snapshots = new Map();
const KINDS = new Set(['clip', 'save', 'room', 'ai']);
const SORTS = new Set(['newest', 'oldest', 'popular']);

function options(query) {
    for (const name of ['q', 'topic', 'person']) {
        if (query[name] != null && (typeof query[name] !== 'string' || query[name].length > 80)) return null;
    }
    if (query.cursor != null && (typeof query.cursor !== 'string' || !/^[a-f0-9-]{36}\.\d{1,4}$/.test(query.cursor))) return null;
    if (query.kind && !KINDS.has(query.kind)) return null;
    if (query.sort && !SORTS.has(query.sort)) return null;
    const numbers = {};
    for (const name of ['offset', 'since', 'before', 'limit']) {
        if (query[name] == null) continue;
        if (typeof query[name] !== 'string' || !/^\d{1,15}$/.test(query[name])) return null;
        numbers[name] = Number(query[name]);
        if (name === 'offset' && numbers.offset > MAX_OFFSET) return null;
    }
    return { ...query, ...numbers, limit: Math.min(60, Math.max(1, numbers.limit || 25)), offset: numbers.offset || 0 };
}

function mediaHref(value, kind) {
    try {
        const url = new URL(value);
        if (url.username || url.password) return null;
        if (url.origin === 'https://openvibe.video') {
            const path = kind === 'clip' ? /^\/c\/\d+$/ : /^\/v\/\d+$/;
            if (path.test(url.pathname) || url.pathname === '/watch' && /^[a-z0-9_-]{11}$/i.test(url.searchParams.get('v') || '')) return url.href;
        }
        if (url.origin === 'https://openvibe.live') {
            const path = kind === 'clip' ? /^\/(?:clip|clips)\/[^/]+\/?$/ : /^\/vod\/[^/]+\/?$/;
            if (path.test(url.pathname)) return url.href;
        }
    } catch { /* Stored text may contain an incomplete URL. */ }
    return null;
}

function hrefOf(row) {
    if (!row.source_id) return null;
    if (row.kind === 'save') {
        const card = eventOf(row);
        const url = card?.kind === 'vod' && mediaHref(card.url, 'save');
        if (url) return url;
    }
    if (row.kind === 'clip') {
        let clipId;
        try { clipId = Number(JSON.parse(row.metadata || '{}')?.clip_id); } catch { /* not a clip card */ }
        if (row.message_type === 'clip' && Number.isSafeInteger(clipId) && clipId > 0) return 'https://openvibe.video/c/' + clipId;
        for (const raw of String(row.message || '').match(/https:\/\/[^\s<>"']+/g) || []) {
            const url = mediaHref(raw, 'clip');
            if (url) return url;
        }
    }
    if (row.kind === 'room' && isSubject(row.channel_subject)) {
        return 'https://openvibe.live/u/' + row.channel_subject;
    }
    return '/?message=' + Number(row.source_id);
}

function savedBroadcast(row) {
    const card = eventOf(row);
    return card?.kind === 'vod' && mediaHref(card.url, 'save') ? card : null;
}

function sourceOk(row) {
    if (row.message_type === 'system') return !!savedBroadcast(row);
    return (row.message_type === 'chat' || row.message_type === 'clip') && lineOk(row.message);
}

function project(row) {
    if (!sourceOk(row)) return null;
    const saved = savedBroadcast(row);
    const kind = saved ? 'save' : row.message_type === 'clip' || ['clip', 'clip_link'].includes(row.kind) ? 'clip'
        : row.kind === 'room' && isSubject(row.channel_subject) ? 'room' : 'ai';
    const label = saved ? saved.title : String(row.message || '').trim();
    if (!label) return null;
    return {
        id: Number(row.id), ts: row.ts, label: label.slice(0, 120), detail: saved?.sub || '',
        kind, person: row.username || null,
        messages: 1 + (row.replies || []).filter(message => lineOk(message)).length,
        href: hrefOf({ ...row, kind }), message_id: Number(row.source_id),
    };
}

async function readEvents({ since, before, ids, edge, sort, size = 250 } = {}) {
    const where = ["e.scope = 'global'", 'e.subject_id = 0'];
    const params = [];
    if (since) { where.push("e.ts >= to_char(to_timestamp(?) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')"); params.push(Math.floor(since / 1000)); }
    if (before) { where.push("e.ts < to_char(to_timestamp(?) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')"); params.push(Math.floor(before / 1000)); }
    if (ids) { where.push('e.id = ANY(?)'); params.push(ids); }
    const direction = sort === 'oldest' ? 'ASC' : 'DESC';
    if (edge) {
        where.push(`(e.ts, e.id) ${direction === 'ASC' ? '>' : '<'} (?, ?)`);
        params.push(edge.ts, edge.id);
    }
    params.push(size);
    const rows = await db.all(`SELECT e.id, e.ts, e.kind, cm.id AS source_id, cm.message, cm.message_type,
               cm.username, cm.metadata, cu.subject_id AS channel_subject,
               ARRAY(
                   SELECT r.message FROM chat_messages r
                   WHERE r.id > cm.id AND r.id <= cm.id + 1000 AND r.reply_to_id = cm.id
                     AND r.message_type = 'chat' AND ${db.publicGlobalTimelineSource('r')}
               ) AS replies
        FROM chat_timeline_events e
        JOIN chat_messages cm ON e.message_id = cm.id AND ${db.publicGlobalTimelineSource('cm')}
        LEFT JOIN ctx_users cu ON cm.channel_user_id = cu.id
        WHERE ${where.join(' AND ')}
        ORDER BY e.ts ${direction}, e.id ${direction} LIMIT ?`, params);
    return rows;
}

function matched(event, { q, topic, person, kind }) {
    const text = (event.label + ' ' + event.detail).toLowerCase();
    return (!kind || event.kind === kind)
        && (!person?.trim() || event.person?.toLowerCase() === person.trim().toLowerCase())
        && [q, topic].every(value => !value?.trim() || text.includes(value.trim().toLowerCase()));
}

async function collect(filters, limit) {
    const events = [];
    let edge;
    const size = 250;
    do {
        const rows = await readEvents({ ...filters, edge, size });
        for (const row of rows) {
            const event = project(row);
            if (event && matched(event, filters)) events.push(event);
        }
        if (filters.sort === 'popular') {
            events.sort((a, b) => b.messages - a.messages || b.ts.localeCompare(a.ts) || b.id - a.id);
            events.length = Math.min(events.length, limit);
        } else if (events.length >= limit) break;
        edge = rows.length === size ? rows[rows.length - 1] : null;
    } while (edge);
    return events;
}

function response(events, { legacy, hasMore, nextOffset, nextCursor = null }) {
    return {
        events: events.map(({ message_id, person, messages, href, ...event }) => legacy
            ? { ...event, message_id }
            : { ...event, person, messages, href }),
        hasMore, nextOffset, nextCursor,
    };
}

// Keep only the initial order and IDs in the snapshot. Re-read public data and counts on every page.
async function browse({ limit = 25, offset = 0, cursor, legacy = false, paginate = true, ...filters }) {
    const key = JSON.stringify(['q', 'topic', 'person', 'kind', 'sort', 'since', 'before'].map(name => filters[name] ?? null));
    let sessionId, snapshot, position;
    if (cursor) {
        const parts = cursor.split('.');
        sessionId = parts[0];
        position = Number(parts[1]);
        snapshot = snapshots.get(sessionId);
        if (!snapshot || snapshot.expiry <= Date.now() || snapshot.key !== key) return { expired: true };
    } else {
        const events = await collect(filters, paginate ? MAX_OFFSET + 1 : offset + limit + 1);
        const page = events.slice(offset, Math.min(offset + limit, MAX_OFFSET + 1));
        position = offset + page.length;
        const hasMore = position < Math.min(events.length, MAX_OFFSET + 1);
        if (!paginate || !hasMore) return response(page, { legacy, hasMore, nextOffset: position });
        for (const [id, entry] of snapshots) if (entry.expiry <= Date.now()) snapshots.delete(id);
        if (snapshots.size >= MAX_SESSIONS) snapshots.delete(snapshots.keys().next().value);
        sessionId = randomUUID();
        snapshots.set(sessionId, { ids: events.slice(0, MAX_OFFSET + 1).map(event => event.id), expiry: Date.now() + SESSION_MS, key });
        return response(page, { legacy, hasMore, nextOffset: position, nextCursor: sessionId + '.' + position });
    }
    const events = [];
    let next = position;
    while (next < snapshot.ids.length && events.length <= limit) {
        const ids = snapshot.ids.slice(next, next + Math.max(40, limit + 1));
        const found = (await readEvents({ ids })).map(project).filter(Boolean);
        const rows = new Map(found.map(row => [row.id, row]));
        for (const id of ids) {
            const event = rows.get(id);
            if (event && matched(event, filters)) {
                if (events.length === limit) return response(events, { legacy, hasMore: true, nextOffset: next, nextCursor: sessionId + '.' + next });
                events.push(event);
            }
            next++;
        }
    }
    return response(events, { legacy, hasMore: false, nextOffset: next });
}

module.exports = { options, browse, sourceOk, savedBroadcast };
