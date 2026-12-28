'use strict';
/**
 * Revocation propagation in Chat (WS-B task 4, Contracts 0.39.0 network.user.token_valid_after):
 * a sign-out everywhere closes that person's chat socket within 5 seconds, their older token is refused
 * on REST and on a new socket, a token issued after the cutoff still works, other people and bots are
 * untouched, a stale (older) event changes nothing and a redelivery is a no-op.
 */
const assert = require('assert');
const crypto = require('crypto');
const { ids } = require('openvibe-contracts');
const { boot, suite, b64url } = require('./helpers');

const t = suite('revocation');
let h, alice, bob, bot;
const now = () => Math.floor(Date.now() / 1000);
const jwt = (claims) => {
    const head = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify(claims))}`;
    return `${head}.${b64url(crypto.sign('RSA-SHA256', Buffer.from(head), h.keys.privateKey))}`;
};
const tokenFor = (u, iatOffset = -60) => jwt({ iss: h.ISS, sub: String(u.id + 7000), subject_id: u.subject_id, username: u.username, role: u.role, iat: now() + iatOffset, exp: now() + 3600 });
const event = (subject, validAfter, reason = 'signed_out_everywhere') => ({
    event_id: ids.newId('event'), event_type: 'network.user.token_valid_after', version: 1, source: 'network',
    actor: { type: 'user', id: subject }, timestamp: new Date().toISOString(), visibility: 'internal',
    subject: { type: 'user', id: subject }, payload: { subject: { type: 'user', id: subject }, valid_after: new Date(validAfter).toISOString(), reason },
});
async function signedIn(token) {
    const ws = await h.ws({ bearer: token });
    ws.sendJson({ type: 'join', token });
    const auth = await ws.next((m) => m.type === 'auth');
    return { ws, auth };
}
const closed = (ws) => new Promise((resolve) => { if (ws.readyState === 3) return resolve({ code: ws._closeCode }); ws.once('close', (code) => resolve({ code })); });

t('boot', async () => {
    h = await boot();
    alice = h.addUser('alice', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    bot = h.addUser('helperbot', { subject: alice.subject_id, apiScopes: ['chat'] });
    for (const u of [alice, bob]) await h.ctx.upsertUser(h.live.users.get(u.id));
    assert.ok(require('../server/events/consumer').TOPICS.includes('network.user.token_valid_after'), 'Chat subscribes to it');
});

t('a sign-out everywhere closes the person\'s socket within 5 seconds; others stay', async () => {
    const a = await signedIn(tokenFor(alice));
    const b = await signedIn(tokenFor(bob));
    assert.strictEqual(a.auth.core_username, 'alice');
    const started = Date.now();
    const out = await h.eventsConsumer.apply(event(alice.subject_id, Date.now() - 5000));
    assert.strictEqual(out.outcome, 'revoked');
    const c = await closed(a.ws);
    assert.strictEqual(c.code, 4001);
    assert.ok(Date.now() - started < 5000, `closed in ${Date.now() - started} ms`);
    assert.ok(a.ws.all.some((m) => m.type === 'auth_revoked'), 'told why');
    assert.strictEqual(b.ws.readyState, 1, 'bob is untouched');
    b.ws.close();
});

t('the old token is refused afterwards; a newer one works; a redelivery and an older cutoff change nothing', async () => {
    const old = tokenFor(alice, -60);
    assert.strictEqual((await h.http('GET', '/api/chat/search?q=x', { token: old })).status, 401);
    const again = await signedIn(old);
    assert.notStrictEqual(again.auth.core_username, 'alice', 'reconnects as a guest');
    again.ws.close();
    const fresh = await signedIn(tokenFor(alice, 0));
    assert.strictEqual(fresh.auth.core_username, 'alice', 'a token issued after the cutoff works');
    const ev = event(alice.subject_id, Date.now() - 120000, 'password_changed');
    assert.strictEqual((await h.eventsConsumer.apply(ev)).outcome, 'unchanged', 'an older cutoff never moves it back');
    assert.strictEqual((await h.eventsConsumer.apply(ev)).duplicate, true);
    assert.strictEqual(fresh.ws.readyState, 1);
    fresh.ws.close();
});

t('bots on an API token and events from anyone but Network are left alone', async () => {
    const b = await signedIn(bot.token);
    assert.strictEqual(b.auth.core_username, 'helperbot');
    assert.strictEqual((await h.eventsConsumer.apply(event(alice.subject_id, Date.now() + 1000))).outcome, 'revoked');
    await new Promise((r) => setTimeout(r, 200));
    assert.strictEqual(b.ws.readyState, 1, 'API-token socket stays');
    b.ws.close();
    const forged = { ...event(bob.subject_id, Date.now()), source: 'live' };
    assert.strictEqual((await h.eventsConsumer.apply(forged)).outcome, 'ignored:source');
    const bad = event(bob.subject_id, Date.now()); bad.payload.valid_after = 'soon';
    assert.strictEqual((await h.eventsConsumer.apply(bad)).outcome, 'ignored:payload');
});

t('two cutoffs at once: the later one holds, and only the call that moved it says so', async () => {
    const revocations = require('../server/auth/revocations');
    const carol = h.addUser('carol', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(carol.id));
    const t1 = Date.now() - 600000;   // a password reset
    const t2 = Date.now() - 60000;    // staff end all sessions
    await revocations.cutoffFor(carol.subject_id);   // known, so both deliveries read the same old cutoff
    const [later, earlier] = await Promise.all([revocations.record(carol.subject_id, t2, 'staff'), revocations.record(carol.subject_id, t1, 'password_reset')]);
    assert.deepStrictEqual([later, earlier], [true, false], 'the earlier cutoff changed nothing');
    assert.strictEqual(await revocations.cutoffFor(carol.subject_id), t2);
    const between = tokenFor(carol, -300);   // issued after t1, before t2
    assert.strictEqual((await h.http('GET', '/api/chat/search?q=x', { token: between })).status, 401, 'a token from before the later cutoff stays refused');
    assert.strictEqual(Number((await h.db.get('SELECT valid_after_ms FROM token_revocations WHERE subject_id = ?', [carol.subject_id])).valid_after_ms), t2);
    assert.notStrictEqual((await h.http('GET', '/api/chat/search?q=x', { token: tokenFor(carol, 0) })).status, 401, 'a newer token works');
});

t('the cache emptied while a cutoff is stored: a read that refills the older one does not win over the write', async () => {
    const revocations = require('../server/auth/revocations');
    const db = require('../server/db/database');
    const dave = h.addUser('dave', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(dave.id));
    const t1 = Date.now() - 600000;
    const t2 = Date.now() - 60000;
    assert.strictEqual(await revocations.record(dave.subject_id, t1, 'password_reset'), true);
    const realRun = db.run;
    let raced = 0;
    // While the later cutoff is being written: the cache is emptied (it grew past its bound) and a sign-in check reads
    // the row before the write lands, so it refills the older cutoff.
    db.run = async (sql, params, ...rest) => {
        if (/INSERT INTO token_revocations/.test(sql) && params && params[0] === dave.subject_id && !raced++) {
            revocations._reset();
            assert.strictEqual(await revocations.cutoffFor(dave.subject_id), t1, 'the read went in before the write');
        }
        return realRun(sql, params, ...rest);
    };
    try { assert.strictEqual(await revocations.record(dave.subject_id, t2, 'staff'), true); }
    finally { db.run = realRun; }
    assert.strictEqual(raced, 1);
    assert.strictEqual(await revocations.cutoffFor(dave.subject_id), t2, 'the stored cutoff holds');
    const between = tokenFor(dave, -300);   // issued after t1, before t2
    assert.strictEqual((await h.http('GET', '/api/chat/search?q=x', { token: between })).status, 401, 'a token from before the later cutoff is refused');
    assert.notStrictEqual((await h.http('GET', '/api/chat/search?q=x', { token: tokenFor(dave, 0) })).status, 401, 'a newer token works');
});

t.run(async () => { if (h && h.close) await h.close(); });
