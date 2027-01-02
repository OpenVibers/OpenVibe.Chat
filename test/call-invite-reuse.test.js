'use strict';
/**
 * Calls (server/calls/routes.js call-user, call-server.js): the caller's private call is used again
 * for their next ring, and the people asked before stay invited only while they are still asked in.
 * Bob declines Ana's ring, Ana then calls Carol on the same call: Bob no longer sees it, his socket is
 * refused, his late answer finds no invite; a missed ring and an answered call that ended are the
 * same; a ring still open, and someone in the call, keep their place; two rings at once both stand;
 * a join that passed its first check while the invite ended is refused before it takes a seat.
 * A decline ends that invite at once, before any next ring (busy and no answer wait for it).
 */
const assert = require('assert');
const WebSocket = require('ws');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('call-invite-reuse');
let h, callServer, lifecycle;
let ana, bob, carol, dan, eve, fay, gus, ivy;

function callWs({ channelId, token, ip }) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${h.port}/ws/call?channelId=${encodeURIComponent(channelId)}`, { headers: { 'cf-connecting-ip': ip, origin: 'https://openvibe.live', authorization: `Bearer ${token}` } });
        const all = [];
        let wake = null;
        ws.on('message', (d) => { try { all.push(JSON.parse(d.toString())); } catch { return; } if (wake) wake(); });
        ws.first = (pred, ms = 3000) => new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error(`timed out (got ${JSON.stringify(all.map((m) => m.type))})`)), ms);
            const look = () => { const m = all.find(pred); if (m) { clearTimeout(timer); wake = null; res(m); } };
            wake = look; look();
        });
        ws.closed = new Promise((r) => ws.on('close', () => r(true)));
        ws.on('open', () => resolve(ws));
        ws.on('error', reject);
        ws.on('unexpected-response', (req, res) => reject(new Error(`upgrade refused ${res.statusCode}`)));
    });
}
/** Join a call: the socket, with ws.welcome or ws.error. */
async function join(user, channelId, ip) {
    const ws = await callWs({ channelId, token: user.token, ip });
    const m = await ws.first((x) => x.type === 'welcome' || x.type === 'error');
    ws.welcome = m.type === 'welcome' ? m : null;
    ws.error = m.type === 'error' ? m.message : null;
    return ws;
}
const bye = async (...sockets) => { for (const ws of sockets) if (ws && ws.readyState === WebSocket.OPEN) { ws.close(); await ws.closed; } await h.sleep(50); };
const api = (method, path, u, body) => h.http(method, `/api/streams${path}`, { token: u && u.token, body });
const ring = (from, to) => api('POST', '/voice-channels/call-user', from, { user_id: to.id });
const answer = (who, caller, channelId, status) => api('POST', '/voice-channels/call-user/respond', who, { caller_user_id: caller.id, channel_id: channelId, status });
const viewer = async (u) => await h.ctx.getUserById(u.id);

t('boot (CHAT_CALLS=1, a ring that does not time out during the test)', async () => {
    h = await boot({ env: { CHAT_CALLS: '1', CALL_RING_TIMEOUT_MS: '60000' } });
    callServer = require('../server/calls/call-server');
    lifecycle = require('../server/calls/lifecycle');
    ana = h.addUser('ana', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    carol = h.addUser('carol', { subject: ids.newId('user') });
    dan = h.addUser('dan', { subject: ids.newId('user') });
    eve = h.addUser('eve', { subject: ids.newId('user') });
    fay = h.addUser('fay', { subject: ids.newId('user') });
    gus = h.addUser('gus', { subject: ids.newId('user') });
    ivy = h.addUser('ivy', { subject: ids.newId('user') });
    for (const u of [ana, bob, carol, dan, eve, fay, gus, ivy]) await h.ctx.upsertUser(h.live.users.get(u.id));
    await h.ctx.sync();
});

t('Bob declines Ana; Ana calls Carol on the same call: Bob no longer sees it or gets in, Carol does', async () => {
    let r = await ring(ana, bob);
    assert.strictEqual(r.status, 200, r.text);
    const id = r.body.channel.id;
    assert.ok(await callServer.getChannel(id, await viewer(bob)), 'Bob is asked in while it rings');
    assert.deepStrictEqual((await answer(bob, ana, id, 'declined')).body, { ok: true });

    r = await ring(ana, carol);
    assert.deepStrictEqual([r.status, r.body.reusedChannel, r.body.channel.id], [200, true, id], 'the same private call');
    assert.strictEqual(await callServer.getChannel(id, await viewer(bob)), null, 'Bob does not see the call with Carol');
    assert.strictEqual((await api('GET', `/voice-channels/${id}`, bob)).status, 404);
    assert.ok(!(await api('GET', '/voice-channels', bob)).body.channels.some((c) => c.id === id), 'nor in his list');
    const b = await join(bob, id, '198.51.100.1');
    assert.strictEqual(b.error, 'This is a private call');
    assert.strictEqual((await answer(bob, ana, id, 'accepted')).status, 403, 'a late answer finds no invite');

    assert.ok(await callServer.getChannel(id, await viewer(carol)), 'Carol sees it');
    const a = await join(ana, id, '198.51.100.2');
    const c = await join(carol, id, '198.51.100.3');
    assert.ok(a.welcome && c.welcome, `${a.error} ${c.error}`);
    await bye(a, b, c);
});

t('a missed ring and an answered call that ended no longer let anyone in; an open ring does', async () => {
    let r = await ring(dan, eve);
    const id = r.body.channel.id;
    await answer(eve, dan, id, 'accepted');
    const d = await join(dan, id, '198.51.100.10');
    const e = await join(eve, id, '198.51.100.11');
    assert.ok(d.welcome && e.welcome);
    await bye(d, e); // the call ends: nobody is in it

    r = await ring(dan, fay);
    assert.strictEqual(r.body.channel.id, id);
    await answer(fay, dan, id, 'no-answer');
    r = await ring(dan, gus); // gus's ring stays open
    assert.strictEqual(await callServer.getChannel(id, await viewer(eve)), null, 'the call Eve was in has ended');
    assert.strictEqual(await callServer.getChannel(id, await viewer(fay)), null, 'Fay missed hers');
    assert.ok(callServer.hasInvite(id, gus.id));

    r = await ring(dan, ivy);
    assert.strictEqual(r.status, 200, r.text);
    assert.ok(callServer.hasInvite(id, gus.id) && callServer.hasInvite(id, ivy.id), 'a ring still open keeps its place');
    const g = await join(gus, id, '198.51.100.12');
    assert.ok(g.welcome, g.error);
    assert.strictEqual((await join(eve, id, '198.51.100.13')).error, 'This is a private call');
    assert.strictEqual((await join(fay, id, '198.51.100.14')).error, 'This is a private call');
    await bye(g);
});

t('a decline while the caller is in the call also ends that invite; the person in the call keeps theirs', async () => {
    let r = await ring(eve, ana);
    const id = r.body.channel.id;
    await answer(ana, eve, id, 'accepted');
    const e = await join(eve, id, '198.51.100.20');
    const a = await join(ana, id, '198.51.100.21');
    r = await ring(eve, bob);
    await answer(bob, eve, id, 'declined');
    r = await ring(eve, carol);
    assert.strictEqual(r.body.channel.id, id);
    assert.strictEqual(await callServer.getChannel(id, await viewer(bob)), null, 'Bob declined');
    assert.ok(callServer.hasInvite(id, ana.id), 'Ana is in the call and stays invited');
    assert.ok(callServer.hasInvite(id, carol.id));
    await bye(e, a);
});

t('two rings at once on the same call both stand', async () => {
    let r = await ring(fay, ana);
    const id = r.body.channel.id;
    await answer(ana, fay, id, 'declined');
    // Hold the first ring's look at who is still asked, so the second one sets up its invite meanwhile.
    const stillAsked = lifecycle.stillAsked;
    let first = true;
    lifecycle.stillAsked = async (...args) => { const out = await stillAsked(...args); if (first) { first = false; await h.sleep(250); } return out; };
    try {
        const [x, y] = await Promise.all([ring(fay, bob), (async () => { await h.sleep(30); return await ring(fay, carol); })()]);
        assert.deepStrictEqual([x.status, y.status], [200, 200]);
    } finally { lifecycle.stillAsked = stillAsked; }
    assert.ok(callServer.hasInvite(id, bob.id) && callServer.hasInvite(id, carol.id), 'neither ring dropped the other');
    assert.ok(!callServer.hasInvite(id, ana.id), 'Ana declined');
});

t('a join that passed its first check is refused if the invite ended before it took a seat', async () => {
    let r = await ring(gus, ana);
    const id = r.body.channel.id;
    await answer(ana, gus, id, 'no-answer'); // a missed ring keeps its invite until the next ring
    const canModerate = callServer._canModerate;
    let entered;
    const paused = new Promise((res) => { entered = res; });
    callServer._canModerate = async (...args) => { if (args[1] === id) { entered(); await h.sleep(300); } return canModerate.apply(callServer, args); };
    let a;
    try {
        const joining = join(ana, id, '198.51.100.30');
        await paused; // admitted: the invite was still there
        r = await ring(gus, bob);
        assert.strictEqual(r.body.channel.id, id);
        assert.ok(!callServer.hasInvite(id, ana.id));
        a = await joining;
    } finally { callServer._canModerate = canModerate; }
    assert.strictEqual(a.error, 'This is a private call');
    assert.ok(!(callServer.rooms.get(id) || new Map()).size, 'no seat was taken');
    await bye(a);
});

t('a retried answer names its ring and never ends a newer one on the same channel', async () => {
    const first = await ring(ivy, bob);
    const channelId = first.body.channel.id;
    const current = () => h.db.get('SELECT id, state FROM calls WHERE channel_id = ? AND target_user_id = ? ORDER BY id DESC LIMIT 1', [channelId, bob.id]);
    const respond = (ring_id, status) => api('POST', '/voice-channels/call-user/respond', bob,
        { caller_user_id: ivy.id, channel_id: channelId, ring_id, status });
    const a = await current();
    assert.strictEqual((await respond(a.id, 'declined')).status, 200);
    assert.strictEqual((await ring(ivy, bob)).body.channel.id, channelId);
    const b = await current();
    assert.notStrictEqual(a.id, b.id);
    for (const status of ['declined', 'accepted', 'no-answer']) {
        assert.strictEqual((await respond(a.id, status)).status, 409);
        assert.deepStrictEqual(await current(), b);
        assert.strictEqual(callServer.hasInvite(channelId, bob.id), true);
    }
    assert.strictEqual((await respond(b.id, 'declined')).status, 200);
    assert.strictEqual((await current()).state, 'declined');
    assert.strictEqual(callServer.hasInvite(channelId, bob.id), false);
});

t('a decline ends the invite at once: no list, no page, no seat, no late yes; the caller can still ring again', async () => {
    let r = await ring(bob, carol);
    const id = r.body.channel.id;
    const b = await join(bob, id, '198.51.100.40'); // Bob waits in his call
    assert.ok(b.welcome, b.error);
    assert.deepStrictEqual((await answer(carol, bob, id, 'declined')).body, { ok: true });
    assert.strictEqual(callServer.hasInvite(id, carol.id), false, 'no next ring needed');
    assert.strictEqual(await callServer.getChannel(id, await viewer(carol)), null);
    assert.strictEqual((await api('GET', `/voice-channels/${id}`, carol)).status, 404);
    assert.ok(!(await api('GET', '/voice-channels', carol)).body.channels.some((c) => c.id === id), 'not in her list');
    assert.strictEqual((await join(carol, id, '198.51.100.41')).error, 'This is a private call');
    assert.strictEqual((await answer(carol, bob, id, 'accepted')).status, 403, 'a late yes finds no invite');

    r = await ring(bob, carol); // Bob rings her again: asked in again
    assert.deepStrictEqual([r.status, r.body.channel.id], [200, id]);
    await answer(carol, bob, id, 'accepted');
    const c = await join(carol, id, '198.51.100.42');
    assert.ok(c.welcome, c.error);
    await bye(b, c);
});

t('busy and no answer keep the invite; a no from someone in the call or whose call goes on keeps it too', async () => {
    let r = await ring(ivy, ana);
    const id = r.body.channel.id;
    await answer(ana, ivy, id, 'busy');
    assert.ok(callServer.hasInvite(id, ana.id), 'busy: she can join once free');
    r = await ring(ivy, dan);
    await answer(dan, ivy, id, 'no-answer');
    assert.ok(callServer.hasInvite(id, dan.id), 'no answer: the missed call can still be joined');

    r = await ring(ivy, eve);
    await answer(eve, ivy, id, 'accepted');
    await answer(eve, ivy, id, 'declined'); // her other tab declines after she said yes
    assert.ok(callServer.hasInvite(id, eve.id), 'her answered call goes on');
    const e = await join(eve, id, '198.51.100.50');
    assert.ok(e.welcome, e.error);
    await answer(eve, ivy, id, 'canceled');
    assert.ok(callServer.hasInvite(id, eve.id), 'she is in the call');
    await bye(e);
});

t('a decline whose ring lookup fails still ends the invite, but not of someone in the call', async () => {
    let r = await ring(carol, gus);
    const id = r.body.channel.id;
    await answer(gus, carol, id, 'accepted');
    const g = await join(gus, id, '198.51.100.55');
    assert.ok(g.welcome, g.error);
    r = await ring(carol, fay);
    const stillAsked = lifecycle.stillAsked;
    lifecycle.stillAsked = async () => { throw new Error('database away'); };
    let f;
    try {
        r = await answer(fay, carol, id, 'declined');
        f = await answer(gus, carol, id, 'declined');
    } finally { lifecycle.stillAsked = stillAsked; }
    assert.deepStrictEqual([r.body, f.body], [{ ok: true }, { ok: true }]);
    assert.strictEqual(callServer.hasInvite(id, fay.id), false, 'a failed lookup is not read as "still asked"');
    assert.ok(callServer.hasInvite(id, gus.id), 'Gus is in the call');
    await bye(g);
});

t('a decline and a new ring to the same person at once: the new ring keeps its invite', async () => {
    let r = await ring(dan, ivy);
    const id = r.body.channel.id;
    // Hold the decline's look at who is still asked, so the caller's next ring comes meanwhile.
    const stillAsked = lifecycle.stillAsked;
    let first = true;
    lifecycle.stillAsked = async (...args) => { const out = await stillAsked(...args); if (first) { first = false; await h.sleep(250); } return out; };
    let no, again;
    try {
        [no, again] = await Promise.all([answer(ivy, dan, id, 'declined'), (async () => { await h.sleep(30); return await ring(dan, ivy); })()]);
    } finally { lifecycle.stillAsked = stillAsked; }
    assert.deepStrictEqual([no.status, again.status, again.body.channel.id], [200, 200, id]);
    assert.ok(callServer.hasInvite(id, ivy.id), 'rung again, she is asked in again');
    assert.ok((await answer(ivy, dan, id, 'accepted')).status === 200);
    const i = await join(ivy, id, '198.51.100.60');
    assert.ok(i.welcome, i.error);
    await bye(i);
});
