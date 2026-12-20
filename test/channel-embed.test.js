'use strict';
/**
 * The embeddable channel chat page (M8-PIPCHAT): GET /embed/channel/:username is the shared mini-player's chat
 * room. It renders the channel's own room (the one Live's client joins on /ws/chat by streamer id), framed only
 * by OpenVibe sites, read-only signed out, and the same room accepts a socket join by channel name.
 */
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { suite, boot } = require('./helpers');

const t = suite('channel embed');
let h, alice, them;

const cookie = (u) => ({ headers: { cookie: `ov_token=${u.token}` } });
const req = (method, path, o = {}) => h.http(method, path, { token: (o.headers && (o.headers.cookie || '').match(/ov_token=([^;]+)/)?.[1]) || null, body: o.body, headers: o.headers });

t('boot', async () => {
    h = await boot();
    alice = h.addUser('alice', { subject: ids.newId('user') });
    them = h.addUser('channelstar', { display_name: 'Channel Star', subject: ids.newId('user') });
    for (const u of [alice, them]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
    await h.db.run(
        "INSERT INTO chat_messages (user_id, username, subject_id, message, message_type, channel_user_id, is_global) VALUES (?, ?, ?, ?, 'chat', ?, 0)",
        [alice.id, alice.username, alice.subject_id, 'hello channel room', them.id]);
});

t('an unknown channel is a 404, a known one renders its room', async () => {
    const missing = await req('GET', '/embed/channel/no-such-channel', cookie(alice));
    assert.strictEqual(missing.status, 404, 'unknown username answers 404');
    assert.ok(!missing.text.includes('oc-channel-feed'), 'no room is rendered for a stranger');

    const page = await req('GET', '/embed/channel/channelstar', cookie(alice));
    assert.strictEqual(page.status, 200);
    assert.ok(page.text.includes('Channel Star'), 'the header names the channel');
    assert.ok(page.text.includes('hello channel room'), 'the room history is on the page');
    assert.ok(page.text.includes('id="oc-compose"'), 'a signed-in viewer gets the shared composer');
});

t('signed out it is read-only, and framed only by the signing OpenVibe site', async () => {
    const anon = await req('GET', '/embed/channel/channelstar');
    assert.strictEqual(anon.status, 200);
    assert.ok(anon.text.includes('hello channel room'), 'a signed-out viewer still reads the room');
    assert.ok(!anon.text.includes('id="oc-compose"'), 'no composer when signed out');
    assert.ok(/sign in/i.test(anon.text), 'the read-only state says to sign in');

    const embedded = await req('GET', '/embed/channel/channelstar', { headers: { cookie: `ov_token=${alice.token}; ov_embed=${encodeURIComponent('https://openvibe.video')}` } });
    assert.strictEqual(embedded.status, 200);
    const csp = embedded.headers.get('content-security-policy') || '';
    assert.ok(csp.includes('frame-ancestors') && csp.includes('https://openvibe.video'), `frame-ancestors names the signing site (${csp.slice(0, 160)})`);
    assert.ok(!/(^|[;\s])\*(?=[;\s]|$)/.test(csp), 'frame-ancestors is never *');
});

t('the same room takes a socket join by channel name and carries the message', async () => {
    const ws = await h.ws({ token: alice.token });
    try {
        ws.send(JSON.stringify({ type: 'join', channel: 'channelstar' }));
        const auth = await ws.next((m) => m.type === 'auth');
        assert.strictEqual(auth.authenticated, true, 'the embed token signs the socket in');
        ws.send(JSON.stringify({ type: 'chat', message: 'via socket room' }));
        const got = await ws.next((m) => m.type === 'chat' && m.message === 'via socket room');
        assert.strictEqual(Number(got.channel_user_id), them.id, 'the message lands in the channel room');
    } finally { ws.close(); }
    const page = await req('GET', '/embed/channel/channelstar', cookie(alice));
    assert.ok(page.text.includes('via socket room'), 'and the page history shows it');
});

t.run(async () => { if (h && h.close) await h.close(); });
