'use strict';
/**
 * The public chat archive API (plan-public-chat-1218 piece 3; capability chat.archive.read,
 * contracts chat.archive-request@1 / chat.archive-search-request@1 and the archive result
 * schemas). Four GETs over the one archive layer every surface shares
 * (server/archive/archive.js) — nothing here re-decides visibility:
 *
 *   GET /api/v1/archive/messages           keyset-paged listings, filters as query params
 *   GET /api/v1/archive/search?q=          whole-word full-text search (q required)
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

function createArchiveApi({ relayClaims = null } = {}) {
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
    const send = (res, body) => { res.json(body); };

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
        if (relayChannel !== undefined && (scope !== 'relay' || !query.platform?.trim() || !relayChannel.trim() || relayChannel.length > 120)) {
            return { error: 'relayChannel needs scope=relay, a platform and a channel of 1 to 120 characters' };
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
        return send(res, { ok: true, messages: page.messages.map(messageV1), nextCursor: page.nextCursor });
    }));

    router.get('/search', wrap(async (req, res) => {
        const { opts, error } = listOpts(req.query, SEARCH_FIELDS);
        if (error) return bad(res, error);
        const q = (req.query.q || '').trim();
        if (!q) return bad(res, 'q is required');
        const page = await archive.search({ ...opts, q });
        return send(res, { ok: true, messages: page.messages.map(messageV1), nextCursor: page.nextCursor });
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
        if (!found) return res.status(404).json({ ok: false, error: 'Message not found in the public archive' });
        return send(res, { ok: true, message: messageV1(found.message), before: found.before.map(messageV1), after: found.after.map(messageV1) });
    }));

    router.get('/people/:name', wrap(async (req, res) => {
        const name = String(req.params.name || '');
        if (!name) return bad(res, 'name is required');
        const queryProblem = queryError(req.query, PAGE_FIELDS);
        if (queryProblem) return bad(res, queryProblem);
        const { opts, error } = pageOpts(req.query);
        if (error) return bad(res, error);
        const { person, messages, nextCursor } = await archive.personPage(name, opts);
        return send(res, { ok: true, person: personV1(person), messages: messages.map(messageV1), nextCursor });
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

module.exports = { createArchiveApi, noStore, tierEligible, envelope429, envelopeRefusals, ANON_PER_ADDRESS_MINUTE };
