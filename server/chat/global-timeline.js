'use strict';

const db = require('../db/database');
const { eventOf } = require('../web/event-cards');
const { lineOk } = require('./global-standard');

const MAX_OFFSET = 5000;
const KINDS = new Set(['clip', 'save', 'room', 'ai']);
const SORTS = new Set(['newest', 'oldest', 'popular']);
const PUBLIC_SOURCE = "cm.is_global = 1 AND cm.is_deleted = 0 AND COALESCE(cm.is_filtered, 0) = 0 AND (cm.auto_delete_at IS NULL OR datetime(cm.auto_delete_at) > ov_now())";

function options(query) {
    for (const name of ['q', 'topic', 'person']) {
        if (query[name] != null && (typeof query[name] !== 'string' || query[name].length > 80)) return null;
    }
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
    if (!row.source_id || row.message_type === 'chat' && !lineOk(row.message)) return null;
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
    if (row.kind === 'room' && /^[a-z0-9_.-]{1,80}$/i.test(row.channel || '')) {
        return 'https://openvibe.live/u/' + encodeURIComponent(row.channel);
    }
    return '/?message=' + Number(row.source_id);
}

async function browse({ q, topic, person, kind, sort, since, before, limit, offset }) {
    // Join only still-public Global posts. The private room log and non-Global source rows are separate.
    // Restrict reply counts to the linked post and the next 1,000 chat ids, and expose only counts.
    const params = [];
    const where = [];
    for (const value of [q, topic]) {
        if (!value?.trim()) continue;
        where.push("strpos(lower(label || ' ' || COALESCE(detail, '')), lower(?)) > 0");
        params.push(value.trim());
    }
    if (person?.trim()) { where.push('lower(person) = lower(?)'); params.push(person.trim()); }
    if (kind) { where.push('kind = ?'); params.push(kind); }
    if (since) { where.push("ts >= to_char(to_timestamp(?) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')"); params.push(Math.floor(since / 1000)); }
    if (before) { where.push("ts < to_char(to_timestamp(?) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')"); params.push(Math.floor(before / 1000)); }
    const order = sort === 'oldest' ? 'ts ASC, id ASC'
        : sort === 'popular' ? 'messages DESC, ts DESC, id DESC'
            : 'ts DESC, id DESC';
    const rows = await db.all(`WITH moments AS (
        SELECT e.id, e.ts, e.label, e.detail, cm.id AS source_id, cm.message, cm.message_type,
               cm.metadata, cu.username AS channel,
               COALESCE(cm.username, '') AS person,
               CASE
                 WHEN e.kind IN ('save', 'vod', 'vod_link') THEN 'save'
                 WHEN e.kind IN ('clip', 'clip_link') OR cm.message_type = 'clip' THEN 'clip'
                 WHEN e.kind = 'room' THEN 'room'
                 ELSE 'ai'
               END AS kind,
               CASE WHEN cm.id IS NULL THEN 0 ELSE 1 + (
                 SELECT COUNT(*) FROM chat_messages r
                 WHERE r.id > cm.id AND r.id <= cm.id + 1000 AND r.reply_to_id = cm.id
                   AND r.is_global = 1 AND r.is_deleted = 0 AND COALESCE(r.is_filtered, 0) = 0
                   AND (r.auto_delete_at IS NULL OR datetime(r.auto_delete_at) > ov_now())
               ) END AS messages
        FROM chat_timeline_events e
        LEFT JOIN chat_messages cm ON e.message_id = cm.id AND ${PUBLIC_SOURCE}
        LEFT JOIN ctx_users cu ON cm.channel_user_id = cu.id
        WHERE e.scope = 'global' AND e.subject_id = 0
          AND (e.message_id IS NULL OR cm.id IS NOT NULL)
    )
    SELECT * FROM moments ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY ${order} LIMIT ? OFFSET ?`, [...params, limit + 1, offset]);

    return {
        events: rows.slice(0, limit).map((row) => ({
            id: Number(row.id), ts: row.ts, label: row.label, detail: row.detail,
            kind: row.kind, person: row.message_type === 'chat' && !lineOk(row.message) ? null : row.person || null,
            messages: Number(row.messages), href: hrefOf(row),
        })),
        hasMore: rows.length > limit && offset + limit <= MAX_OFFSET,
    };
}

module.exports = { options, browse };
