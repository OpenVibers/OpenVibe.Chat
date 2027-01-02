'use strict';
/**
 * The public chat archive API (plan-public-chat-1218 piece 3; capability chat.archive.read,
 * contracts chat.archive-request@1 / chat.archive-search-request@1 and the archive result
 * schemas). Four GETs over the one archive layer every surface shares
 * (server/archive/archive.js) — nothing here re-decides visibility:
 *
 *   GET /api/v1/archive/messages           keyset-paged listings, filters as query params
 *   GET /api/v1/archive/search?q=          whole-word full-text search (q required)
 *   GET /api/v1/archive/messages/stream    SSE: `messages` frames as public messages land
 *   GET /api/v1/archive/messages/:id       one message with its neighbours
 *   GET /api/v1/archive/people/:name       one person's identity, counts and newest page
 *   POST /api/v1/archive/claims            reserved for private relay-name claims (disabled in the app)
 *   GET /api/v1/archive/claims             reserved for the caller's private claims (disabled in the app)
 *
 * Mounted in app.js with the shared API middleware (CORS, the per-address /api limiter,
 * ban checks, then limits.identify + limits.reads('chat.archive.read')): anonymous reads
 * keep the lower per-address limit below. A signed-in Network user gets the per-person
 * tier; ordinary Live bot tokens do not. Every answer — refusals included — is no-store
 * (removal and opt-out must leave at once) in the contracts envelope { ok, ... } /
 * { ok: false, error }.
 *
 * Mounted behind the same archive gate as the /logs pages (config.archivePages): on by
 * default now the settings opt-out write path exists (CHAT_ARCHIVE_PAGES=0 turns it off).
 */
const express = require('express');
const { noTraining } = require('openvibe-shared/agent-layer');
const aiTraining = require('./ai-training');
const rateLimit = require('express-rate-limit');
const { createChatArchive, timeBound } = require('./archive');
const { mountRelayClaimRoutes } = require('./claims-api');

const ANON_PER_ADDRESS_MINUTE = 60;
// after/before that are not a time answer 400 in every scope (an empty list would look like an empty archive).
const BOUND_ERROR = 'after and before must be an ISO date (2026-12-01) or instant (2026-12-01T10:00:00Z)';

/** First middleware at the mount: nothing on this API is ever shared-cacheable. */
function noStore(req, res, next) {
    res.set('Cache-Control', 'no-store');
    next();
}

const { apiTokenAllows } = require('../auth/auth');

/** The higher tier is granted only to an eligible caller token (capability
 *  chat.archive.read): the same eligibility optionalAuth applies — a resolved,
 *  not-banned identity, never a Dock token — and for an hbt_ API token the token must
 *  additionally carry the archive capability scope (apiTokenAllows alone would pass any
 *  read-scoped bot). Live does not currently issue that scope, so its standard tokens
 *  count by address like any other ineligible caller. */
function tierEligible(req, res, next) {
    const u = req.ovActorUser;
    if (u) {
        let ok = !u.is_banned && u.auth_source !== 'dock';
        if (ok && u.auth_source === 'api_token') {
            const scopes = Array.isArray(u.scopes) ? u.scopes : [];
            ok = apiTokenAllows(req, scopes) && scopes.includes('chat.archive.read');
        }
        if (!ok) req.ovActorUser = null;
    }
    next();
}

/** Mounted EARLY (ahead of the shared CORS/ban/limiter stack) for this path only: every
 *  refusal the shared middleware issues for the archive — CORS, ban, per-address limit —
 *  leaves in the contracts envelope with no-store, statuses and Retry-After preserved.
 *  Successful responses pass through untouched (they already carry the envelope). */
function envelopeRefusals(req, res, next) {
    res.set('Cache-Control', 'no-store');
    const end = res.end.bind(res);
    let wrote = false;
    const write = res.write && res.write.bind(res);
    if (write) {
        res.write = (...args) => { wrote = true; return write(...args); };
    }
    res.end = (chunk, ...rest) => {
        if (!wrote && res.statusCode >= 400 && chunk != null) {
            const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
            let body = null;
            try { body = JSON.parse(text); } catch { /* not JSON: replaced below */ }
            if (!body || body.ok !== false) {
                const error = body && typeof body.error === 'string' && body.error ? body.error : 'Request refused';
                res.removeHeader('Content-Type');
                res.removeHeader('Content-Length');
                res.setHeader('Content-Type', 'application/json');
                return end(JSON.stringify({ ok: false, error }), ...rest);
            }
        }
        return end(chunk, ...rest);
    };
    next();
}

/** limits.reads answers the SDK's problem+json 429; this API's contract envelope is
 *  { ok: false, error } — rewrite the refusal body, preserving Retry-After. */
