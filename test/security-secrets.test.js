'use strict';
/**
 * Chat's secrets never leave in a response, an event or a log line (roadmap WS-R task 5, the
 * internal-secret class). Chat boots with a sentinel in every secret it holds: its Network OAuth
 * client secret, its OpenVibe.Events subscription secret, and the provider keys it reads from Live's
 * site settings (GIF, TTS, soundboard). Then every GET route the booted app has (listed from
 * Express's router stack, test/security-crawl.js) is requested as anonymous, a viewer, a streamer, a global
 * mod, an admin and the site owner, along with the probes (/health, /ready), unknown paths, every
 * seeded parameter value per route, every write route with a broken body (anonymous and admin),
 * the internal routes with a wrong, missing or other-audience service token, and the
 * events webhook with a forged signature. No body or header may contain an environment secret;
 * the stored provider keys are shown to the site owner only (the TTS settings page, where they are
 * edited). The events outbox and the log lines written meanwhile may not contain them either.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/security-secrets.test.js
 */
const assert = require('assert');
const { sign } = require('node:crypto');
const { b64url, boot, suite } = require('./helpers');
const { ids } = require('openvibe-contracts');
const { getPaths, crawl, listRoutes, expand, leaks, noNetwork, fastHttp, coverage, assertCoverage, problemCode, notServerFailure, unavailable, NO_NETWORK } = require('./security-crawl');

noNetwork();

const t = suite('security: secrets');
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
let h, people, request;
const logs = [];

// Partitioned across forked worker processes (see the header note in the Network/Live
// security-secrets tests): with OV_M3_PART set this file runs as one worker booting its
// own world and checking its disjoint slice of every crawl/job list; without it, the
// parent forks the workers, waits for every one to settle, merges their summaries and
// re-asserts the totals. Every path x every person is still requested exactly once.
const { fork } = require('child_process');
const WORKERS = 3;
const PART = process.env.OV_M3_PART === undefined ? null : Number(process.env.OV_M3_PART);
const OF = Number(process.env.OV_M3_OF || WORKERS);
const slice = (list) => list.filter((_, i) => i % OF === PART);
let crawlResult = null;
let crawlTotalPaths = 0;
let writeResult = null;
let internalResult = null;

