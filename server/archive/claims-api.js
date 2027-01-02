'use strict';

/**
 * Relay claim HTTP boundary only. The actual archive mount does not supply a
 * service yet: #945 must first make issue/proof atomic, bind provider identity,
 * and finish export/erasure. No route or feature flag in this change enables
 * claims on the old service. The explicit port permits isolated API tests.
 */
const { ids } = require('openvibe-contracts');
const { requestUser } = require('../auth/auth');
const { limits } = require('../net/actor-limits');
const { platformOf, nameKeyOf } = require('./claims');

// A name can be claimed where a code proves it, or where a person reads the request instead (server/chat/platforms.js).
const PLATFORM = { has: (id) => require('../chat/platforms').LIST.some((p) => p.id === id && (p.code.name || p.ask)) };
const MAX_NAME_LENGTH = 80;
const MAX_REQUESTS = 20;
const WINDOW_MS = 60 * 60 * 1000;

// A single decision and counter per person across workers. Preserve the old
// first-request hour, without an in-process fallback or standing multiplier.
const CLAIM_LIMIT = `
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
if count < tonumber(ARGV[1]) then
    if redis.call('INCR', KEYS[1]) == 1 then
        redis.call('PEXPIRE', KEYS[1], ARGV[2])
    end
    return {1, redis.call('PTTL', KEYS[1])}
end
return {0, redis.call('PTTL', KEYS[1])}`;

const error = (res, status, message) => res.status(status).json({ ok: false, error: message });
const unavailable = (res) => error(res, 503, 'Claims are temporarily unavailable');

function claimBody(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 422 };
    if (Object.keys(body).some(k => k !== 'platform' && k !== 'name')) return { status: 400 };
    if (typeof body.platform !== 'string' || body.platform.length > 32 || typeof body.name !== 'string'
        || body.name.length > MAX_NAME_LENGTH * 2 || [...body.name].length > MAX_NAME_LENGTH || /[\x00-\x1f\x7f]/.test(body.name)) return { status: 422 };
    const platform = platformOf(body.platform), name = nameKeyOf(body.name);
    if (!PLATFORM.has(platform) || !name || [...name].length > MAX_NAME_LENGTH) return { status: 422 };
    return { platform, name };
}

function mountRelayClaimRoutes(router, { service, getValkey = () => limits.valkey() } = {}) {
    if (service) {
        const person = async (req, res, next) => {
            // Resolve the verified session independently of the public archive read tier, which is
            // also available to API tokens. A Dock reader or public grant is never a private person.
            let user;
            try { user = await requestUser(req); } catch { user = null; }
            if (!user) return error(res, 401, 'Sign in to use relay name claims');
            if (user.is_banned || user.auth_source !== 'network' || !ids.isSubjectId('user', user.subject_id)) {
                return error(res, 403, 'An eligible person session is required for relay name claims');
            }
            req.claimSubject = user.subject_id;
            return next();
        };

        router.post('/claims', person, async (req, res) => {
            const input = claimBody(req.body);
            if (input.status === 400) return error(res, 400, 'Claims take platform and name only');
            if (input.status) return error(res, 422, 'Choose a supported platform and enter a name of 1–80 characters');

            // A missing, failed or malformed shared decision must not send work to the claim
            // service. An outage must not turn 20/hour into 20/hour per worker.
            try {
                const valkey = getValkey();
                if (!valkey) return unavailable(res);
                const result = await valkey.client.eval(CLAIM_LIMIT, 1,
                    valkey.key('lim', 'chat.archive.claim.issue', 'user', req.claimSubject), MAX_REQUESTS, WINDOW_MS);
                if (!Array.isArray(result) || result.length !== 2 || ![0, 1].includes(result[0])
                    || !Number.isInteger(result[1]) || result[1] < 0) return unavailable(res);
                if (result[0] === 0) {
                    res.set('Retry-After', String(Math.max(1, Math.ceil(result[1] / 1000))));
                    return error(res, 429, 'Too many claim codes requested, try again later');
                }
            } catch { return unavailable(res); }

            try {
                const out = await service.issue({ subjectId: req.claimSubject, platform: input.platform, name: input.name });
                if (out.alreadyVerified) return res.json({ ok: true, alreadyVerified: true, platform: out.platform, name: out.name });
                return res.status(201).json({ ok: true, code: out.code, expiresAt: out.expiresAt, platform: out.platform, name: out.name });
            } catch (err) {
                if (err && [400, 409, 422].includes(err.status)) return error(res, err.status, err.message);
                return unavailable(res);
            }
        });
        router.get('/claims', person, async (req, res) => {
            try {
                const rows = await service.listForSubject(req.claimSubject);
                const claims = rows.map(({ platform, name, verified, created_at, expires_at }) =>
                    ({ platform, name, verified, created_at, expires_at }));
                return res.json({ ok: true, claims });
            } catch { return unavailable(res); }
        });
    }
    // The default real app (including when public archive pages are on) stays closed.
    router.all('/claims', (_req, res) => error(res, 404, 'Relay name claims are not available'));
}

module.exports = { mountRelayClaimRoutes };
