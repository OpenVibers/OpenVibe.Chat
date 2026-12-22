'use strict';
/**
 * Per-actor rate limits on the REST API (server/net/actor-limits.js, roadmap WS-R task 4): past its
 * limit one caller gets 429 problem+json `rate_limited` with Retry-After, before the route does any
 * work, while another caller still passes; each API has its own read budget and the window reopens
 * on the clock. A person's API token counts against the person; signed-out reads are left to the per-address limit;
 * media files are left to the per-address limit. Writes have their own, tighter numbers. Health,
 * ready, release.json, metrics and /internal/* are never limited; refusals are logged and counted.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('actor-limits');
let h, alice, bob, limitsMod;
// The limiter's clock: 15 s into a minute, so the minute window has 45 s left.
let clock = Date.UTC(2026, 8, 27, 12, 0, 15);

t('boot (reads: 3 a minute per caller)', async () => {
    h = await boot({ env: { CHAT_LIMITS_MINUTE: '3', CHAT_LIMITS_HOUR: '100' } });
    limitsMod = require('../server/net/actor-limits');
    limitsMod.clock.now = () => clock;
    alice = h.addUser('alice', { subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1ZAAA' });
    bob = h.addUser('bob', { subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1ZBBB' });
    await h.ctx.sync();
});

t('a read: 3 a minute per person, then 429 rate_limited with Retry-After; another person passes', async () => {
    for (let i = 0; i < 3; i++) assert.strictEqual((await h.http('GET', '/api/dm/unread', { token: alice.token })).status, 200);
    const r = await h.http('GET', '/api/dm/unread', { token: alice.token });
    assert.strictEqual(r.status, 429, r.text);
    assert.strictEqual(r.headers.get('retry-after'), '45');
    assert.ok(/^application\/problem\+json/.test(r.headers.get('content-type')), r.headers.get('content-type'));
    assert.deepStrictEqual([r.body.code, r.body.status, r.body.retry_after_seconds], ['rate_limited', 429, 45]);
    assert.ok(r.body.detail.includes('chat.dm.read'), r.body.detail);
    assert.strictEqual((await h.http('GET', '/api/dm/unread', { token: bob.token })).status, 200, 'another person still passes');
});

t('the person\'s API token counts against the person; another API has its own budget', async () => {
    h.live.tokens.set('hbt_alice_bot', { userId: alice.id, apiScopes: ['read', 'chat'] });
    const bot = await h.http('GET', '/api/dm/unread', { token: 'hbt_alice_bot' });
    assert.deepStrictEqual([bot.status, bot.body.code], [429, 'rate_limited']);
    assert.strictEqual((await h.http('GET', '/api/chat/online?users=alice', { token: alice.token })).status, 200, '/api/chat is another budget');
});

t('signed-out reads keep only the per-address limit (many viewers share an address); media files too', async () => {
    const from = (ip) => h.http('GET', '/api/chat/online?users=alice', { headers: { 'X-Forwarded-For': ip } });
    for (let i = 0; i < 8; i++) assert.strictEqual((await from('203.0.113.7')).status, 200, `signed-out read ${i + 1}`);
    for (let i = 0; i < 6; i++) {
        assert.strictEqual((await h.http('GET', '/api/sounds/file/none.mp3', { headers: { 'X-Forwarded-For': '203.0.113.9' } })).status, 404);
    }
});

t('the next minute opens the window again', async () => {
    clock += 45 * 1000;
    assert.strictEqual((await h.http('GET', '/api/dm/unread', { token: alice.token })).status, 200);
});

t('a write has its own number: 20 REST sends a minute, the 21st refused before it is stored', async () => {
    clock = Date.UTC(2026, 8, 27, 12, 5, 0);
    const stored = async () => (await h.db.get("SELECT COUNT(*) AS n FROM chat_messages WHERE message LIKE 'limits %'")).n;
    for (let i = 0; i < 20; i++) {
        const r = await h.http('POST', '/api/chat/send', { token: alice.token, body: { message: `limits ${i} from alice` } });
        assert.strictEqual(r.status, 200, `send ${i + 1}: ${r.text}`);
    }
    const before = await stored();
    const r = await h.http('POST', '/api/chat/send', { token: alice.token, body: { message: 'limits one more' } });
    assert.deepStrictEqual([r.status, r.body.code, r.headers.get('retry-after')], [429, 'rate_limited', '60']);
    assert.ok(r.body.detail.includes('chat.message.send'), r.body.detail);
    assert.strictEqual(await stored(), before, 'nothing stored');
    assert.strictEqual((await h.http('POST', '/api/chat/send', { token: bob.token, body: { message: 'limits hi from bob' } })).status, 200, 'another person still sends');
    assert.strictEqual((await h.http('POST', '/api/chat/send', { token: 'nope', body: { message: 'x' } })).status, 401, 'a bad token: 401 from auth');
});

t('health, ready, release.json, metrics and /internal/* are never limited', async () => {
    for (let i = 0; i < 6; i++) {
        assert.strictEqual((await h.http('GET', '/health')).status, 200);
        assert.notStrictEqual((await h.http('GET', '/ready')).status, 429);
        assert.strictEqual((await h.http('GET', '/release.json')).status, 200);
        assert.strictEqual((await h.http('GET', '/metrics')).status, 200);
        assert.notStrictEqual((await h.http('POST', '/internal/events', { body: {} })).status, 429);
        assert.notStrictEqual((await h.http('POST', '/internal/chat/messages', { body: {} })).status, 429);
    }
});

t('refusals are counted in chat_rate_limited_total', async () => {
    const m = (await h.http('GET', '/metrics')).text;
    const lines = m.split('\n').filter((l) => l.includes('chat_rate_limited_total')).join('\n');
    assert.ok(/chat_rate_limited_total\{limit="chat.dm.read",window="minute"\} 2/.test(m), lines);
    assert.ok(!/limit="chat.read"/.test(m), 'signed-out reads were never refused per actor');
    assert.ok(/chat_rate_limited_total\{limit="chat.message.send",window="minute"\} 1/.test(m), lines);
});

t('who is counted', () => {
    const { actor } = limitsMod;
    assert.strictEqual(actor({ user: { id: 7, subject_id: 'usr_a' }, ip: '203.0.113.1' }), 'user:usr_a');
    assert.strictEqual(actor({ user: { id: 7, subject_id: null }, ip: '203.0.113.1' }), 'user:7', 'before the subject is known');
    assert.strictEqual(actor({ ovActorUser: { id: 7, subject_id: 'usr_a' }, ip: '203.0.113.1' }), 'user:usr_a', 'resolved before requireAuth');
    assert.strictEqual(actor({ ip: '203.0.113.1' }), 'ip:203.0.113.1');
});

t('Valkey counts persist under the prefix for the current window across limiter rebuilds; an outage uses process-only fallback and returns to stored counts on recovery', async () => {
    // A synthetic coordinator handle for the SDK Valkey limit store: committed keys are shared by prefix,
    // limit, actor, window and fixed-window start; when failing, the limiter must fall back locally.
    const fakeValkey = (prefix) => {
        const counts = new Map();
        const fake = {
            prefix, fail: false,
            key: (...parts) => `${prefix}:${parts.join(':')}`,
            keys: () => [...counts.keys()],
            client: {
                async ovLimitHit(n, ...rest) {
                    if (fake.fail) throw new Error('coordinator unavailable');
                    const keys = rest.slice(0, n), args = rest.slice(n);
                    let worst = 0, wait = -1;
                    for (let i = 0; i < n; i++) {
                        const max = Number(args[i * 3]), retry = Number(args[i * 3 + 2]);
                        if ((counts.get(keys[i]) || 0) >= max && retry > wait) { worst = i + 1; wait = retry; }
                    }
                    if (worst) return [worst, wait];
                    for (let i = 0; i < n; i++) counts.set(keys[i], (counts.get(keys[i]) || 0) + 1);
                    return [0, 0];
                },
            },
        };
        return fake;
    };
    const hit = (mw) => new Promise((resolve) => mw(
        { user: { id: 42, subject_id: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1ZCCC' }, ip: '203.0.113.42' },
        { statusCode: 200, headers: {}, setHeader(k, x) { this.headers[k] = x; }, end(body) { this.body = body; resolve(this.statusCode); } },
        () => resolve(200),
    ));
    const prevClock = limitsMod.clock.now;
    const fake = fakeValkey('chat-limits-test');
    let at = Date.UTC(2026, 8, 27, 13, 0, 15);
    limitsMod.clock.now = () => at;
    try {
        // Committed Valkey counts persist across a limiter rebuild (a Chat restart) for the same prefix/window.
        limitsMod.limits.useValkey(fake);
        const persisted = limitsMod.limits('persist.probe', { minute: 2, hour: 100 });
        assert.strictEqual(await hit(persisted), 200);
        assert.strictEqual(await hit(persisted), 200);
        assert.strictEqual(await hit(persisted), 429);
        limitsMod.limits.useValkey(fake);
        assert.strictEqual(await hit(persisted), 429, 'stored current-window count survives restart');
        assert.ok(fake.keys().some((k) => k.startsWith('chat-limits-test:lim:persist.probe:minute:')), 'counts are scoped by prefix, limit and window');
        at += 60_000;
        assert.strictEqual(await hit(persisted), 200, 'next fixed window opens');

        // Ordinary committed count, then coordinator failure: fallback counters are process-only, enforce the
        // limit locally, and clear on a restart; recovery checks the stored count again without merging them.
        at = Date.UTC(2026, 8, 27, 13, 2, 15);
        limitsMod.limits.useValkey(fake);
        const fallback = limitsMod.limits('fallback.probe', { minute: 1, hour: 100 });
        assert.strictEqual(await hit(fallback), 200, 'one committed Valkey count');
        fake.fail = true;
        assert.strictEqual(await hit(fallback), 200, 'fallback process counter starts locally');
        assert.strictEqual(await hit(fallback), 429, 'fallback still enforces the limit per process');
        limitsMod.limits.useValkey(fake);
        assert.strictEqual(await hit(fallback), 200, 'fallback usage is not persisted across restart');
        fake.fail = false;
        assert.strictEqual(await hit(fallback), 429, 'recovery sees the committed Valkey count, not fallback counts');
        at += 60_000;
        assert.strictEqual(await hit(fallback), 200, 'the next window reopens on stored accounting');
    } finally {
        limitsMod.clock.now = prevClock;
        limitsMod.limits.useValkey(null);
    }
});

t('shared counters: two handles count one budget on Valkey (skipped without VALKEY_URL)', async () => {
    const { createTestValkey } = require('openvibe-sdk/testing');
    const { createActorLimiter, createValkeyLimitStore } = require('openvibe-sdk/limits');
    const v = createTestValkey({ prefix: 'chat-limits' });
    if (!v) { console.log('  ○ valkey shared counters: skipped (VALKEY_URL unset: counters are per process)'); return; }
    try {
        const store = createValkeyLimitStore(v);
        // Two limiter instances, one shared store: each builds the route's middleware (name, then windows).
        const build = () => createActorLimiter({ limits: { minute: 2 }, actor: (r) => r.actor, now: () => 0, store, onLimited: null })('shared');
        const a = build(); const b = build();
        const send = (mw) => new Promise((resolve) => mw({ actor: 'user:usr_shared' }, { statusCode: 200, headers: {}, setHeader(k, x) { this.headers[k] = x; }, end(body) { this.body = body; resolve(this.statusCode); } }, () => resolve(200)));
        assert.strictEqual(await send(a), 200, 'first handle counts 1');
        assert.strictEqual(await send(b), 200, 'second handle sees the shared count (2)');
        assert.strictEqual(await send(a), 429, 'third is over the shared budget, whichever handle');
    } finally { await v.close(); }
});

t.run(async () => { if (h) await h.close(); });