if (PART !== null) {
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
    const channelId = h.addChannel(people.streamer.id);
    Object.defineProperty(people, 'stream', { value: h.addStream(people.streamer.id, channelId, { title: 'Live now', is_live: 1 }), enumerable: false });
    Object.defineProperty(people, 'channel', { value: channelId, enumerable: false });
    await h.ctx.ensureStream(people.stream); // Project the fixture's channel before real moderation reads.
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

t('every GET route, page and probe, as six people: no environment secret to anyone, no stored key to anyone but the owner', async () => {
    const orig = {};
    for (const m of ['log', 'info', 'warn', 'error']) { orig[m] = console[m]; console[m] = (...a) => { logs.push(a.map(String).join(' ')); }; }
    let r, expected;
    try {
        const nonsense = ['-1', '99999999999', "'\"<x>", 'x'.repeat(300)];
        const values = () => [people.stream, people.streamer.id, 'streamer', 1, ...nonsense];
        const probes = ['/health', '/ready', '/api/nope', '/nope/nope', '/.env', '/api/%',
            '/api/chat/gif/trending?provider=tenor', '/api/chat/gif/search?provider=giphy&q=cats', '/api/chat/gif/search?provider=klipy&q=cats', '/api/chat/gif/trending', '/api/chat/gif/providers',
            '/api/tts/settings', '/api/tts/voices', '/api/tts/admin/settings', '/sitemap.xml', '/robots.txt', '/api/chat/search?q=x&limit=-1', '/api/chat/rooms?q=x', '/rooms?q=x', '/settings?q=x&before=%27', '/?q=x&provider=tenor',
            `/api/chat/${people.stream}/history?limit=50`, `/api/chat/channels/${people.channel}/moderation`, '/api/chat/admin/logs', '/api/chat/me/export', `/api/chat/channel/${people.streamer.id}/history`];
        const allPaths = getPaths(h.server, values, { query: 'q=x&provider=tenor&limit=-1&before=%27', extra: probes });
        crawlTotalPaths = allPaths.length;
        // Partition by person, not by path: each worker requests the full ordered path list
        // as its two people against its own identically-seeded world, so per-person request
        // sequences (and their outcomes) match the unpartitioned crawl exactly.
        const paths = allPaths;
        const myPeople = Object.fromEntries(Object.entries(people).filter((_, i) => i % OF === PART));
        const all = { ...ENV, ...SETTINGS };
        expected = paths.length * Object.keys(myPeople).length;
        // The GIF routes call their provider, which noNetwork() refuses: their 500 must carry that refusal's own words
        // (so the route ran as far as the provider); any other 5xx anywhere is a server failure, not coverage.
        const expect = unavailable([{ path: /^\/api\/chat\/gif\/(trending|search)(\?|$)/, status: 500, body: { error: NO_NETWORK } }]);
        r = await crawl(h, paths, myPeople, (who) => (who === 'site owner' ? ENV : all), { expect });
        crawlResult = { ...r, expected };
        process.stdout.write(`    (${paths.length} paths × ${Object.keys(myPeople).length} of 6 people; ${r.answered}/${expected} answers ${JSON.stringify(r.statuses)})\n`);
    } finally { Object.assign(console, orig); }
    assert.ok(r.answered > 0);
    assertCoverage(r, expected, `secret GET matrix (part ${PART + 1} of ${OF})`);
    assert.deepStrictEqual(r.found, []);
});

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
    const allJobs = [];
    for (const { method, p } of routes) for (const [role, who] of Object.entries(roles)) allJobs.push({ method, p, role, who });
    const jobs = slice(allJobs);
    assert.ok(routes.length, 'write routes listed');
    // A body the JSON parser refuses is the caller's 400, with words that quote nothing of it (it was a 500).
    const control = await h.http('DELETE', '/api/chat/admin/purge', { token: people.admin.token,
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.201' }, raw: '{"broken": sentinel-body' });
    assert.strictEqual(control.status, 400, control.text);
    assert.deepStrictEqual(control.body, { error: 'Invalid request body' });
    const orig = {};
    for (const m of ['log', 'info', 'warn', 'error']) { orig[m] = console[m]; console[m] = (...a) => { logs.push(a.map(String).join(' ')); }; }
    try {
        let next = 0;
        await Promise.all(Array.from({ length: 8 }, async () => {
            while (next < jobs.length) {
                const { method, p, role, who } = jobs[next++];
                const res = await observe(`${role}: ${method.toUpperCase()} ${p}`, () => h.http(method.toUpperCase(), p, { token: who && who.token,
                    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.200' }, raw: '{"broken": ' }), expectFor(p));
                if (res) for (const l of leaks(res, { ...ENV, ...SETTINGS })) found.push(`${role}: ${method} ${p} → ${res.status} carries ${l.label}`);
            }
        }));
    } finally { Object.assign(console, orig); }
    assert.strictEqual(allJobs.length, routes.length * Object.keys(roles).length);
    const expected = jobs.length;
    writeResult = { ...counts, expected, total: allJobs.length };
    process.stdout.write(`    (${routes.length} write pairs × 2 people, ${jobs.length} of ${allJobs.length} here; ${counts.answered}/${expected} answers ${JSON.stringify(counts.statuses)})\n`);
    assertCoverage(counts, expected, `secret write matrix (part ${PART + 1} of ${OF})`);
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
    const slicedJobs = slice(jobs);
    const orig = {};
    for (const m of ['log', 'info', 'warn', 'error']) { orig[m] = console[m]; console[m] = (...a) => { logs.push(a.map(String).join(' ')); }; }
    try {
        let next = 0;
        await Promise.all(Array.from({ length: 12 }, async () => {
            while (next < slicedJobs.length) {
                const { method, p, kind, tok, expect } = slicedJobs[next++];
                const res = await observe(`${kind}: ${method.toUpperCase()} ${p}`, () => h.http(method.toUpperCase(), p, {
                    headers: { ...(tok ? { authorization: `Bearer ${tok}` } : {}), 'content-type': 'application/json', 'openvibe-signature': 't=1,v1=00', 'x-openvibe-signature': 'sha256=00' },
                    raw: method === 'get' ? undefined : '{"event_id":"evt_x"}' }), expect);
                if (res) for (const l of leaks(res, { ...ENV, ...SETTINGS })) found.push(`${method} ${p} → ${res.status} carries ${l.label} in its ${l.where}`);
            }
        }));
    } finally { Object.assign(console, orig); }
    internalResult = { ...counts, expected: slicedJobs.length, total: jobs.length };
    process.stdout.write(`    (internal fixture: ${slicedJobs.length} of ${jobs.length} here; ${counts.answered}/${slicedJobs.length} answers ${JSON.stringify(counts.statuses)})\n`);
    assertCoverage(counts, slicedJobs.length, `secret internal matrix (part ${PART + 1} of ${OF})`);
    assert.deepStrictEqual(found, []);
});

t('the events outbox and the log lines carry no secret', async () => {
    const rows = JSON.stringify(await h.db.all('SELECT * FROM service_outbox'));
    for (const [k, v] of Object.entries({ ...ENV, ...SETTINGS })) {
        assert.ok(!rows.includes(v), `outbox carries ${k}`);
        const line = logs.find((l) => l.includes(v));
        assert.ok(!line, `a log line carries ${k}: ${line && line.slice(0, 160)}`);
    }
});

t.run(async () => {
    if (process.send && crawlResult) await new Promise((resolve) => process.send({ asked: crawlResult.asked, answered: crawlResult.answered, expected: crawlResult.expected, statuses: crawlResult.statuses, totalPaths: crawlTotalPaths,
        writes: writeResult && { answered: writeResult.answered, expected: writeResult.expected, total: writeResult.total },
        internal: internalResult && { answered: internalResult.answered, expected: internalResult.expected, total: internalResult.total } }, () => { process.disconnect(); resolve(); }));
    if (request) request.close(); if (h) await h.close();
});
} else {
    // Parent: fork the workers (this file, OV_M3_PART set), wait for every one to settle,
    // merge their crawl summaries and re-assert the totals. Worker check output is
    // inherited; a worker exiting non-zero or without a summary fails the parent.
    const jobs = Array.from({ length: OF }, (_, i) => new Promise((resolve, reject) => {
        const child = fork(__filename, [], { env: { ...process.env, OV_M3_PART: String(i), OV_M3_OF: String(OF) } });
        let msg = null;
        let done = false;
        const finish = (fn, v) => { if (!done) { done = true; clearTimeout(timer); fn(v); } };
        const timer = setTimeout(() => { child.kill('SIGKILL'); finish(reject, new Error(`crawl worker ${i} timed out`)); }, 280000);
        child.on('message', (m) => { msg = m; });
        child.on('exit', (code) => {
            if (code !== 0) finish(reject, new Error(`crawl worker ${i} exited ${code}`));
            else if (msg) finish(resolve, msg);
            else finish(reject, new Error(`crawl worker ${i} exited 0 without a summary`));
        });
        child.on('error', (e) => finish(reject, e));
    }));
    Promise.allSettled(jobs).then(async (settled) => {
        try {
            const bad = settled.find((x) => x.status === 'rejected');
            if (bad) throw bad.reason;
            const parts = settled.map((x) => x.value);
            const totalPaths = parts[0].totalPaths;
            for (const part of parts) assert.strictEqual(part.totalPaths, totalPaths, 'workers agree on the full path list');
            const statuses = {};
            let asked = 0, answered = 0;
            const sum = { writes: 0, internal: 0 };
            for (const part of parts) {
                asked += part.asked;
                answered += part.answered;
                for (const [k, v] of Object.entries(part.statuses)) statuses[k] = (statuses[k] || 0) + v;
                for (const m of ['writes', 'internal']) {
                    assert.ok(part[m], `every worker ran the ${m} matrix`);
                    assert.strictEqual(part[m].total, parts[0][m].total, `workers agree on the ${m} jobs`);
                    assert.strictEqual(part[m].answered, part[m].expected, `${m}: each worker's share answered as expected`);
                    sum[m] += part[m].answered;
                }
            }
            process.stdout.write(`    (${totalPaths} paths \u00d7 6 people; ${answered}/${totalPaths * 6} answers ${JSON.stringify(statuses)})\n`);
            // Every path as every person, every write and internal job, each answered with the reply the fixture expected.
            assert.strictEqual(asked, totalPaths * 6, `${asked} GET requests asked for ${totalPaths * 6}`);
            assert.ok(answered > 0, 'the merged crawl answered');
            assert.strictEqual(answered, totalPaths * 6, `${answered} expected GET answers for ${totalPaths * 6}`);
            for (const m of ['writes', 'internal']) assert.strictEqual(sum[m], parts[0][m].total, `${m}: ${sum[m]} expected answers for ${parts[0][m].total} jobs`);
            process.stdout.write('security: secrets: 6 checks passed\n');
            process.exit(0);
        } catch (e) { console.error(e); process.exit(1); }
    });
}