function envelope429(readsMw) {
    return (req, res, next) => {
        const end = res.end.bind(res);
        let done = false;
        res.end = (chunk, ...rest) => {
            if (!done && res.statusCode === 429) {
                done = true;
                res.removeHeader('Content-Type');
                res.setHeader('Content-Type', 'application/json');
                return end(JSON.stringify({ ok: false, error: 'Too many archive requests, slow down partner' }), ...rest);
            }
            return end(chunk, ...rest);
        };
        readsMw(req, res, (err) => { res.end = end; next(err); });
    };
}

// Only the released v1 public fields, including the external source and its channel.
function messageV1({ ref, source, scope, relayChannel, roomId, serverId, author, text, timestamp, editedAt, replyToRef }) {
    return { ref, source, scope, relayChannel, roomId, serverId, author, text, timestamp, editedAt, replyToRef };
}

function personV1({ ref, kind, displayName, subjectId, platform, counts: { chat, rooms, relay, total } }) {
    // The released schema permits the relay count on known identities only.
    return { ref, kind, displayName, subjectId, platform, counts: { chat, rooms, ...(kind !== 'unknown' ? { relay } : {}), total } };
}

const PAGE_FIELDS = ['order', 'limit', 'platform', 'cursor'];
const LIST_FIELDS = [...PAGE_FIELDS, 'scope', 'roomSlug', 'serverSlug', 'channelSlug', 'channel', 'relayChannel', 'person', 'after', 'before'];
// The stream takes the listing filters but not paging: it seeds from the newest page, then
// follows the keyset cursor (accepted back as ?cursor= on reconnect).
const STREAM_FIELDS = LIST_FIELDS.filter((f) => !PAGE_FIELDS.includes(f) || f === 'platform' || f === 'cursor');
/** Live tails at once: 64, or a smaller number from the environment (tests); anything else is 64. */
function streamCap(raw) { const n = Number(raw); return Number.isInteger(n) && n > 0 && n < 64 ? n : 64; }
const STREAM_POLL_MS = 1000;
const STREAM_LIFETIME_MS = 5 * 60000;
const STREAM_MAX_CONNECTIONS = streamCap(process.env.CHAT_ARCHIVE_STREAM_CAP);
const STREAM_PAGE = 50;
const STREAM_MAX_PAGES_PER_TICK = 20;
// Dedupe memory bound per connection (eviction watermark in the stream route). The env knob
// exists so tests can prove the bound at a small cap instead of streaming ten thousand rows.
const STREAM_SEEN_MAX = Math.max(200, Number(process.env.CHAT_STREAM_SEEN_MAX) || 10000);
const STREAM_SEEN_KEEP = process.env.CHAT_STREAM_SEEN_MAX ? Math.floor(STREAM_SEEN_MAX / 2) : 5000;
const STREAM_MAX_PENDING_BYTES = 1024 * 1024;
// Bytes of delivered-id runs a stream cursor carries over all sources (see the stream
// route), varint-packed: a whole seed page (50 rows, even if no two ids touch) always fits
// with room for hundreds of later rows, and the cursor stays a few KB of URL.
const STREAM_RESUME_BYTES = 2048;
// The timestamp forms ov_ts reads (migrations/0001_initial.sql), parsed by the stream route.
// Only ASCII spaces may stand before the zone, as in archive.js's BOUND_RE.
const TS_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:[ \t\n\v\f\r]*(Z|z|[+-]\d{2}(?::?\d{2})?))?)?$/;
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
// Days since 1970-01-01 of a proleptic Gregorian date (any year: Date.UTC reads 0-99 as 19xx).
function civilDays(y, m, d) {
    const yy = m <= 2 ? y - 1 : y;
    const era = Math.floor(yy / 400);
    const yoe = yy - era * 400;
    const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
    return era * 146097 + yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy - 719468;
}
// Sorted, disjoint [lo, hi] runs of ids: the stream's delivered-id memory.
function runIndex(runs, n) {
    let lo = 0, hi = runs.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (runs[mid][1] < n - 1) lo = mid + 1; else hi = mid; }
    return lo;
}
function runsAdd(runs, n) {
    const i = runIndex(runs, n);
    const r = runs[i];
    if (!r || r[0] > n + 1) { runs.splice(i, 0, [n, n]); return; }
    if (n < r[0]) r[0] = n;
    if (n > r[1]) r[1] = n;
    const next = runs[i + 1];
    if (next && next[0] <= r[1] + 1) { r[1] = Math.max(r[1], next[1]); runs.splice(i + 1, 1); }
}
function runsHas(runs, n) {
    const r = runs[runIndex(runs, n + 1)];
    return !!r && r[0] <= n && n <= r[1];
}
// Runs packed for a cursor: per run, unsigned LEB128 varints of the space below it (lo - 1
// for the first, lo - previous hi - 2 after it: runs never touch) and of its length - 1.
// Canonical by construction, so any well-formed bytes decode to sorted, disjoint runs.
const varintBytes = (v) => { let n = 1; while (v >= 128) { v = Math.floor(v / 128); n++; } return n; };
function runsBytes(runs) {
    let size = 0;
    for (let i = 0; i < runs.length; i++) size += varintBytes(runs[i][0] - (i ? runs[i - 1][1] + 2 : 1)) + varintBytes(runs[i][1] - runs[i][0]);
    return size;
}
function packRuns(runs) {
    const out = [];
    const put = (v) => { while (v >= 128) { out.push((v % 128) | 128); v = Math.floor(v / 128); } out.push(v); };
    for (let i = 0; i < runs.length; i++) { put(runs[i][0] - (i ? runs[i - 1][1] + 2 : 1)); put(runs[i][1] - runs[i][0]); }
    return Buffer.from(out).toString('base64url');
}
function unpackRuns(text) {
    if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) return null;
    const bytes = Buffer.from(text, 'base64url');
    if (bytes.toString('base64url') !== text || bytes.length > STREAM_RESUME_BYTES) return null;
    const runs = [];
    let i = 0;
    const take = () => {
        let v = 0, scale = 1;
        for (let k = 0; k < 8; k++) {
            if (i >= bytes.length) return null;
            const b = bytes[i++];
            v += (b & 127) * scale;
            if (!(b & 128)) return Number.isSafeInteger(v) ? v : null;
            scale *= 128;
        }
        return null;
    };
    while (i < bytes.length) {
        const gap = take(), len = take();
        if (gap === null || len === null) return null;
        const lo = (runs.length ? runs[runs.length - 1][1] + 2 : 1) + gap, hi = lo + len;
        if (!Number.isSafeInteger(hi)) return null;
        runs.push([lo, hi]);
    }
    return runs;
}
const SEARCH_FIELDS = [...LIST_FIELDS, 'q'];
// Public API list/search/person pages hold at most 100 rows (plan-relay-log piece 4). The v1
// request contracts accept limit 1-200 and say the server clamps, so over-size pages are trimmed
// here rather than refused: a valid contract request keeps its 200 and gets the first 100 rows.
const ARCHIVE_PAGE_LIMIT = 100;

