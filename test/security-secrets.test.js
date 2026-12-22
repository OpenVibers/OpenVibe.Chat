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
 *   node test/security-secrets.test.js
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');
const { ids } = require('openvibe-contracts');
const { getPaths, crawl, listRoutes, expand, leaks, noNetwork, fastHttp } = require('./security-crawl');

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

if (PART !== null) {
t('boot with a sentinel in every secret', async () => {
    h = await boot({ env: { ...ENV, CHAT_WEB_URL: 'https://openvibe.chat' } });
    request = fastHttp(h); h.http = request;
    Object.assign(h.live.settings, SETTINGS, { tts_enabled: true, tts_provider: 'google' });
    await h.ctx.ensureSettings(true);
    const mk = async (name, opts = {}) => { const u = h.addUser(name, { subject: ids.newId('user'), ...opts }); await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); return u; };
    people = {
        anonymous: null, viewer: await mk('viewer'), streamer: await mk('streamer', { role: 'streamer' }), 'global mod': await mk('staffmod', { role: 'global_mod' }),
        admin: await mk('admin', { role: 'admin' }), 'site owner': await mk('owner', { role: 'admin', is_owner: 1 }),
    };
    const channelId = h.addChannel(people.streamer.id);
    Object.defineProperty(people, 'stream', { value: h.addStream(people.streamer.id, channelId, { title: 'Live now', is_live: 1 }), enumerable: false });
    Object.defineProperty(people, 'channel', { value: channelId, enumerable: false });
});

t('control: the site owner\'s TTS settings show the stored key (so a crawl that finds none means something)', async () => {
    const r = await h.http('GET', '/api/tts/admin/settings', { token: people['site owner'].token });
    assert.strictEqual(r.status, 200, r.text);
    assert.ok(r.text.includes(SETTINGS.tts_google_api_key), 'the owner edits them here');
    const a = await h.http('GET', '/api/tts/admin/settings', { token: people.admin.token });
    assert.strictEqual(a.status, 200);
    assert.ok(!a.text.includes(SETTINGS.tts_google_api_key), 'an admin who is not the owner gets them masked');
});

t('every GET route, page and probe, as six people: no environment secret to anyone, no stored key to anyone but the owner', async () => {
    const orig = {};
    for (const m of ['log', 'info', 'warn', 'error']) { orig[m] = console[m]; console[m] = (...a) => { logs.push(a.map(String).join(' ')); }; }
    let r;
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
        r = await crawl(h, paths, myPeople, (who) => (who === 'site owner' ? ENV : all));
        crawlResult = r;
        process.stdout.write(`    (${paths.length} paths × 6 people; answers ${JSON.stringify(r.statuses)})\n`);
    } finally { Object.assign(console, orig); }
    assert.ok(r.answered > 0);
    assert.deepStrictEqual(r.found, []);
});

t('every write route with a broken body, anonymous and as an admin: the error names no secret', async () => {
    const found = [];
    const routes = [];
    for (const route of listRoutes(h.server)) {
        const method = route.methods.find((m) => ['post', 'put', 'patch', 'delete'].includes(m));
        if (!method) continue;
        for (const p of expand(route.path, () => [people.streamer.id]).slice(0, 1)) routes.push({ method, p });
    }
    const allJobs = [];
    for (const { method, p } of routes) for (const who of [null, people.admin]) allJobs.push({ method, p, who });
    const jobs = slice(allJobs);
    const orig = {};
    for (const m of ['log', 'info', 'warn', 'error']) { orig[m] = console[m]; console[m] = (...a) => { logs.push(a.map(String).join(' ')); }; }
    try {
        let next = 0;
        await Promise.all(Array.from({ length: 8 }, async () => {
            while (next < jobs.length) {
                const { method, p, who } = jobs[next++];
                const res = await h.http(method.toUpperCase(), p, { token: who && who.token, headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.200' }, raw: '{"broken": ' });
                for (const l of leaks(res, { ...ENV, ...SETTINGS })) found.push(`${who ? 'admin' : 'anonymous'}: ${method} ${p} → ${res.status} carries ${l.label}`);
            }
        }));
    } finally { Object.assign(console, orig); }
    assert.deepStrictEqual(found, []);
});

t('internal routes with a wrong, missing or other-audience service token, and the events webhook with a forged signature, echo nothing', async () => {
    const found = [];
    const internal = listRoutes(h.server).filter((r) => r.path.startsWith('/internal'));
    assert.ok(internal.length > 0, 'internal routes listed');
    const tokens = [null, 'not-a-token', h.serviceToken(['chat.context.read'], { aud: 'openvibe.somewhere-else' })];
    const jobs = [];
    for (const route of internal) {
        for (const p of expand(route.path, () => [1])) {
            for (const method of route.methods.filter((m) => m !== '_all').concat(route.methods.includes('_all') ? ['post', 'get'] : [])) {
                for (const tok of tokens) jobs.push({ method, p, tok });
            }
        }
    }
    const slicedJobs = slice(jobs);
    const orig = {};
    for (const m of ['log', 'info', 'warn', 'error']) { orig[m] = console[m]; console[m] = (...a) => { logs.push(a.map(String).join(' ')); }; }
    try {
        let next = 0;
        await Promise.all(Array.from({ length: 12 }, async () => {
            while (next < slicedJobs.length) {
                const { method, p, tok } = slicedJobs[next++];
                const res = await h.http(method.toUpperCase(), p, { headers: { ...(tok ? { authorization: `Bearer ${tok}` } : {}), 'content-type': 'application/json', 'openvibe-signature': 't=1,v1=00', 'x-openvibe-signature': 'sha256=00' }, raw: method === 'get' ? undefined : '{"event_id":"evt_x"}' });
                for (const l of leaks(res, { ...ENV, ...SETTINGS })) found.push(`${method} ${p} → ${res.status} carries ${l.label}`);
                if (!tok) assert.ok(res.status >= 400, `${method} ${p} answered ${res.status} without a token`);
            }
        }));
    } finally { Object.assign(console, orig); }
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
    if (process.send && crawlResult) await new Promise((resolve) => process.send({ answered: crawlResult.answered, statuses: crawlResult.statuses, totalPaths: crawlTotalPaths }, () => { process.disconnect(); resolve(); }));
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
            let answered = 0;
            for (const part of parts) {
                answered += part.answered;
                for (const [k, v] of Object.entries(part.statuses)) statuses[k] = (statuses[k] || 0) + v;
            }
            process.stdout.write(`    (${totalPaths} paths \u00d7 6 people; answers ${JSON.stringify(statuses)})\n`);
            assert.ok(answered > 0, 'the merged crawl answered');
            process.stdout.write('security: secrets: 6 checks passed\n');
            process.exit(0);
        } catch (e) { console.error(e); process.exit(1); }
    });
}
