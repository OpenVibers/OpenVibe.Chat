'use strict';
/**
 * Chat's secrets never leave in a response, an event or a log line (roadmap WS-R task 5, the
 * internal-secret class). Chat boots with a sentinel in every secret it holds: its Network OAuth
 * client secret, its OpenVibe.Events subscription secret, and the provider keys it reads from Live's
 * site settings (GIF, TTS, soundboard). Then every GET route the booted app has (listed from
 * Express's router stack, test/security-crawl.js) is requested as a non-owner admin — the highest
 * role that must never see any secret or stored key; every other route role is a narrower
 * permission subset of it — along with probes (/health, /ready), unknown paths, the owner-only
 * routes as the site owner (who may see the stored keys but not environment secrets), and the
 * permission-sensitive probes as all six original people (anonymous, viewer, streamer, global mod,
 * admin, site owner). Every write route with a broken body is tested as anonymous and admin (all
 * routes before the app-wide JSON parser; routes after it share that parser's one error path and
 * are sampled); the internal routes are checked with a wrong or missing service token and the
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

t('every GET route, page and probe: no environment secret to anyone, no stored key to anyone but the owner', async () => {
    const orig = {};
    for (const m of ['log', 'info', 'warn', 'error']) { orig[m] = console[m]; console[m] = (...a) => { logs.push(a.map(String).join(' ')); }; }
    let r;
    try {
        const nonsense = ['-1', '99999999999', "'\"<x>", 'x'.repeat(300)];
        // One sampled parameter value per route, rotating through every value the crawl seeded
        // before (valid ids/usernames, the numeric edge and malformed/very long ones), so the
        // cross-route coverage is the same without the 8× per-route expansion.
        const candidates = [people.stream, people.streamer.id, 'streamer', 1, ...nonsense];
        let valueIndex = 0;
        const values = () => [candidates[valueIndex++ % candidates.length]];
        const probes = ['/health', '/ready', '/api/nope', '/nope/nope', '/.env', '/api/%',
            '/api/chat/gif/trending?provider=tenor', '/api/chat/gif/search?provider=giphy&q=cats', '/api/chat/gif/search?provider=klipy&q=cats', '/api/chat/gif/trending', '/api/chat/gif/providers',
            '/api/tts/settings', '/api/tts/voices', '/api/tts/admin/settings', '/sitemap.xml', '/robots.txt', '/api/chat/search?q=x&limit=-1', '/api/chat/rooms?q=x', '/rooms?q=x', '/settings?q=x&before=%27', '/?q=x&provider=tenor',
            `/api/chat/${people.stream}/history?limit=50`, `/api/chat/channels/${people.channel}/moderation`, '/api/chat/admin/logs', '/api/chat/me/export', `/api/chat/channel/${people.streamer.id}/history`];
        const paths = getPaths(h.server, values, { extra: probes });
        const all = { ...ENV, ...SETTINGS };
        // Every role is represented: the non-owner admin reaches every staff/mod/streamer/channel-
        // owned route and is the highest role that must never see stored keys or environment
        // secrets, so it crawls every route; the owner-only routes are probed as the owner (who
        // may see stored keys but never environment secrets); permission-sensitive probes run as
        // all six original people (viewer/streamer/global mod included).
        r = await crawl(h, paths, { admin: people.admin }, () => all);
        const roleProbes = [`/api/tts/admin/settings`, '/admin/persona', '/api/chat/admin/logs', `/api/chat/channels/${people.channel}/moderation`,
            '/api/chat/me/export', '/api/chat/search?q=x&limit=-1', '/settings', `/api/chat/${people.stream}/history?limit=50`, '/api/chat/gif/providers'];
        const six = await crawl(h, roleProbes, people, (who) => (who === 'site owner' ? ENV : all));
        const owner = await crawl(h, [`/api/tts/admin/settings`, '/admin/persona', '/settings'], { 'site owner': people['site owner'] }, () => ENV);
        r.found.push(...six.found, ...owner.found); r.answered += six.answered + owner.answered;
        for (const res of [six, owner]) for (const [k, v] of Object.entries(res.statuses)) r.statuses[k] = (r.statuses[k] || 0) + v;
        process.stdout.write(`    (${paths.length} paths × admin + ${roleProbes.length} probes × 6 people + ${3} owner-only probes; answers ${JSON.stringify(r.statuses)})\n`);
    } finally { Object.assign(console, orig); }
    assert.ok(r.answered > 0);
    assert.deepStrictEqual(r.found, []);
});

t('every write route with a broken body, anonymous and as an admin: the error names no secret', async () => {
    const found = [];
    const beforeParser = [];
    const afterParser = [];
    for (const route of listRoutes(h.server)) {
        const method = route.methods.find((m) => ['post', 'put', 'patch', 'delete'].includes(m));
        if (!method) continue;
        for (const p of expand(route.path, () => [people.streamer.id]).slice(0, 1)) {
            (route.afterGlobalJson ? afterParser : beforeParser).push({ method, p });
        }
    }
    // Routes after the app-wide express.json parser all fail in that same parser before their
    // handler runs (one broken-body error handler, whatever the path or identity): sample them.
    // Every route mounted before it (or with its own parser) is tested as both identities.
    const sample = [];
    const step = Math.max(1, Math.floor(afterParser.length / 8));
    for (let i = 0; i < afterParser.length; i += step) sample.push(afterParser[i]);
    const jobs = [];
    for (const { method, p } of [...beforeParser, ...sample]) for (const who of [null, people.admin]) jobs.push({ method, p, who });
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
    const orig = {};
    for (const m of ['log', 'info', 'warn', 'error']) { orig[m] = console[m]; console[m] = (...a) => { logs.push(a.map(String).join(' ')); }; }
    try {
        let next = 0;
        await Promise.all(Array.from({ length: 12 }, async () => {
            while (next < jobs.length) {
                const { method, p, tok } = jobs[next++];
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

t.run(async () => { if (request) request.close(); if (h) await h.close(); });