function queryError(query, accepted) {
    if (Object.keys(query).some(key => !accepted.includes(key))) return 'Unsupported archive query parameter';
    if (Object.values(query).some(value => typeof value !== 'string')) return 'Archive query parameters must have one value';
    return null;
}

function pageOpts({ order, limit, platform, cursor }) {
    if (order !== undefined && !['asc', 'desc'].includes(order)) return { error: 'order must be asc or desc' };
    const count = limit === undefined ? undefined : Number(limit);
    if (count !== undefined && (!Number.isInteger(count) || count < 1)) return { error: 'limit must be a positive integer' };
    const capped = count === undefined ? undefined : Math.min(ARCHIVE_PAGE_LIMIT, count);
    return { opts: { order, limit: capped, platform: platform || undefined, cursor: cursor || undefined } };
}

function createArchiveApi({ relayClaims = null, config = null } = {}) {
    // A taken-out notice is public only when the logs page already makes it public.
    const originOpen = !!(config && config.logsOrigin && config.logsOrigin.open && config.archivePages && config.archivePages.enabled && !config.archivePages.staffOnly);
    const archive = createChatArchive(require('../db/database'));
    const router = express.Router();

    // Express 4 does not forward rejected promises from async handlers (same guard as the
    // /logs pages): without this a failed archive read hangs the request.
    const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

    // Anonymous tier: per address, lower than the pages' limit. Identified, eligible
    // callers skip this and count against their per-person read budget at the mount.
    router.use(rateLimit({
        windowMs: 60 * 1000, max: ANON_PER_ADDRESS_MINUTE, standardHeaders: true, legacyHeaders: false,
        skip: (req) => !!req.ovActorUser,
        message: { ok: false, error: 'Too many archive requests from this address, slow down partner' },
    }));

    const bad = (res, error) => { res.status(400).json({ ok: false, error }); };
    // Check the same archive rows as /logs, before the v1 projection. A failed check must
    // not suppress the public lines or let them be used for training.
    const send = async (res, body, lines) => {
        if (lines && lines.length && !await aiTraining.pageTrains(lines).catch(() => false)) noTraining(res);
        res.json(body);
    };

    function listOpts(query, accepted) {
        const error = queryError(query, accepted);
        if (error) return { error };
        const { scope, roomSlug, serverSlug, channelSlug, channel, relayChannel, person, after, before } = query;
        const hasRoomFilter = [roomSlug, serverSlug, channelSlug].some(value => value !== undefined);
        if (scope !== undefined && !['global', 'room', 'channel', 'relay'].includes(scope)) return { error: 'scope must be global, room, channel or relay' };
        if (scope === 'channel') {
            if (hasRoomFilter || relayChannel !== undefined) return { error: 'Live channel scope cannot be combined with room or relay filters' };
            const handle = channel === undefined ? '' : channel.trim();
            if (!handle || handle.length > 120 || /[\u0000-\u001f\u007f]/.test(handle)) return { error: 'scope=channel needs a Live channel username (1 to 120 characters)' };
            const page = pageOpts(query);
            if (page.error) return page;
            if (timeBound(after, 'after') === undefined || timeBound(before, 'before') === undefined) return { error: BOUND_ERROR };
            return { opts: { ...page.opts, scope, channel: handle, after, before, person, includeRelay: false } };
        }
        if (channel !== undefined) return { error: 'channel is a Live username and requires scope=channel' };
        if (scope === 'relay' && hasRoomFilter) return { error: 'Relay scope cannot be combined with room filters' };
        if (relayChannel !== undefined && (scope !== 'relay' || !query.platform?.trim() || !relayChannel.trim() || relayChannel.length > 200)) {
            // A room as the log keeps it (database.js logRelayMessage): up to 200, a Nostr stream's naddr.
            return { error: 'relayChannel needs scope=relay, a platform and a channel of 1 to 200 characters' };
        }
        const page = pageOpts(query);
        if (page.error) return page;
        if (timeBound(after, 'after') === undefined || timeBound(before, 'before') === undefined) {
            return { error: BOUND_ERROR };
        }
        if (scope === 'global' && hasRoomFilter) return { error: 'room filters need scope=room or no scope, not scope=global' };
        if (roomSlug && serverSlug) return { error: 'roomSlug names a standalone room; pair serverSlug with channelSlug instead' };
        if (channelSlug && !serverSlug) return { error: 'channelSlug needs serverSlug' };
        // Until the SDK release carrying #369 can open relay (l...) refs, these
        // two collection endpoints opt in to the external log. Keep the shared
        // archive defaults for person pages, direct refs, and all /logs HTML.
        return { opts: { ...page.opts, scope, roomSlug, serverSlug, channelSlug, relayChannel, person, after, before, includeRelay: scope === 'relay' } };
    }

    router.get('/messages', wrap(async (req, res) => {
        const { opts, error } = listOpts(req.query, LIST_FIELDS);
        if (error) return bad(res, error);
        const page = await archive.messages(opts);
        return send(res, { ok: true, messages: page.messages.map(messageV1), nextCursor: page.nextCursor }, page.messages);
    }));

    router.get('/search', wrap(async (req, res) => {
        const { opts, error } = listOpts(req.query, SEARCH_FIELDS);
        if (error) return bad(res, error);
        const q = (req.query.q || '').trim();
        if (!q) return bad(res, 'q is required');
        const page = await archive.search({ ...opts, q });
        return send(res, { ok: true, messages: page.messages.map(messageV1), nextCursor: page.nextCursor }, page.messages);
    }));

    // SSE tail of the listing (piece 3): same filters, same archive layer. Delivery is
    // resumable and lossless within its bounds. A connection seeds from the newest page, then
    // follows the keyset cursor in ascending pages, catching up across as many pages as a burst
    // needs (bounded per tick and by backpressure, with a gap frame when more is pending) — so
    // a burst, a slow read or a paused drain cannot skip rows the way re-reading a newest-50
    // window did, and a shrinking window can never replay rows already delivered. Frames carry
    // a wrapped cursor (archive cursor + this connection's floor, walk position and per-source
    // delivered-id runs); reconnect with ?cursor= from any frame to resume without losing late
    // arrivals that landed while away or were still to be walked, and without replay (past
    // STREAM_RESUME_BYTES of runs, the lowest may come again as late; refs dedupe). A failed read cuts the connection instead of ending it. Rows archived late,
    // behind the cursor but at/after the seed floor, are reconciled by walking that range
    // (bounded per tick; dedupe memory is capped, and past the eviction watermark a very late
    // row is the documented loss — refetch via /messages) and marked late:true. Removals and opt-outs apply on every poll, so a
    // line deleted after it streamed simply never appears again; frames already sent cannot
    // unsend.
    let streamConnections = 0;
    // ov_ts(...) in JS: the exact instant the SQL keyset orders by, across the stored formats
    // (SQLite text, ISO Z, ISO offsets), in integer microseconds like PostgreSQL's timestamp.
    // Raw text order disagrees (space < 'T', offsets shift the hour), and millisecond
    // truncation would tie .000900 with .000100 and let the id break the tie the other way
    // round from SQL, skipping late rows. Fractions round to the microsecond half-to-even the
    // way PostgreSQL does (rint of the parsed double). A date ov_ts reads as NULL (February 30,
    // year 0, 24:00:01, :61, an offset past +-15:59) is null here too. No-offset values are UTC,
    // as stored (ov_now); null sorts last, as ov_ts NULLs do in SQL ASC.
    const strictTsUs = (t) => {
        const m = TS_RE.exec(String(t ?? ''));
        if (!m) return null;
        const y = +m[1], mo = +m[2], d = +m[3], hh = +(m[4] || 0), mi = +(m[5] || 0), ss = +(m[6] || 0);
        const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
        if (y < 1 || mo < 1 || mo > 12 || d < 1 || d > (mo === 2 && leap ? 29 : MONTH_DAYS[mo - 1])) return null;
        let us = 0;
        if (m[7]) {
            const x = Number(`0.${m[7]}`) * 1e6;
            us = Math.round(x);
            if (us - x === 0.5 && us % 2) us -= 1;
        }
        if (hh > 24 || mi > 59 || ss > 60 || (hh === 24 && (mi || ss || us))) return null;
        let offset = 0;
        const zone = m[8];
        if (zone && zone !== 'Z' && zone !== 'z') {
            const digits = zone.slice(1).replace(':', '');
            const oh = +digits.slice(0, 2), om = +(digits.slice(2, 4) || 0);
            if (oh > 15 || om > 59) return null;
            offset = (zone[0] === '-' ? -1 : 1) * (oh * 3600 + om * 60);
        }
        return BigInt(civilDays(y, mo, d) * 86400 + hh * 3600 + mi * 60 + ss - offset) * 1000000n + BigInt(us);
    };
    const tsUs = (t) => {
        const strict = strictTsUs(t);
        if (strict !== null) return strict;
        const p = Date.parse(String(t || ''));
        return Number.isFinite(p) ? BigInt(p) * 1000n : null;
    };
    const parseCursorJson = (s) => { try { return JSON.parse(Buffer.from(String(s || ''), 'base64url').toString('utf8')); } catch { return null; } };
    // A complete archive cursor: every field the archive layer's decodeCursor requires,
    // consistent (ref number = n, known source, parseable timestamp). Anything less is refused
    // on GET and HEAD alike, before headers — an incomplete cursor would otherwise be silently
    // ignored by the archive layer and restart the stream from the beginning (a replay).
    const completeArchiveCursor = (s) => {
        const o = parseCursorJson(s);
        if (!o || typeof o.t !== 'string' || strictTsUs(o.t) === null || typeof o.r !== 'string'
            || !/^([crl])(\d+)$/.test(o.r) || !Number.isSafeInteger(o.n) || o.n < 1
            || Number(o.r.slice(1)) !== o.n || !['chat', 'room', 'log'].includes(o.s)) return null;
        return o;
    };
    // The stream's emitted cursor wraps the archive cursor with this connection's floor, walk
    // position and, per source, the runs d of ids delivered in this frame or an earlier one, so
    // a reconnect resumes the late walk instead of losing it (or replaying the seed). d names
    // only what was actually sent: no id or key mark can stand for "everything below was
    // sent", because ids are handed out before commit and a lower id can commit after a walk
    // passed a higher one (c102 walked, c101 commits later behind the cursor). d is
    // varint-packed (packRuns) and bounded by STREAM_RESUME_BYTES; past that the lowest runs
    // go, and a resume may send those rows again as late (a replay, never a loss). A bare
    // archive cursor (older frames) still decodes: floor/walk start at it, nothing carried.
    const SOURCES = ['chat', 'room', 'log'];
    const decodeStreamCursor = (raw) => {
        const o = parseCursorJson(raw);
        if (!o || typeof o !== 'object') return null;
        if (o.c === undefined) {
            return completeArchiveCursor(raw) ? { c: raw, f: raw, w: raw, d: {} } : null;
        }
        if (!completeArchiveCursor(o.c)) return null;
        if (o.f !== undefined && !completeArchiveCursor(o.f)) return null;
        if (o.w !== undefined && !completeArchiveCursor(o.w)) return null;
        const d = {};
        if (o.d !== undefined) {
            if (typeof o.d !== 'object' || o.d === null || Array.isArray(o.d)) return null;
            let bytes = 0;
            for (const [k, v] of Object.entries(o.d)) {
                const runs = SOURCES.includes(k) ? unpackRuns(v) : null;
                if (!runs) return null;
                bytes += runsBytes(runs);
                d[k] = runs;
            }
            if (bytes > STREAM_RESUME_BYTES) return null;
        }
        return { c: o.c, f: o.f || o.c, w: o.w || o.f || o.c, d };
    };
    const keyOf = (m) => {
        const match = /^([crl])(\d+)$/.exec(String(m.ref || ''));
        return match && m.timestamp && m.source ? { t: m.timestamp, n: Number(match[2]), s: m.source } : null;
    };
    const keyCmp = (a, b) => {
        const ta = tsUs(a.t), tb = tsUs(b.t);
        const taOk = ta !== null, tbOk = tb !== null;
        if (taOk !== tbOk) return taOk ? -1 : 1;
        if (taOk && ta !== tb) return ta < tb ? -1 : 1;
        return (a.n - b.n) || (a.s < b.s ? -1 : a.s > b.s ? 1 : 0);
    };
    const decodeKey = (archiveCursor) => { const o = completeArchiveCursor(archiveCursor); return o ? { t: o.t, n: o.n, s: o.s } : null; };
    router.get('/messages/stream', wrap(async (req, res) => {
        const { opts, error } = listOpts(req.query, STREAM_FIELDS);
        if (error) return bad(res, error);
        const resumed = opts.cursor ? decodeStreamCursor(opts.cursor) : null;
        if (opts.cursor && !resumed) return bad(res, 'cursor is invalid');
        // Future authors are unknown when SSE flushes its headers. Protect the whole stream.
        if (req.method === 'HEAD') {
            noTraining(res);
            return res.type('text/event-stream').end();
        }
        if (streamConnections >= STREAM_MAX_CONNECTIONS) return res.set('Retry-After', '15').status(503).json({ ok: false, error: 'Archive stream is full right now' });
        streamConnections++;
        let stopped = false;
        let busy = false;
        let waitingForDrain = false;
        let released = false;
        let timer = null;
        let expiry = null;
        let cursor = resumed?.c || undefined;
        let seeded = !!cursor;
        let floorCursor = resumed?.f || null;
        let walkCursor = resumed?.w || floorCursor;
        let floor = floorCursor ? decodeKey(floorCursor) : null;
        // Per source: the late walk skips the runs the resume cursor names as already sent
        // (carried); sentRuns is what this connection's own frames carry forward (carried plus
        // everything delivered here, see decodeStreamCursor).
        const carried = {};
        const sentRuns = {};
        for (const s of SOURCES) {
            carried[s] = (resumed?.d?.[s] || []).map((r) => [r[0], r[1]]);
            sentRuns[s] = carried[s].map((r) => [r[0], r[1]]);
        }
        const seen = new Map(); // ref -> key, for the eviction watermark below
        let evictedFloor = null;
        const pending = [];
        let pendingBytes = 0;
        // The connection slot is released only once no poll read is in flight: freeing it at
        // disconnect while its DB read is still pending would let the cap over-admit work.
        const release = () => { if (!released) { released = true; streamConnections--; } };
        const markSeen = (m) => {
            if (seen.has(m.ref)) return false;
            const k = keyOf(m);
            seen.set(m.ref, k);
            if (k && k.n >= 1 && sentRuns[k.s]) runsAdd(sentRuns[k.s], k.n);
            if (seen.size > STREAM_SEEN_MAX) {
                // Eviction must not resurrect delivered rows on the next walk cycle and must keep the
                // newest bounded late window. Choose by key order, never Map insertion order (the seed
                // arrives newest-first): drop the lowest keys, then advance the watermark to the highest
                // removed key. A row archived late below the watermark is the documented loss.
                const drop = seen.size - STREAM_SEEN_KEEP;
                const ordered = [...seen.entries()].sort((a, b) => {
                    if (!a[1] && !b[1]) return 0;
                    if (!a[1]) return -1;
                    if (!b[1]) return 1;
                    return keyCmp(a[1], b[1]);
                });
                for (let i = 0; i < drop; i++) {
                    const [oldRef, oldKey] = ordered[i];
                    seen.delete(oldRef);
                    if (oldKey && (!evictedFloor || keyCmp(oldKey, evictedFloor) > 0)) evictedFloor = oldKey;
                }
            }
            return true;
        };
        function pump() {
            if (stopped || waitingForDrain) return;
            while (pending.length) {
                const chunk = pending.shift();
                pendingBytes -= chunk.length;
                if (!res.write(chunk)) {
                    // write() accepted the chunk into the buffer; false only means pause.
                    // Shifting it out BEFORE the check is what stops the drain handler from
                    // sending the same frame a second time.
                    waitingForDrain = true;
                    res.once('drain', () => { waitingForDrain = false; pump(); });
                    break;
                }
            }
        }
        const enqueue = (chunk) => { pending.push(chunk); pendingBytes += chunk.length; pump(); };
        const emitCursor = () => {
            if (!cursor) return cursor;
            const o = { c: cursor };
            if (floorCursor) o.f = floorCursor;
            if (walkCursor) o.w = walkCursor;
            // Past the byte budget the lowest runs of the largest source go: a resume from a
            // later frame may then send those rows again as late (a replay, never a loss).
            const sizes = {};
            let total = 0;
            for (const s of SOURCES) { sizes[s] = runsBytes(sentRuns[s]); total += sizes[s]; }
            while (total > STREAM_RESUME_BYTES) {
                const s = SOURCES.reduce((a, b) => (sizes[b] > sizes[a] ? b : a));
                sentRuns[s].shift();
                total -= sizes[s];
                sizes[s] = runsBytes(sentRuns[s]);
                total += sizes[s];
            }
            const d = {};
            for (const s of SOURCES) if (sentRuns[s].length) d[s] = packRuns(sentRuns[s]);
            if (Object.keys(d).length) o.d = d;
            return Buffer.from(JSON.stringify(o), 'utf8').toString('base64url');
        };
        const frame = (messages, late = false) =>
            `event: messages\ndata: ${JSON.stringify({ ok: true, ...(late ? { late: true } : {}), messages: messages.map(messageV1), cursor: emitCursor() })}\n\n`;
        function stop() {
            if (stopped) return;
            stopped = true;
            if (timer) clearInterval(timer);
            if (expiry) clearTimeout(expiry);
            if (!busy) release();
        }
        function end() {
            stop();
            if (res.writableEnded || res.destroyed) return;
            if (waitingForDrain || pending.length) res.destroy();
            else res.end();
        }
        res.once('close', stop);
        res.once('finish', stop);
        res.set({
            'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store',
            'X-Accel-Buffering': 'no',
        });
        noTraining(res);
        res.flushHeaders();
        async function tick() {
            if (busy || waitingForDrain || stopped || pendingBytes > STREAM_MAX_PENDING_BYTES) return;
            busy = true;
            try {
                let generated = false;
                if (!seeded) {
                    seeded = true;
                    const page = await archive.messages({ ...opts, order: 'desc', limit: STREAM_PAGE, cursor: undefined });
                    if (stopped) return;
                    const fresh = page.messages.filter((m) => markSeen(m)).reverse();
                    if (page.messages.length) {
                        cursor = archive.keysetCursor(page.messages[0]) || cursor;
                        floorCursor = floorCursor || archive.keysetCursor(page.messages[page.messages.length - 1]);
                        floor = floor || decodeKey(floorCursor);
                        walkCursor = walkCursor || floorCursor;
                    }
                    if (fresh.length) { enqueue(frame(fresh)); generated = true; }
                }
                let reachedTail = false;
                for (let p = 0; p < STREAM_MAX_PAGES_PER_TICK && !stopped && !waitingForDrain && pendingBytes <= STREAM_MAX_PENDING_BYTES; p++) {
                    const page = await archive.messages({ ...opts, order: 'asc', limit: STREAM_PAGE, cursor });
                    if (stopped) return;
                    const fresh = page.messages.filter((m) => markSeen(m));
                    if (!floor && page.messages.length) {
                        // Empty seed (or a bare-cursor resume with no floor): the first row this
                        // connection delivers becomes its floor, so late rows behind the advancing
                        // cursor still reconcile instead of being lost with a null floor.
                        floorCursor = archive.keysetCursor(page.messages[0]) || floorCursor;
                        floor = decodeKey(floorCursor) || keyOf(page.messages[0]);
                        if (!walkCursor) walkCursor = floorCursor;
                    }
                    if (page.messages.length) cursor = page.nextCursor || archive.keysetCursor(page.messages[page.messages.length - 1]) || cursor;
                    reachedTail = !page.nextCursor;
                    if (fresh.length) { enqueue(frame(fresh)); generated = true; }
                    if (!page.nextCursor) break;
                }
                const gapFrame = 'event: gap\ndata: {"ok":true,"gap":true,"detail":"More archived messages are pending; they follow on this stream, or refetch /messages"}\n\n';
                if (!reachedTail && !stopped) { enqueue(gapFrame); generated = true; }
                // Late arrivals: walk [floor, cursor] delivering rows archived behind the cursor
                // during this connection. The walk persists walkCursor across ticks and cycles
                // back to the seed floor on completion, so a row archived late at any point in
                // the connection is found within one cycle; rows behind the seed floor itself
                // are the documented limit (refetch via /messages).
                if (reachedTail && !stopped && !waitingForDrain && pendingBytes <= STREAM_MAX_PENDING_BYTES && floor) {
                    const cursorKey = decodeKey(cursor);
                    let walkedPast = false;
                    for (let p = 0; p < STREAM_MAX_PAGES_PER_TICK && !stopped && !waitingForDrain && pendingBytes <= STREAM_MAX_PENDING_BYTES; p++) {
                        const page = await archive.messages({ ...opts, order: 'asc', limit: STREAM_PAGE, cursor: walkCursor });
                        if (stopped) return;
                        // Late = in [floor, cursor] under the SQL keyset ordering (normalized
                        // instants), outside the runs the resume cursor names as sent, and not
                        // already delivered (seen set, or below the eviction watermark).
                        const inRange = page.messages.filter((m) => {
                            const k = keyOf(m);
                            return k && (!cursorKey || keyCmp(k, cursorKey) <= 0)
                                && !runsHas(carried[k.s] || [], k.n)
                                && (!evictedFloor || keyCmp(k, evictedFloor) > 0);
                        });
                        const late = inRange.filter((m) => markSeen(m));
                        if (late.length) { enqueue(frame(late, true)); generated = true; }
                        const lastKey = page.messages.length ? keyOf(page.messages[page.messages.length - 1]) : null;
                        if (page.messages.length) walkCursor = page.nextCursor || archive.keysetCursor(page.messages[page.messages.length - 1]) || walkCursor;
                        if (!page.nextCursor || !lastKey || (cursorKey && keyCmp(lastKey, cursorKey) > 0)) { walkedPast = true; break; }
                    }
                    if (!walkedPast && !stopped) { enqueue(gapFrame); generated = true; }
                    else if (cursorKey) walkCursor = floorCursor;
                }
                if (!generated && !pending.length) enqueue(': keep-alive\n\n');
            } catch {
                // A failed read is not the end of the stream: cut the connection, so no client
                // (and no crawl) takes the 200 already flushed as a complete, empty answer.
                stop();
                if (!res.destroyed) res.destroy();
            }
            finally { busy = false; if (stopped) release(); }
        }
        timer = setInterval(tick, STREAM_POLL_MS);
        timer.unref();
        expiry = setTimeout(end, STREAM_LIFETIME_MS);
        expiry.unref();
        void tick();
    }));

    // GET /status: the public range this archive spans — oldest and newest
    // visible timestamps under the default listing rules (the scope a bare
    // GET /messages answers: relay rows only on explicit scope=relay).
    // One snapshot read (archive.range), so the pair can never straddle a
    // concurrent insert, removal or opt-out. Counts stay out on purpose: a
    // status surface that ranks volumes invites the spam the archive's
    // exclusions exist to block, and pages can derive what they show.
    router.get('/status', wrap(async (req, res) => {
        const error = queryError(req.query, []);
        if (error) return bad(res, error);
        const range = await archive.range();
        return send(res, {
            ok: true,
            enabled: true,
            oldest_at: range.oldest_at,
            newest_at: range.newest_at,
        });
    }));

    router.get('/messages/:id', wrap(async (req, res) => {
        const error = queryError(req.query, ['context']);
        if (error) return bad(res, error);
        let context;
        if (req.query.context != null) {
            context = Number(req.query.context);
            if (!Number.isInteger(context) || context < 0) return bad(res, 'context must be a non-negative integer');
        }
        const found = await archive.message(String(req.params.id || ''), { context: context == null ? 10 : context });
        if (!found) {
            if (originOpen && await archive.removed(String(req.params.id || '')).catch(() => false)) {
                return res.status(404).json({ ok: false, error: 'This line was taken out of the log', removed: true });
            }
            return res.status(404).json({ ok: false, error: 'Message not found in the public archive' });
        }
        return send(res, { ok: true, message: messageV1(found.message), before: found.before.map(messageV1), after: found.after.map(messageV1) }, [found.message, ...found.before, ...found.after]);
    }));

    router.get('/people/:name', wrap(async (req, res) => {
        const name = String(req.params.name || '');
        if (!name) return bad(res, 'name is required');
        const queryProblem = queryError(req.query, PAGE_FIELDS);
        if (queryProblem) return bad(res, queryProblem);
        const { opts, error } = pageOpts(req.query);
        if (error) return bad(res, error);
        const { person, messages, nextCursor } = await archive.personPage(name, opts);
        return send(res, { ok: true, person: personV1(person), messages: messages.map(messageV1), nextCursor }, messages);
    }));

    mountRelayClaimRoutes(router, relayClaims || undefined);

    // Read failures answer the contracts envelope too (never internals).
    router.use((err, req, res, next) => {
        console.warn('[ArchiveApi] read failed:', err && err.message);
        if (res.headersSent) return next(err);
        return res.status(500).json({ ok: false, error: 'Archive unavailable' });
    });

    return router;
}

module.exports = { streamCap, createArchiveApi, noStore, tierEligible, envelope429, envelopeRefusals, ANON_PER_ADDRESS_MINUTE };
