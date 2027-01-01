'use strict';
/**
 * The real archive stays closed. A separately mounted, inert claims service
 * exercises the HTTP contract through the real request identity resolver.
 * With OV_TEST_VALKEY_URL, two independent clients test the actual shared
 * limiter; otherwise the same routes exercise an in-process cache fixture.
 * Nothing here exercises the unready #945 service through the private API.
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { ids } = require('openvibe-contracts');
const { boot, b64url } = require('./helpers');

const PREFIX = '/api/v1/archive';
const PATH = PREFIX + '/claims';
const example = { platform: 'twitch', name: 'Fixture Person' };
const at = '2026-12-20T10:00:00.000Z';
const expiry = '2026-12-20T10:30:00.000Z';
const fixtureCode = 'ov-claim-T4ST';

function authJwt(h, user, issuer = h.ISS, fields = {}) {
    const iat = Math.floor(Date.now() / 1000);
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = b64url(JSON.stringify({ iss: issuer, sub: String(user.id), subject_id: user.subject_id,
        username: user.username, iat, exp: iat + 300, ...fields }));
    return head + '.' + payload + '.' + b64url(crypto.sign('RSA-SHA256', Buffer.from(head + '.' + payload), h.keys.privateKey));
}

async function request(base, method, body, headers = {}, pathname = PATH) {
    const res = await fetch(base + pathname, { method, signal: AbortSignal.timeout(10000), headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text();
    return { status: res.status, body: raw ? JSON.parse(raw) : null, headers: res.headers };
}

(async () => {
    const h = await boot({ env: { CHAT_ARCHIVE_PAGES: '1', CHAT_LIMITS_MINUTE: '120', CHAT_LIMITS_HOUR: '3000' } });
    const clients = [], listeners = [], calls = [], seen = new Map(), counts = new Map();
    const testPrefix = 'chat-claims-test:' + crypto.randomUUID() + ':';
    const hasRealValkey = !!process.env.OV_TEST_VALKEY_URL;
    let sharedMode = 'available';
    const poorBackend = {
        key: (...parts) => testPrefix + parts.join(':'),
        client: { async eval() { throw new Error('fixture Valkey unavailable'); } },
    };
    const invalidBackend = {
        key: (...parts) => testPrefix + parts.join(':'),
        client: { async eval() { return [1]; } },
    };
    const service = {
        async issue(input) {
            calls.push(input);
            const { subjectId, platform, name } = input;
            if (name === 'verified-fixture') return { alreadyVerified: true, platform, name, code: fixtureCode };
            if (name === 'conflict-fixture') throw Object.assign(new Error('Name not available'), { status: 409 });
            seen.set(subjectId, { platform, name, verified: false, created_at: at, expires_at: expiry, code_hash: 'fixture-internal-only' });
            return { platform, name, code: fixtureCode, expiresAt: expiry };
        },
        async listForSubject(subjectId) { return seen.has(subjectId) ? [seen.get(subjectId)] : []; },
    };
    try {
        const { createArchiveApi, noStore, tierEligible, envelope429, envelopeRefusals } = require('../server/archive/api');
        const { limits } = require('../server/net/actor-limits');
        const express = require('express'), cookieParser = require('cookie-parser');
        const { createValkey } = require('openvibe-sdk/valkey');
        const makeClient = () => {
            if (hasRealValkey) {
                assert.match(process.env.OV_TEST_VALKEY_URL, /^redis:\/\/(?:[^@/]+@)?(?:127\.0\.0\.1|localhost):\d+/,
                    'the shared quota test must use local Valkey');
                const v = createValkey({ url: process.env.OV_TEST_VALKEY_URL, prefix: testPrefix, log: { warn() {} } });
                clients.push(v); return v;
            }
            return {
                key: (...parts) => testPrefix + parts.join(':'),
                client: { async eval(_lua, keys, key, limit, windowMs) {
                    assert.equal(keys, 1); assert.equal(limit, 20); assert.equal(windowMs, 3600000);
                    const old = counts.get(key) || 0;
                    if (old >= limit) return [0, windowMs - 521];
                    counts.set(key, old + 1);
                    return [1, windowMs - 521];
                } },
            };
        };
        const makeWorker = async () => {
            const valkey = makeClient();
            const app = express();
            app.use(PREFIX, envelopeRefusals, express.json(), cookieParser(), noStore, limits.identify, tierEligible,
                envelope429(limits.reads('chat.archive.read')), createArchiveApi({ relayClaims: {
                    service,
                    getValkey: () => sharedMode === 'available' ? valkey : sharedMode === 'down' ? poorBackend :
                        sharedMode === 'malformed' ? invalidBackend : null,
                } }));
            const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
            listeners.push(server);
            return 'http://127.0.0.1:' + server.address().port;
        };
        const [workerA, workerB] = await Promise.all([makeWorker(), makeWorker()]);
        const createPerson = async (username, extras = {}) => {
            const p = h.addUser(username, { subject: ids.newId('user'), ...extras });
            const row = h.live.users.get(p.id);
            if (extras.banned) row.is_banned = 1;
            await h.ctx.upsertUser(row);
            return p;
        };
        const person = await createPerson('claimant');
        const rival = await createPerson('another-claimant');
        const quota = await createPerson('quota-claimant');
        const banned = await createPerson('banned-claimant', { banned: true });
        const publicApi = await createPerson('archive-reader', { apiScopes: ['chat.archive.read'] });
        const publicToken = 'hbt_archive_test_only';
        h.live.tokens.set(publicToken, h.live.tokens.get(publicApi.token));
        const bearer = token => ({ authorization: 'Bearer ' + token });
        const cookie = token => ({ cookie: 'ov_token=' + token });
        const session = authJwt(h, person), other = authJwt(h, rival), quotaToken = authJwt(h, quota);
        const dock = authJwt(h, person, h.ISS + '/dock', { client_id: 'companion', scope: 'chat.read' });

        // The actual app stays closed even with the public archive enabled and a valid person.
        for (const [method, payload] of [['GET', undefined], ['POST', example]]) {
            const r = await request(h.base, method, payload, bearer(session));
            assert.equal(r.status, 404); assert.equal(r.body.ok, false); assert.equal(r.headers.get('cache-control'), 'no-store');
        }
        const publicArchive = await request(h.base, 'GET', undefined, bearer(publicToken), PREFIX + '/messages');
        assert.equal(publicArchive.status, 200);
        assert.equal((await request(h.base, 'GET', undefined, {}, PREFIX + '/messages')).status, 200);

        for (const [label, hdr, expected] of [['signed-out', {}, 401], ['public API grant', bearer(publicToken), 403],
            ['Dock reader', bearer(dock), 401], ['banned person', bearer(authJwt(h, banned)), 403]]) {
            for (const [method, payload] of [['GET', undefined], ['POST', example]]) {
                const r = await request(workerA, method, payload, hdr);
                assert.equal(r.status, expected, label + ': ' + r.body?.error);
                assert.equal(r.body.ok, false); assert.equal(r.headers.get('cache-control'), 'no-store');
            }
        }

        // Invalid fields never reach either the rate store for claimant or claim storage.
        for (const bad of [
            {}, [], { platform: 'unknown', name: 'Name' }, { platform: ['twitch'], name: 'Name' },
            { platform: 'twitch', name: 42 }, { platform: 'twitch', name: { label: 'Name' } },
            { platform: 'twitch', name: '   ' }, { platform: 'twitch', name: 'a'.repeat(81) },
        ]) {
            const r = await request(workerA, 'POST', bad, bearer(session)); assert.equal(r.status, 422, JSON.stringify(bad));
        }
        assert.equal((await request(workerA, 'POST', { ...example, extra: 'no' }, bearer(session))).status, 400);
        assert.deepEqual(calls, []);
        assert.equal(counts.size, 0);
        if (hasRealValkey) assert.equal(await clients[0].client.get(testPrefix + 'lim:chat.archive.claim.issue:user:' + person.subject_id), null);

        // Legitimate cookie and bearer sessions share one canonical subject; list only its public shape.
        const made = await request(workerA, 'POST', { platform: 'Twitch', name: 'A'.repeat(80) }, cookie(session));
        assert.equal(made.status, 201); assert.equal(made.body.name, 'a'.repeat(80));
        assert.equal(made.body.code, fixtureCode); assert.equal(made.body.expiresAt, expiry);
        assert.deepEqual(calls[0], { subjectId: person.subject_id, platform: 'twitch', name: 'a'.repeat(80) });
        const mine = await request(workerB, 'GET', undefined, bearer(session));
        assert.deepEqual(mine.body.claims, [{ platform: 'twitch', name: 'a'.repeat(80), verified: false, created_at: at, expires_at: expiry }]);
        assert.deepEqual((await request(workerB, 'GET', undefined, cookie(other))).body.claims, []);
        const again = await request(workerB, 'POST', { platform: 'twitch', name: 'verified-fixture' }, cookie(session));
        assert.deepEqual(again.body, { ok: true, alreadyVerified: true, platform: 'twitch', name: 'verified-fixture' });
        assert.equal((await request(workerB, 'POST', { platform: 'twitch', name: 'conflict-fixture' }, bearer(session))).status, 409);

        const afterBeforeOutage = calls.length;
        for (const mode of ['missing', 'down', 'malformed']) {
            sharedMode = mode;
            assert.equal((await request(workerA, 'POST', example, bearer(session))).status, 503, mode);
        }
        assert.equal(calls.length, afterBeforeOutage);
        sharedMode = 'available';

        // Send twenty ordinary valid requests through two independent HTTP apps, using both
        // cookie and bearer forms for the same person. The next gets a shared Retry-After.
        const beforeQuota = calls.length;
        const inHour = await Promise.all(Array.from({ length: 20 }, (_, i) =>
            request(i % 2 ? workerA : workerB, 'POST', { platform: 'kick', name: 'quota-name-' + i },
                i % 2 ? cookie(quotaToken) : bearer(quotaToken))));
        for (const [i, res] of inHour.entries()) assert.equal(res.status, 201, 'within shared hour ' + i);
        for (const worker of [workerA, workerB]) {
            const r = await request(worker, 'POST', example, bearer(quotaToken));
            assert.equal(r.status, 429);
            assert.ok(Number(r.headers.get('retry-after')) > 0 && Number(r.headers.get('retry-after')) <= 3600);
            assert.equal(r.headers.get('cache-control'), 'no-store');
        }
        assert.equal(calls.length, beforeQuota + 20);
        assert.equal((await request(workerB, 'POST', example, bearer(other))).status, 201, 'another person has a separate limit');

        if (hasRealValkey) {
            const subjectKey = testPrefix + 'lim:chat.archive.claim.issue:user:' + quota.subject_id;
            assert.equal(await clients[0].client.get(subjectKey), '20');
            assert.ok(await clients[1].client.pttl(subjectKey) > 0);
            await clients[0].client.pexpire(subjectKey, 1);
            while (await clients[1].client.exists(subjectKey)) await new Promise(resolve => setTimeout(resolve, 2));
            assert.equal((await request(workerA, 'POST', example, bearer(quotaToken))).status, 201, 'new shared hour after expiry');
        }
    } finally {
        await Promise.all(listeners.map(s => new Promise(r => s.close(r))));
        for (const v of clients) await v.close();
        // The real shutdown stops app timers, but its production exit callback
        // must not turn an earlier assertion failure into a successful exit.
        const realExit = process.exit;
        let shutdownCode;
        process.exit = (code) => { shutdownCode = code; };
        try {
            assert.equal(await h.shutdown(), 0);
            assert.equal(shutdownCode, 0);
        } finally {
            process.exit = realExit;
            await h.close();
        }
    }
    return 'archive claim HTTP: default closed; person-only auth, validation, private projection, outage, shared quota (' +
        (hasRealValkey ? 'real Valkey, two independent clients' : 'local fixture') + ') passed';
})().then(
    // Match the Chat test runner after all assertions and fixture cleanup have completed.
    result => process.stdout.write(result + '\n', () => process.exit(0)),
    err => process.stderr.write(String(err?.stack || err) + '\n', () => process.exit(1)),
);
