'use strict';
/**
 * The world and the checks of Chat's secrets crawl (test/security-secrets.test.js and its read files
 * test/security-secrets-get-<person>.test.js). Each file boots this same world in its own process with a
 * sentinel in every secret and checks its share: the main file the control, every write route with a
 * broken body and every internal route with a bad token; each read file every GET route, page and probe
 * as one of the six people. Every file then checks the events outbox and the log lines it wrote.
 *
 * Until 12-27 one file forked three workers, two people each, for all of it: on CI's 4 cores beside two
 * other files it ran 38 to 60 s against the runner's 60 s for one file, and timed out on main at 4b950123.
 * Two people in one process still took up to 60 s there. One person per file has its own 60 s, and the
 * runner spreads the files like any other.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { sign } = require('node:crypto');
const { b64url, boot, suite } = require('../helpers');
const { ids } = require('openvibe-contracts');
const { getPaths, crawl, listRoutes, expand, leaks, noNetwork, fastHttp, coverage, assertCoverage, problemCode, notServerFailure, unavailable, NO_NETWORK } = require('../security-crawl');

const ENV = {
    OV_OAUTH_CLIENT_SECRET: 'sentinel-not-a-secret-chat-oauth-client',
    CHAT_EVENTS_SECRET: 'sentinel-not-a-secret-chat-events-subscription',
    // KLIPY's key is in the request path (api.klipy.com/api/v1/<key>/…): never in an answer, a log or an error (12-05).
    CHAT_KLIPY_API_KEY: 'sentinel-not-a-secret-klipy',
};
const SETTINGS = {
    gif_tenor_api_key: 'sentinel-not-a-secret-tenor',
    gif_giphy_api_key: 'sentinel-not-a-secret-giphy',
    tts_google_api_key: 'sentinel-not-a-secret-google-tts',
    tts_aws_access_key_id: 'sentinel-not-a-secret-aws-id',
    tts_aws_secret_access_key: 'sentinel-not-a-secret-aws-key',
    soundboard_101_api_key: 'sentinel-not-a-secret-soundboard',
};
/** The people of the GET crawl, each in a read file of their own (getFile). */
const PEOPLE = ['anonymous', 'viewer', 'streamer', 'global mod', 'admin', 'site owner'];
const getFile = (who) => path.join(__dirname, '..', `security-secrets-get-${who.replace(/ /g, '-')}.test.js`);

