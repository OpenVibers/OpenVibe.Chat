'use strict';

const { randomUUID } = require('node:crypto');
const db = require('../db/database');
const { eventOf } = require('../web/event-cards');
const { lineOk } = require('./global-standard');
const { isSubject } = require('./references');
const hard = require('../ai/hard-moments');

const MAX_OFFSET = 5000;
const MAX_SESSIONS = 64;
const MAX_CHECKPOINTS = 256;
const MAX_RANKS = 100_000;
const SCAN_SIZE = 125;
const SCAN_BATCHES = 4;
const LEGACY_SCAN_MS = 4000;
const SESSION_MS = 10 * 60 * 1000;
const snapshots = new Map();
const KINDS = new Set(['clip', 'save', 'room', 'ai']);
const SORTS = new Set(['newest', 'oldest', 'popular']);

function options(query) {
    for (const name of ['q', 'topic', 'person']) {
        if (query[name] != null && (typeof query[name] !== 'string' || query[name].length > 80)) return null;
    }
    if (query.cursor != null && (typeof query.cursor !== 'string' || !/^[a-f0-9-]{36}\.\d{1,12}$/.test(query.cursor))) return null;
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

function mediaHref(value, kind, { allowWatch = kind === 'save' } = {}) {
    try {
        const url = new URL(value);
        if (url.username || url.password) return null;
        if (url.origin === 'https://openvibe.video') {
            const path = kind === 'clip' ? /^\/c\/\d+$/ : /^\/v\/\d+$/;
            if (path.test(url.pathname) || allowWatch && url.pathname === '/watch' && /^[a-z0-9_-]{11}$/i.test(url.searchParams.get('v') || '')) return url.href;
        }
        if (url.origin === 'https://openvibe.live') {
            const path = kind === 'clip' ? /^\/(?:clip|clips)\/[^/]+\/?$/ : /^\/vod\/[^/]+\/?$/;
            if (path.test(url.pathname)) return url.href;
        }
    } catch { /* Stored text may contain an incomplete URL. */ }
    return null;
}

// A bare /watch URL can refer to an upload, a recording or a clip. Only a
// typed clip row can identify such an alias without asking its destination.
function clipHref(row) {
    const typed = row.message_type === 'clip';
    if (typed) {
        let clipId;
        try { clipId = Number(JSON.parse(row.metadata || '{}')?.clip_id); } catch { /* no clip card id */ }
        if (Number.isSafeInteger(clipId) && clipId > 0) return 'https://openvibe.video/c/' + clipId;
    }
    for (const raw of String(row.message || '').match(/https:\/\/[^\s<>"'`()[\]{}]+/g) || []) {
        const url = mediaHref(raw.replace(/[.,!?;:]+$/, ''), 'clip', { allowWatch: typed });
        if (url) return url;
    }
    return null;
}

// Call only on an already eligible Global source. A channel link is context,
// never evidence that a non-Global message may be used in this feed.
function sourceContext(row) {
    const subject = isSubject(row.channel_subject) && row.channel_subject;
    const name = typeof row.channel_username === 'string' && row.channel_username.trim();
    const where = subject && name ? '#' + name : 'global';
    const clip = clipHref(row);
    const fallback = '/?message=' + Number(row.source_id ?? row.id);
    if (clip || row.message_type === 'clip') return { kind: 'clip', href: clip || fallback, where };
    if (subject) return { kind: 'room', href: 'https://openvibe.live/u/' + subject, where };
    return { kind: 'ai', href: fallback, where };
}

function savedBroadcast(row) {
    const card = eventOf(row);
    const href = card?.kind === 'vod' && mediaHref(card.url, 'save');
    return href ? { ...card, href } : null;
}

function sourceOk(row) {
    if (row.message_type === 'system') return !!savedBroadcast(row);
    // Somebody's hard moment is not a moment on the timeline (server/ai/hard-moments.js), also one cited before that rule.
    return (row.message_type === 'chat' || row.message_type === 'clip') && lineOk(row.message) && !hard.speaksOf(row.message);
}

function project(row) {
    if (!sourceOk(row)) return null;
    const saved = savedBroadcast(row);
    const context = saved ? { kind: 'save', href: saved.href } : sourceContext(row);
    const label = saved ? saved.title : String(row.message || '').trim();
    if (!label) return null;
    return {
        id: Number(row.id), ts: row.ts, label: label.slice(0, 120), detail: saved?.sub || '',
        kind: context.kind, person: saved?.creator || row.username || null,
        messages: 1 + (row.replies || []).filter(message => lineOk(message)).length,
        href: context.href, message_id: Number(row.source_id),
    };
}

// Limit the indexed, cheap timeline candidates before asking for any public
// message, identity, recording or reply projections. The optional legacy text
// prefilter is a superset; readEvents and matched still make the final decision.
async function candidates({ since, before, sort }, watermark, edge = null, legacyText = '') {
    const where = ["e.scope = 'global'", 'e.subject_id = 0', 'e.message_id IS NOT NULL', 'e.id <= ?'];
    const params = [watermark];
    if (since) { where.push("e.ts >= to_char(to_timestamp(?) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')"); params.push(Math.floor(since / 1000)); }
    if (before) { where.push("e.ts < to_char(to_timestamp(?) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')"); params.push(Math.floor(before / 1000)); }
    const direction = sort === 'oldest' ? 'ASC' : 'DESC';
    if (edge) {
        where.push(`(e.ts, e.id) ${direction === 'ASC' ? '>' : '<'} (?, ?)`);
        params.push(edge.ts, edge.id);
    }
    if (legacyText) {
        // Saved notices use structured metadata. Non-ASCII text needs the
        // exact JS case folding, not the database's locale-dependent lower().
        const ascii = /^[\x00-\x7f]+$/.test(legacyText);
        where.push(`(source.message_type = 'system' OR octet_length(source.message) <> length(source.message)${ascii
            ? ' OR strpos(lower(source.message COLLATE "C"), ?) > 0' : ''})`);
        if (ascii) params.push(legacyText);
    }
    return db.all(`SELECT e.id, e.ts FROM chat_timeline_events e
        ${legacyText ? 'JOIN chat_messages source ON source.id = e.message_id' : ''}
        WHERE ${where.join(' AND ')} ORDER BY e.ts ${direction}, e.id ${direction} LIMIT ?`, [...params, SCAN_SIZE]);
}

async function readEvents(ids, { withReplies = true, dayView = false } = {}) {
    if (!ids.length) return new Map();
    // The lateral fence resolves each selected source by PK; the planner
    // cannot move Archive's expensive eligibility join ahead of that lookup.
    const rows = await db.all(`SELECT e.id, e.ts, cm.id AS source_id, cm.message, cm.message_type,
               cm.username, cm.metadata${dayView ? ", cm.user_id, cm.timestamp" : ""}, cu.subject_id AS channel_subject, cu.username AS channel_username${withReplies ? `,
               ARRAY(
                   SELECT r.message FROM chat_messages r
                   WHERE r.reply_to_id = cm.id AND r.id <> cm.id
                     AND r.message_type = 'chat' AND ${db.publicGlobalTimelineSource('r')}
               ) AS replies` : ''}
        FROM chat_timeline_events e
        JOIN LATERAL (
            SELECT cm.id, cm.message, cm.message_type, cm.username, cm.metadata, cm.channel_user_id, cm.stream_id${dayView ? ", cm.user_id, cm.timestamp" : ""}
            FROM chat_messages cm
            WHERE cm.id = e.message_id AND ${db.publicGlobalTimelineSource('cm')}
            OFFSET 0
        ) cm ON true
        LEFT JOIN ctx_users cu ON cu.id = ${db.globalTimelineChannel('cm')}
        WHERE e.scope = 'global' AND e.subject_id = 0 AND e.id = ANY(?::bigint[])`, [ids]);
    // The homepage alone needs grouping identities. They are not part of the
    // public timeline response. A saved notice has no author ID: Live emits its
    // Global and channel copies with the same typed recording URL, and only the
    // channel copy identifies its owner. Use an eligible, listed copy of a broadcast
    // Live confirms as public now, the archive's own rule (archive.js CHAT_SCOPED);
    // absent or ambiguous evidence leaves the notice separate.
    const owners = dayView ? await savedOwners(rows).catch(() => new Map()) : null;
    return new Map(rows.map(row => {
        const event = project(row);
        if (!event || !dayView) return event;
        const owner = owners.get(event.href);
        const personId = Number(row.user_id);
        const identity = event.kind === 'save' ? (row.user_id == null && row.username === 'OpenVibe.Live' ? owner : null)
            : Number.isSafeInteger(personId) && personId > 0 ? 'user:' + personId : null;
        return { ...event, identity };
    }).filter(Boolean).map(event => [event.id, event]));
}

async function savedOwners(rows) {
    const saves = rows.filter(row => row.user_id == null && row.username === 'OpenVibe.Live' && savedBroadcast(row));
    const urls = [...new Set(saves.map(row => savedBroadcast(row).url))];
    if (!urls.length) return new Map();
    const { archiveChatKept, archiveChatPlace } = require('../archive/chat-eligibility');
    const { listedSql } = require('../live-context');
    const meta = "CASE WHEN notice.metadata IS JSON OBJECT THEN notice.metadata::jsonb END";
    // Limit by the selected day and the maximum ordinary ingress retry window,
    // using the timestamp index. Keep only a stable owner for an exact URL.
    // No title, display spelling, or unidentified channel is identity evidence.
    const dates = saves.map(row => Date.parse(String(row.timestamp).replace(' ', 'T') + (/[zZ]|[+-]\d\d:\d\d$/.test(row.timestamp) ? '' : 'Z'))).filter(Number.isFinite);
    if (!dates.length) return new Map();
    const stamp = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
    const bounds = [stamp(Math.min(...dates) - 3600000), stamp(Math.max(...dates) + 3600000)];
    const candidates = await db.all(`SELECT DISTINCT (${meta}) ->> 'url' AS url, s.user_id AS owner
        FROM chat_messages notice JOIN ctx_streams s ON s.id = notice.stream_id AND s.user_id = notice.channel_user_id
        LEFT JOIN ctx_managed_streams ms ON ms.id = s.managed_stream_id
        WHERE notice.timestamp BETWEEN ? AND ? AND notice.is_global = 0 AND notice.user_id IS NULL
          AND notice.username = 'OpenVibe.Live' AND notice.message_type = 'system'
          AND (${meta}) ->> 'kind' = 'vod_link' AND (${meta}) ->> 'url' = ANY(?::text[])
          AND ${archiveChatKept('notice')} AND ${archiveChatPlace('notice', undefined, 'notice.is_global = 0')}
          AND NOT EXISTS (SELECT 1 FROM ctx_users u JOIN archive_opt_outs o ON o.subject_id = u.subject_id WHERE u.id = s.user_id)
          AND s.archive_public = 1 AND ${listedSql('s', 'ms')}`, [...bounds, urls]);
    const owners = new Map(), ambiguous = new Set();
    for (const row of candidates) {
        const owner = Number(row.owner);
        const href = mediaHref(row.url, 'save');
        if (!href || !Number.isSafeInteger(owner) || owner <= 0) continue;
        const key = 'user:' + owner;
        if (owners.has(href) && owners.get(href) !== key) ambiguous.add(href);
        owners.set(href, key);
    }
    for (const href of ambiguous) owners.delete(href);
    return owners;
}

function matched(event, { q, topic, person, kind }) {
    const text = (event.label + ' ' + event.detail).toLowerCase();
    return (!kind || event.kind === kind)
        && (!person?.trim() || event.person?.toLowerCase() === person.trim().toLowerCase())
        && [q, topic].every(value => !value?.trim() || text.includes(value.trim().toLowerCase()));
}

function response(events, { legacy, dayView, hasMore, nextOffset, nextCursor = null, scanning = false }) {
    return {
        events: events.map(({ message_id, person, messages, href, identity, ...event }) => dayView
            ? { ...event, person, href, identity, message_id }
            : legacy
            ? { ...event, message_id }
            : { ...event, person, messages, href }),
        hasMore, nextOffset, nextCursor, scanning,
    };
}

// Live's installed classic and iframe-fallback clients continue with the
// previous row's timestamp only; they cannot advance an empty cursor page.
function legacyOptions(query) {
    const number = (value) => {
        const n = typeof value === 'string' ? Number.parseInt(value, 10) : NaN;
        return Number.isSafeInteger(n) ? n : null;
    };
    return {
        before: number(query.before), since: number(query.since),
        q: typeof query.q === 'string' ? query.q.trim().slice(0, 60) : '',
        limit: Math.min(60, Math.max(1, number(query.limit) || 25)),
    };
}

async function browseLegacy({ before, since, q, limit, retryTimeout = false }) {
    const deadline = retryTimeout ? performance.now() + LEGACY_SCAN_MS : null;
    const setRemaining = async () => {
        if (deadline === null) return;
        const ms = Math.ceil(deadline - performance.now());
        if (ms <= 0) throw Object.assign(new Error('Legacy timeline read deadline'), { code: 'timeline.deadline' });
        // Scope the SQL deadline to this read transaction, never the pool.
        await db.get("SELECT set_config('statement_timeout', ?, true)", [String(ms)]);
    };
    const filters = { before, since, q };
    const legacyText = q.toLowerCase();
    const page = (events, hasMore) => {
        const { events: rows } = response(events, { legacy: true, hasMore });
        return { events: rows, hasMore };
    };
    const scan = async () => {
        await setRemaining();
        const tip = await db.get('SELECT max(id) AS id FROM chat_timeline_events');
        const events = [];
        let edge;
        for (;;) {
            await setRemaining();
            const raw = await candidates(filters, tip.id ?? 0, edge, legacyText);
            if (!raw.length) return page(events, false);
            await setRemaining();
            // Legacy callers do not receive reply counts, so don't load them.
            const projected = await readEvents(raw.map(row => row.id), { withReplies: false });
            for (const row of raw) {
                const event = projected.get(Number(row.id));
                if (!event || !matched(event, filters)) continue;
                if (events.length < limit) events.push(event);
                // The next legacy request uses an exclusive timestamp, not
                // an ID cursor. Only advertise a page it can actually reach.
                else if (event.ts < events[events.length - 1].ts) return page(events, true);
            }
            if (raw.length < SCAN_SIZE) return page(events, false);
            edge = raw[raw.length - 1];
        }
    };
    // Only the opt-in SQL timeout needs a transaction. Release the connection
    // between queries while an installed Live client searches older history.
    return retryTimeout ? db.transaction(scan, { readOnly: true, retries: 0 }) : scan();
}

function remember(snapshot, state) {
    const step = ++snapshot.step;
    snapshot.points.set(step, state);
    if (snapshot.points.size > MAX_CHECKPOINTS) snapshot.points.delete(snapshot.points.keys().next().value);
    return snapshot.id + '.' + step;
}

function finish(snapshot, state, events, more, opts, scanning = false) {
    return response(events, {
        legacy: opts.legacy, dayView: opts.dayView, hasMore: more, nextOffset: state.position,
        nextCursor: more && opts.paginate ? remember(snapshot, state) : null, scanning,
    });
}

// Chronological ordering is intrinsic. A bounded keyset walk caches only opaque
// checkpoints, not an ID per historical row; new event IDs are for a fresh view.
async function chronological(snapshot, state, filters, opts) {
    const events = [];
    let { edge, skip, position } = state;
    for (let batch = 0; batch < SCAN_BATCHES; batch++) {
        const raw = await candidates(filters, snapshot.watermark, edge);
        const projected = await readEvents(raw.map(row => row.id), opts.dayView ? { dayView: true, withReplies: false } : undefined);
        for (const row of raw) {
            const event = projected.get(Number(row.id));
            if (event && matched(event, filters)) {
                if (skip) skip--;
                else if (events.length === opts.limit) return finish(snapshot, { edge, skip, position }, events, true, opts);
                else events.push(event);
                position++;
            }
            edge = row;
        }
        if (raw.length < SCAN_SIZE) return finish(snapshot, { edge, skip, position }, events, false, opts);
    }
    // A sparse filter may yield a short or empty page while history remains to
    // inspect. Never signal end-of-history until the candidate walk reaches it.
    return finish(snapshot, { edge, skip, position }, events, true, opts, true);
}

async function gatherRanks(snapshot, filters) {
    // This collection can span multiple requests. No ranked result is returned
    // until the ranking is known. The shared promise prevents duplicate work.
    if (!snapshot.ranking) snapshot.ranking = (async () => {
        for (let batch = 0; batch < SCAN_BATCHES; batch++) {
            const raw = await candidates(filters, snapshot.watermark, snapshot.rankEdge);
            const projected = await readEvents(raw.map(row => row.id));
            for (const row of raw) {
                const event = projected.get(Number(row.id));
                if (event && matched(event, filters)) {
                    if (snapshot.rankCount === MAX_RANKS) {
                        snapshot.ranks.clear();
                        snapshot.tooBroad = true;
                        return;
                    }
                    // The candidate walk is already newest then ID. Append IDs
                    // in that order to preserve ties without storing text/times.
                    let bucket = snapshot.ranks.get(event.messages);
                    if (!bucket) snapshot.ranks.set(event.messages, bucket = []);
                    bucket.push(event.id);
                    snapshot.rankCount++;
                }
            }
            snapshot.rankEdge = raw[raw.length - 1] || snapshot.rankEdge;
            if (raw.length < SCAN_SIZE) {
                snapshot.ranked = [...snapshot.ranks.keys()].sort((a, b) => b - a).flatMap(score => snapshot.ranks.get(score));
                snapshot.ranks.clear();
                return;
            }
        }
    })().finally(() => { snapshot.ranking = null; });
    return snapshot.ranking;
}

async function popular(snapshot, point, filters, opts) {
    if (!snapshot.ranked) {
        if (!snapshot.tooBroad) await gatherRanks(snapshot, filters);
        if (snapshot.tooBroad) return { tooBroad: true };
        if (!snapshot.ranked) return finish(snapshot, point, [], true, opts, true);
    }
    // Freeze the ordering, not eligibility or displayed counts. On continuation
    // recheck sources/replies instead of trusting the initial ranking projection.
    const events = [];
    let { position } = point;
    for (let batch = 0; batch < SCAN_BATCHES && position < snapshot.ranked.length; batch++) {
        const ids = snapshot.ranked.slice(position, position + SCAN_SIZE);
        const projected = await readEvents(ids);
        for (const id of ids) {
            const event = projected.get(id);
            if (event && matched(event, filters)) {
                if (events.length === opts.limit) return finish(snapshot, { position }, events, true, opts);
                events.push(event);
            }
            position++;
        }
    }
    const more = position < snapshot.ranked.length;
    return finish(snapshot, { position }, events, more, opts, more);
}

async function browse({ limit = 25, offset = 0, cursor, legacy = false, paginate = true, ...filters }) {
    const key = JSON.stringify(['q', 'topic', 'person', 'kind', 'sort', 'since', 'before'].map(name => filters[name] ?? null));
    let snapshot, point;
    if (cursor) {
        const [id, step] = cursor.split('.');
        snapshot = snapshots.get(id);
        point = snapshot?.points.get(Number(step));
        if (!point || snapshot.expiry <= Date.now() || snapshot.key !== key) return { expired: true };
    } else {
        const tip = await db.get('SELECT max(id) AS id FROM chat_timeline_events');
        snapshot = { id: randomUUID(), key, watermark: tip.id ?? 0, expiry: Date.now() + SESSION_MS,
            points: new Map(), step: 0, ranks: new Map(), rankCount: 0 };
        point = filters.sort === 'popular' ? { position: offset } : { edge: null, skip: offset, position: 0 };
    }
    const read = filters.sort === 'popular' ? popular : chronological;
    const result = await read(snapshot, point, filters, { limit, legacy, paginate });
    if (!cursor && result.nextCursor) {
        for (const [id, entry] of snapshots) if (entry.expiry <= Date.now()) snapshots.delete(id);
        if (snapshots.size >= MAX_SESSIONS) snapshots.delete(snapshots.keys().next().value);
        snapshots.set(snapshot.id, snapshot);
    }
    return result;
}

async function eventById(id) { return (await readEvents([id], { withReplies: false })).get(id) || null; }
// Internal server-rendered day view only. The public browse options cannot
// request grouping keys, nor does the browser receive those keys as markup.
async function dayEvents({ since, before, limit = 60 }) {
    const tip = await db.get('SELECT max(id) AS id FROM chat_timeline_events');
    const result = await chronological({ watermark: tip.id ?? 0 }, { edge: null, skip: 0, position: 0 },
        { since, before }, { limit: Math.min(60, Math.max(1, limit)), dayView: true, paginate: false });
    return result.events;
}

module.exports = { options, browse, legacyOptions, browseLegacy, sourceOk, savedBroadcast, sourceContext, dayEvents, eventById };
