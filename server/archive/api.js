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
 *   POST /api/v1/archive/claims            start a relayed-name claim (signed in; {platform, name})
 *   GET /api/v1/archive/claims             the caller's own claims
 *
 * Mounted in app.js with the shared API middleware (CORS, the per-address /api limiter,
 * ban checks, then limits.identify + limits.reads('chat.archive.read')): anonymous reads
 * keep the lower per-address limit below. A signed-in Network user gets the per-person
 * tier; ordinary Live bot tokens do not. Every answer — refusals included — is no-store
 * (removal and opt-out must leave at once) in the contracts envelope { ok, ... } /
 * { ok: false, error }.
 *
 * Mounted behind the same archive gate as the /logs pages (config.archivePages): the
 * public archive stays off until the settings opt-out write path exists.
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const { createChatArchive } = require('./archive');
const { createRelayClaims } = require('./claims');

const ANON_PER_ADDRESS_MINUTE = 60;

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

function queryError(query, accepted) {
    if (Object.keys(query).some(key => !accepted.includes(key))) return 'Unsupported archive query parameter';
    if (Object.values(query).some(value => typeof value !== 'string')) return 'Archive query parameters must have one value';
    return null;
}

function pageOpts({ order, limit, platform, cursor }) {
    if (order !== undefined && !['asc', 'desc'].includes(order)) return { error: 'order must be asc or desc' };
    const count = limit === undefined ? undefined : Number(limit);
    if (count !== undefined && (!Number.isInteger(count) || count < 1)) return { error: 'limit must be a positive integer' };
    return { opts: { order, limit: count, platform: platform || undefined, cursor: cursor || undefined } };
}

function createArchiveApi() {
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
            return { error: 'Live channel archives are not available yet' };
        }
        if (channel !== undefined) return { error: 'channel is a Live username and requires scope=channel' };
        if (scope === 'relay' && hasRoomFilter) return { error: 'Relay scope cannot be combined with room filters' };
        if (relayChannel !== undefined && (scope !== 'relay' || !query.platform?.trim() || !relayChannel.trim() || relayChannel.length > 120)) {
            return { error: 'relayChannel needs scope=relay, a platform and a channel of 1 to 120 characters' };
        }
        const page = pageOpts(query);
        if (page.error) return page;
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

    // Relay name claims (plan-public-chat piece 6 step 1, HTTP): a signed-in person starts a claim
    // for a relayed name and receives the one-time code exactly once; the proof itself travels in
    // their platform chat and is matched by relay ingest, never through this API (so codes cannot be
    // guessed or burned here). Issuance is throttled per person (20 codes an hour) on top of the
    // mount's per-address limiter.
    const relayClaims = createRelayClaims(require('../db/database'));
    const claimSubject = (req, res, next) => {
        const subject = req.ovActorUser && req.ovActorUser.subject_id;
        if (!subject) return res.status(401).json({ ok: false, error: 'Sign in to claim a relayed name' });
        req.claimSubject = subject;
        return next();
    };
    const claimIssueLimit = rateLimit({
        windowMs: 60 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false,
        keyGenerator: (req) => req.claimSubject || req.ip,
        message: { ok: false, error: 'Too many claim codes requested, slow down partner' },
    });
    router.post('/claims', claimSubject, claimIssueLimit, wrap(async (req, res) => {
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
        if (Object.keys(body).some((k) => k !== 'platform' && k !== 'name')) return bad(res, 'Claims take platform and name only');
        try {
            const out = await relayClaims.issue({ subjectId: req.claimSubject, platform: body.platform, name: body.name });
            if (out.alreadyVerified) return send(res, { ok: true, alreadyVerified: true, platform: out.platform, name: out.name });
            return res.status(201).json({ ok: true, code: out.code, expiresAt: out.expiresAt, platform: out.platform, name: out.name });
        } catch (err) {
            const status = err && (err.status === 409 || err.status === 400 || err.status === 422) ? err.status : 500;
            if (status === 500) return res.status(500).json({ ok: false, error: 'Archive unavailable' });
            return res.status(status).json({ ok: false, error: err.message });
        }
    }));

    router.get('/claims', claimSubject, wrap(async (req, res) => {
        return send(res, { ok: true, claims: await relayClaims.listForSubject(req.claimSubject) });
    }));

    // Read failures answer the contracts envelope too (never internals).
    router.use((err, req, res, next) => {
        console.warn('[ArchiveApi] read failed:', err && err.message);
        if (res.headersSent) return next(err);
        return res.status(500).json({ ok: false, error: 'Archive unavailable' });
    });

    return router;
}

module.exports = { createArchiveApi, noStore, tierEligible, envelope429, envelopeRefusals, ANON_PER_ADDRESS_MINUTE };