/** Registers the checks: `get` is the person a read file crawls as, `rest` the control, writes and internal routes. */
function run({ get = null, rest = false } = {}) {
    noNetwork();
    const t = suite(get ? `security: secrets (GET as ${get})` : 'security: secrets');
    let h, people, request;
    const logs = [];
    const capture = async (fn) => {
        const orig = {};
        for (const m of ['log', 'info', 'warn', 'error']) { orig[m] = console[m]; console[m] = (...a) => { logs.push(a.map(String).join(' ')); }; }
        try { return await fn(); } finally { Object.assign(console, orig); }
    };

    t('boot with a sentinel in every secret', async () => {
        h = await boot({ env: { ...ENV, CHAT_WEB_URL: 'https://openvibe.chat' } });
        request = fastHttp(h); h.http = request;
        Object.assign(h.live.settings, SETTINGS, { tts_enabled: true, tts_provider: 'google' });
        await h.ctx.ensureSettings(true);
        const mk = async (name, opts = {}) => {
            const u = h.addUser(name, { subject: ids.newId('user'), ...opts });
            await h.ctx.upsertUser(h.live.users.get(u.id));
            h.netModules.subjects.add(u.subject_id);
            // Exercise Chat's verified browser session, not the opaque legacy token that needs stub Live introspection.
            const iat = Math.floor(Date.now() / 1000);
            const claims = { iss: h.ISS, sub: String(u.id + 7000), subject_id: u.subject_id, username: u.username,
                role: u.role, iat, exp: iat + 3600 };
            const input = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify(claims))}`;
            return { ...u, token: `${input}.${b64url(sign('RSA-SHA256', Buffer.from(input), h.keys.privateKey))}` };
        };
        people = {
            anonymous: null, viewer: await mk('viewer'), streamer: await mk('streamer', { role: 'streamer' }), 'global mod': await mk('staffmod', { role: 'global_mod' }),
            admin: await mk('admin', { role: 'admin' }), 'site owner': await mk('owner', { role: 'admin', is_owner: 1 }),
        };
        assert.deepStrictEqual(Object.keys(people), PEOPLE);
        const channelId = h.addChannel(people.streamer.id);
        Object.defineProperty(people, 'stream', { value: h.addStream(people.streamer.id, channelId, { title: 'Live now', is_live: 1 }), enumerable: false });
        Object.defineProperty(people, 'channel', { value: channelId, enumerable: false });
        await h.ctx.ensureStream(people.stream); // Project the fixture's channel before real moderation reads.
    });

    if (rest) {
        t('a read file crawls as each of the six people', async () => {
            for (const who of PEOPLE) {
                const file = getFile(who);
                assert.ok(fs.existsSync(file), `${path.basename(file)} is there`);
                assert.ok(fs.readFileSync(file, 'utf8').includes(`run({ get: '${who}' })`), `${path.basename(file)} crawls as ${who}`);
            }
            const files = fs.readdirSync(path.dirname(getFile('x'))).filter((f) => f.startsWith('security-secrets-get-')).sort();
            assert.deepStrictEqual(files, PEOPLE.map((who) => path.basename(getFile(who))).sort(), 'no read file for anyone else');
        });

        t('control: the site owner\'s TTS settings show the stored key (so a crawl that finds none means something)', async () => {
            const authReads = () => h.live.requests.filter(p => p === '/internal/chat-context/auth').length;
            const before = authReads();
            const r = await h.http('GET', '/api/tts/admin/settings', { token: people['site owner'].token });
            assert.strictEqual(r.status, 200, r.text);
            assert.ok(r.text.includes(SETTINGS.tts_google_api_key), 'the owner edits them here');
            const a = await h.http('GET', '/api/tts/admin/settings', { token: people.admin.token });
            assert.strictEqual(a.status, 200);
            assert.ok(!a.text.includes(SETTINGS.tts_google_api_key), 'an admin who is not the owner gets them masked');
            const moderation = `/api/chat/channels/${people.channel}/moderation`;
            for (const [role, status] of [['streamer', 200], ['global mod', 200], ['viewer', 403], ['anonymous', 401]]) {
                const m = await h.http('GET', moderation, { token: people[role] && people[role].token });
                assert.strictEqual(m.status, status, `${role} moderation control: ${m.text}`);
            }
            assert.strictEqual(authReads(), before, 'the browser identities authenticate as verified Chat sessions');
        });
    }

    if (get) {
        t(`every GET route, page and probe, as ${get}: no environment secret to anyone, no stored key to anyone but the owner`, async () => {
            assert.ok(PEOPLE.includes(get), `${get} is one of ${PEOPLE.join(', ')}`);
            const group = [get];
            const nonsense = ['-1', '99999999999', "'\"<x>", 'x'.repeat(300)];
            const values = () => [people.stream, people.streamer.id, 'streamer', 1, ...nonsense];
            const probes = ['/health', '/ready', '/api/nope', '/nope/nope', '/.env', '/api/%',
                '/api/chat/gif/trending?provider=tenor', '/api/chat/gif/search?provider=giphy&q=cats', '/api/chat/gif/search?provider=klipy&q=cats', '/api/chat/gif/trending', '/api/chat/gif/providers',
                '/api/tts/settings', '/api/tts/voices', '/api/tts/admin/settings', '/sitemap.xml', '/robots.txt', '/api/chat/search?q=x&limit=-1', '/api/chat/rooms?q=x', '/rooms?q=x', '/settings?q=x&before=%27', '/?q=x&provider=tenor',
                `/api/chat/${people.stream}/history?limit=50`, `/api/chat/channels/${people.channel}/moderation`, '/api/chat/admin/logs', '/api/chat/me/export', `/api/chat/channel/${people.streamer.id}/history`];
            const paths = getPaths(h.server, values, { query: 'q=x&provider=tenor&limit=-1&before=%27', extra: probes });
            const mine = Object.fromEntries(group.map((who) => [who, people[who]]));
            const all = { ...ENV, ...SETTINGS };
            const expected = paths.length * group.length;
            // The GIF routes call their provider, which noNetwork() refuses: their 500 must carry that refusal's own words
            // (so the route ran as far as the provider); any other 5xx anywhere is a server failure, not coverage.
            const expect = unavailable([{ path: /^\/api\/chat\/gif\/(trending|search)(\?|$)/, status: 500, body: { error: NO_NETWORK } }]);
            const r = await capture(() => crawl(h, paths, mine, (who) => (who === 'site owner' ? ENV : all), { expect }));
            process.stdout.write(`    (${paths.length} paths × ${group.length} of 6 people; ${r.answered}/${expected} answers ${JSON.stringify(r.statuses)})\n`);
            assert.ok(paths.length > 1000, `${paths.length} paths listed`);
            assert.ok(r.answered > 0);
            assertCoverage(r, expected, `secret GET matrix (${get})`);
            assert.deepStrictEqual(r.found, []);
        });
    }

    if (rest) {
        t('every write route with a broken body, anonymous and as an admin: the error names no secret', async () => {
            const found = [];
            const { counts, observe } = coverage();
            const routes = listRoutes(h.server).flatMap(route => route.methods.filter(method => ['post', 'put', 'patch', 'delete'].includes(method))
                .flatMap(method => expand(route.path, () => [people.streamer.id]).map(p => ({ method, p }))));
            const roles = { anonymous: null, admin: people.admin };
            // A chat app's webhook for an app that is not on answers its own 503 (server/chat-apps/ingress.js): that reply,
            // and only it, proves the handler ran. Any other 5xx is a server failure, not coverage.
            const appOff = (res) => (res.status === 503 && !!res.body && res.body.error === 'App is off') || `expected 503 App is off, got ${res.status}`;
            const expectFor = (p) => (p.startsWith('/hooks/chat-apps/') ? appOff : notServerFailure);
            const jobs = [];
            for (const { method, p } of routes) for (const [role, who] of Object.entries(roles)) jobs.push({ method, p, role, who });
            assert.ok(routes.length, 'write routes listed');
            // A body the JSON parser refuses is the caller's 400, with words that quote nothing of it (it was a 500).
            const control = await h.http('DELETE', '/api/chat/admin/purge', { token: people.admin.token,
                headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.201' }, raw: '{"broken": sentinel-body' });
            assert.strictEqual(control.status, 400, control.text);
            assert.deepStrictEqual(control.body, { error: 'Invalid request body' });
            await capture(async () => {
                let next = 0;
                await Promise.all(Array.from({ length: 8 }, async () => {
                    while (next < jobs.length) {
                        const { method, p, role, who } = jobs[next++];
                        const res = await observe(`${role}: ${method.toUpperCase()} ${p}`, () => h.http(method.toUpperCase(), p, { token: who && who.token,
                            headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.200' }, raw: '{"broken": ' }), expectFor(p));
                        if (res) for (const l of leaks(res, { ...ENV, ...SETTINGS })) found.push(`${role}: ${method} ${p} → ${res.status} carries ${l.label}`);
                    }
                }));
            });
            assert.strictEqual(jobs.length, routes.length * Object.keys(roles).length);
            process.stdout.write(`    (${routes.length} write pairs × 2 people; ${counts.answered}/${jobs.length} answers ${JSON.stringify(counts.statuses)})\n`);
            assertCoverage(counts, jobs.length, 'secret write matrix');
            assert.deepStrictEqual(found, []);
        });

        t('internal routes with a wrong, missing or other-audience service token, and the events webhook with a forged signature, echo nothing', async () => {
            const found = [];
            const { counts, observe } = coverage();
            const internal = listRoutes(h.server).filter((r) => r.path.startsWith('/internal'));
            assert.ok(internal.length > 0, 'internal routes listed');
            const tokens = { missing: null, invalid: 'not-a-token',
                'wrong audience': h.serviceToken(['chat.context.read'], { aud: 'openvibe.somewhere-else' }) };
            // The refusal each identity must get from the service guard (server/net/service-auth.js); the events
            // webhook checks its signature instead, and the forged one must be refused whatever token comes with it.
            const guardCode = { missing: 'token.missing', invalid: 'token.malformed', 'wrong audience': 'token.wrong_audience' };
            const refusal = (kind, p, mountOnly) => (res) => {
                if (res.status >= 200 && res.status < 300) return `unexpected ${res.status}: an internal route served a ${kind} identity`;
                const code = problemCode(res);
                if (p.startsWith('/internal/events')) return (res.status === 401 && code === 'chat.bad_signature') || 'expected 401 chat.bad_signature';
                if (res.status === 401 && code === guardCode[kind]) return true;
                // A bare mount path (a body parser's prefix) has no route behind it: no handler ran, the app's 404 answers.
                if (mountOnly && res.status === 404 && res.body && res.body.error === 'Not found') return true;
                return `expected 401 ${guardCode[kind]}`;
            };
            const jobs = [];
            for (const route of internal) {
                const mountOnly = route.methods.includes('_all');
                for (const p of expand(route.path, () => [1])) {
                    for (const method of route.methods.filter((m) => m !== '_all').concat(mountOnly ? ['post', 'get'] : [])) {
                        for (const [kind, tok] of Object.entries(tokens)) jobs.push({ method, p, kind, tok, mountOnly, expect: refusal(kind, p, mountOnly) });
                    }
                }
            }
            for (const kind of Object.keys(tokens)) assert.ok(jobs.some((j) => j.kind === kind && !j.p.startsWith('/internal/events') && !j.mountOnly), `${kind}: guarded routes listed`);
            await capture(async () => {
                let next = 0;
                await Promise.all(Array.from({ length: 12 }, async () => {
                    while (next < jobs.length) {
                        const { method, p, kind, tok, expect } = jobs[next++];
                        const res = await observe(`${kind}: ${method.toUpperCase()} ${p}`, () => h.http(method.toUpperCase(), p, {
                            headers: { ...(tok ? { authorization: `Bearer ${tok}` } : {}), 'content-type': 'application/json', 'openvibe-signature': 't=1,v1=00', 'x-openvibe-signature': 'sha256=00' },
                            raw: method === 'get' ? undefined : '{"event_id":"evt_x"}' }), expect);
                        if (res) for (const l of leaks(res, { ...ENV, ...SETTINGS })) found.push(`${method} ${p} → ${res.status} carries ${l.label} in its ${l.where}`);
                    }
                }));
            });
            process.stdout.write(`    (internal fixture: ${jobs.length} requests; ${counts.answered}/${jobs.length} answers ${JSON.stringify(counts.statuses)})\n`);
            assertCoverage(counts, jobs.length, 'secret internal matrix');
            assert.deepStrictEqual(found, []);
        });
    }

    t('the events outbox and the log lines carry no secret', async () => {
        const rows = JSON.stringify(await h.db.all('SELECT * FROM service_outbox'));
        for (const [k, v] of Object.entries({ ...ENV, ...SETTINGS })) {
            assert.ok(!rows.includes(v), `outbox carries ${k}`);
            const line = logs.find((l) => l.includes(v));
            assert.ok(!line, `a log line carries ${k}: ${line && line.slice(0, 160)}`);
        }
    });

    t.run(async () => { if (request) request.close(); if (h) await h.close(); });
}

module.exports = { run, PEOPLE, ENV, SETTINGS };
