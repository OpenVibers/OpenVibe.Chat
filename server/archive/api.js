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
 *
 * Mounted in app.js with the shared API middleware (CORS, the per-address /api limiter,
 * ban checks, then limits.identify + limits.reads('chat.archive.read')): anonymous reads
 * keep the lower per-address limit below, an eligible caller token counts against the
 * person with the higher per-actor tier. Every answer — refusals included — is no-store
 * (removal and opt-out must leave at once) in the contracts envelope { ok, ... } /
 * { ok: false, error }.
 *
 * Mounted behind the same archive gate as the /logs pages (config.archivePages): the
 * public archive stays off until the settings opt-out write path exists.
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const { createChatArchive } = require('./archive');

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
 *  read-scoped bot). Anyone else counts by address like an anonymous read. */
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

    function listOpts(req) {
        const q = req.query;
        const scope = q.scope == null ? undefined : String(q.scope);
        if (scope !== undefined && !['global', 'room', 'channel'].includes(scope)) return { error: 'scope must be global, room or channel' };
        const order = q.order == null ? undefined : String(q.order);
        if (order !== undefined && !['asc', 'desc'].includes(order)) return { error: 'order must be asc or desc' };
        let limit;
        if (q.limit != null) {
            limit = Number(q.limit);
            if (!Number.isInteger(limit) || limit < 1) return { error: 'limit must be a positive integer' };
        }
        const text = (v) => (v == null || v === '' ? undefined : String(v));
        const opts = {
            scope,
            roomSlug: text(q.roomSlug),
            serverSlug: text(q.serverSlug),
            channelSlug: text(q.channelSlug) || text(q.channel),
            person: text(q.person),
            platform: text(q.platform),
            after: text(q.after),
            before: text(q.before),
            cursor: text(q.cursor),
            order,
            limit,
        };
        // Contradictory namespace combinations refuse rather than silently ignoring
        // half of the question (documented namespaces, chat.archive-request@1).
        if (scope === 'global' && (opts.roomSlug || opts.serverSlug || opts.channelSlug)) {
            return { error: 'room filters need scope=room or no scope, not scope=global' };
        }
        if (opts.roomSlug && opts.serverSlug) {
            return { error: 'roomSlug names a standalone room; pair serverSlug with channelSlug instead' };
        }
        if (opts.channelSlug && !opts.serverSlug) {
            return { error: 'channelSlug needs serverSlug' };
        }
        return { opts };
    }

    router.get('/messages', wrap(async (req, res) => {
        const { opts, error } = listOpts(req);
        if (error) return bad(res, error);
        const page = await archive.messages(opts);
        return send(res, { ok: true, messages: page.messages, nextCursor: page.nextCursor });
    }));

    router.get('/search', wrap(async (req, res) => {
        const q = req.query.q == null ? '' : String(req.query.q).trim();
        if (!q) return bad(res, 'q is required');
        const { opts, error } = listOpts(req);
        if (error) return bad(res, error);
        const page = await archive.search({ ...opts, q });
        return send(res, { ok: true, messages: page.messages, nextCursor: page.nextCursor });
    }));

    router.get('/messages/:id', wrap(async (req, res) => {
        let context;
        if (req.query.context != null) {
            context = Number(req.query.context);
            if (!Number.isInteger(context) || context < 0) return bad(res, 'context must be a non-negative integer');
        }
        const found = await archive.message(String(req.params.id || ''), { context: context == null ? 10 : context });
        if (!found) return res.status(404).json({ ok: false, error: 'Message not found in the public archive' });
        return send(res, { ok: true, message: found.message, before: found.before, after: found.after });
    }));

    router.get('/people/:name', wrap(async (req, res) => {
        const name = String(req.params.name || '');
        if (!name) return bad(res, 'name is required');
        const { opts, error } = listOpts(req);
        if (error) return bad(res, error);
        const { person, messages, nextCursor } = await archive.personPage(name, { platform: opts.platform, order: opts.order, limit: opts.limit, cursor: opts.cursor });
        return send(res, { ok: true, person, messages, nextCursor });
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
