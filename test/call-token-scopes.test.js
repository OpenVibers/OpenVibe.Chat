'use strict';
/**
 * An hbt_ API token on /ws/call does what its scopes say, as on /ws/chat (auth.js apiTokenSocketCheck): `read` or
 * `chat` joins a call and sees who is in it; signalling, mute/camera/speaking and the moderation steps need `chat`,
 * asked again before each one, so a token narrowed or revoked while in a call stops at its next message. A token with
 * neither (`control`) is refused at connect and at auth-update. People with a session, and channel owners whose token
 * has `chat`, are unchanged.
 */
const assert = require('assert');
const WebSocket = require('ws');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('call token scopes');
let h, callServer;
let person, other, reader, control, chatter, narrowed, revoked;
let ip = 40;
const nextIp = () => `203.0.113.${++ip}`;

function callWs({ channelId, token = null, onOpen = null }) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${h.port}/ws/call?channelId=${encodeURIComponent(channelId)}`, {
            headers: { 'cf-connecting-ip': nextIp(), origin: 'https://openvibe.live', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        });
        const all = [];
        const waiters = [];
        ws.on('message', (d) => {
            let m; try { m = JSON.parse(d.toString()); } catch { return; }
            all.push(m);
            for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); clearTimeout(w.timer); w.resolve(m); }
        });
        ws.all = all;
        ws.next = (pred, ms = 3000) => {
            const hit = all.find((m) => pred(m) && !m.__taken);
            if (hit) { hit.__taken = true; return Promise.resolve(hit); }
            return new Promise((res, rej) => {
                const w = { pred: (m) => { if (pred(m)) { m.__taken = true; return true; } return false; }, resolve: res };
                w.timer = setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); rej(new Error(`timed out (got: ${JSON.stringify(all.map((x) => [x.type, x.message]).slice(-12))})`)); }, ms);
                waiters.push(w);
            });
        };
        ws.none = async (pred, ms = 300) => { await new Promise((r) => setTimeout(r, ms)); return !all.some(pred); };
        ws.sendJson = (o) => ws.send(JSON.stringify(o));
        ws.closeCode = new Promise((r) => ws.on('close', (code) => r(code)));
        ws.on('open', () => { if (onOpen) onOpen(ws); resolve(ws); });
        ws.on('error', reject);
    });
}
async function join(opts) {
    const ws = await callWs(opts);
    const m = await ws.next((x) => x.type === 'welcome' || x.type === 'error');
    ws.welcome = m.type === 'welcome' ? m : null;
    ws.error = m.type === 'error' ? m : null;
    return ws;
}
const bye = async (...sockets) => {
    for (const ws of sockets) if (ws && ws.readyState === WebSocket.OPEN) { ws.close(); await ws.closeCode; }
    await h.sleep(30);
};
const within = (p, ms = 2000) => Promise.race([p, new Promise((r) => setTimeout(() => r('open'), ms))]);
const candidate = { candidate: 'candidate:1 1 udp 1677734911 198.51.100.3 54321 typ relay', sdpMid: '0', sdpMLineIndex: 0 };
const offer = { type: 'offer', sdp: 'v=0\r\no=- 1 2 IN IP4 192.0.2.8\r\n' };
const SEND_REFUSAL = 'This API token cannot take part in calls. It needs the chat scope.';
const READ_REFUSAL = 'This API token cannot join calls. It needs the read or chat scope.';

t('boot', async () => {
    h = await boot({ env: { CHAT_CALLS: '1' } });
    callServer = require('../server/calls/call-server');
    person = h.addUser('callperson', { subject: ids.newId('user') });
    other = h.addUser('callother', { subject: ids.newId('user') });
    reader = h.addUser('callreader', { subject: ids.newId('user'), apiScopes: ['read'] });
    control = h.addUser('callcontrol', { subject: ids.newId('user'), apiScopes: ['control'] });
    chatter = h.addUser('callchatter', { subject: ids.newId('user'), apiScopes: ['chat'] });
    narrowed = h.addUser('callnarrow', { subject: ids.newId('user'), apiScopes: ['chat', 'read'] });
    revoked = h.addUser('callgone', { subject: ids.newId('user'), apiScopes: ['chat', 'read'] });
    for (const u of [person, other, reader, control, chatter, narrowed, revoked]) await h.ctx.upsertUser(h.live.users.get(u.id));
});

t('a token with neither read nor chat is refused at connect and at auth-update', async () => {
    const c = await join({ channelId: 'public', token: control.token });
    assert.ok(!c.welcome, 'no seat');
    assert.deepStrictEqual([c.error.code, c.error.message, c.error.for], ['token.scope', READ_REFUSAL, 'connect']);
    assert.strictEqual(await within(c.closeCode), 4003);

    const a = await callWs({ channelId: 'public', onOpen: (ws) => ws.sendJson({ type: 'auth-update', token: control.token }) });
    const err = await a.next((m) => m.type === 'error');
    assert.deepStrictEqual([err.code, err.message], ['token.scope', READ_REFUSAL]);
    assert.ok(['connect', 'auth-update'].includes(err.for));
    assert.strictEqual(await within(a.closeCode), 4003);
    assert.ok(!a.all.some((m) => m.type === 'self-updated' && m.participant && m.participant.username === 'callcontrol'));
});

t('a read-only token joins and receives, and cannot signal, mute or speak', async () => {
    const p = await join({ channelId: 'public', token: person.token });
    const r = await join({ channelId: 'public', token: reader.token });
    assert.ok(r.welcome, 'read joins');
    await p.next((m) => m.type === 'peer-joined' && m.peerId === r.welcome.peerId);

    // A person with a session signals as before, and the reader receives it.
    p.sendJson({ type: 'offer', targetPeerId: r.welcome.peerId, sdp: offer });
    await r.next((m) => m.type === 'offer' && m.fromPeerId === p.welcome.peerId);

    r.sendJson({ type: 'offer', targetPeerId: p.welcome.peerId, sdp: offer });
    const e1 = await r.next((m) => m.type === 'error' && m.for === 'offer');
    assert.deepStrictEqual([e1.code, e1.message], ['token.scope', SEND_REFUSAL]);
    r.sendJson({ type: 'ice-candidate', targetPeerId: p.welcome.peerId, candidate });
    assert.strictEqual((await r.next((m) => m.type === 'error' && m.for === 'ice-candidate')).code, 'token.scope');
    r.sendJson({ type: 'mute', muted: true });
    assert.strictEqual((await r.next((m) => m.type === 'error' && m.for === 'mute')).code, 'token.scope');
    r.sendJson({ type: 'speaking', speaking: true });
    assert.strictEqual((await r.next((m) => m.type === 'error' && m.for === 'speaking')).code, 'token.scope');
    assert.ok(await p.none((m) => (m.fromPeerId === r.welcome.peerId) || (m.peerId === r.welcome.peerId && /^peer-(muted|speaking)$/.test(m.type))), 'nothing of the reader reaches the person');
    assert.strictEqual(r.readyState, WebSocket.OPEN, 'a token that may read stays in');
    await bye(p, r);
});

t('moderation: a read-only owner cannot kick or end; a chat-token owner and a session owner can', async () => {
    const own = callServer.createChannel({ name: 'Reader room', mode: 'mic', createdBy: reader.id });
    const r = await join({ channelId: own.id, token: reader.token });
    const o = await join({ channelId: own.id, token: other.token });
    assert.ok(r.welcome && o.welcome);
    assert.strictEqual(r.welcome.canModerate, true, 'it is their channel');
    r.sendJson({ type: 'kick', targetPeerId: o.welcome.peerId });
    assert.strictEqual((await r.next((m) => m.type === 'error' && m.for === 'kick')).code, 'token.scope');
    r.sendJson({ type: 'ban', targetPeerId: o.welcome.peerId });
    assert.strictEqual((await r.next((m) => m.type === 'error' && m.for === 'ban')).code, 'token.scope');
    r.sendJson({ type: 'end-call' });
    assert.strictEqual((await r.next((m) => m.type === 'error' && m.for === 'end-call')).code, 'token.scope');
    assert.ok(await o.none((m) => m.type === 'kicked' || m.type === 'banned' || m.type === 'call-ended'), 'the other person stays');
    assert.ok(callServer.channels.has(own.id), 'the channel is still there');
    assert.deepStrictEqual(callServer.getCallBans(own.id), []);
    await bye(r, o);

    const theirs = callServer.createChannel({ name: 'Bot room', mode: 'mic', createdBy: chatter.id });
    const c = await join({ channelId: theirs.id, token: chatter.token });
    const p = await join({ channelId: theirs.id, token: person.token });
    c.sendJson({ type: 'offer', targetPeerId: p.welcome.peerId, sdp: offer });
    await p.next((m) => m.type === 'offer' && m.fromPeerId === c.welcome.peerId);
    c.sendJson({ type: 'kick', targetPeerId: p.welcome.peerId });
    await p.next((m) => m.type === 'kicked');
    assert.ok(!c.all.some((m) => m.type === 'error'));
    await bye(c, p);

    const mine = callServer.createChannel({ name: 'Person room', mode: 'mic', createdBy: person.id });
    const q = await join({ channelId: mine.id, token: person.token });
    const k = await join({ channelId: mine.id, token: chatter.token });
    q.sendJson({ type: 'kick', targetPeerId: k.welcome.peerId });
    await k.next((m) => m.type === 'kicked');
    await bye(q, k);
});

t('a token narrowed or revoked while in a call stops at its next message', async () => {
    const realNow = Date.now;
    for (const [u, take] of [[narrowed, () => { h.live.tokens.get(narrowed.token).apiScopes = ['read']; }], [revoked, () => h.live.tokens.delete(revoked.token)]]) {
        const p = await join({ channelId: 'public', token: person.token });
        const ws = await join({ channelId: 'public', token: u.token });
        ws.sendJson({ type: 'ice-candidate', targetPeerId: p.welcome.peerId, candidate });
        await p.next((m) => m.type === 'ice-candidate' && m.fromPeerId === ws.welcome.peerId);
        take();
        // Live's answer is kept for at most a minute (live-context TTL.auth): move the clock past it.
        Date.now = () => realNow() + 61_000;
        try {
            ws.sendJson({ type: 'ice-candidate', targetPeerId: p.welcome.peerId, candidate });
            const err = await ws.next((m) => m.type === 'error' && m.for === 'ice-candidate');
            assert.strictEqual(err.code, u === revoked ? 'token.invalid' : 'token.scope');
            if (u === revoked) assert.strictEqual(await within(ws.closeCode), 4003, 'a token that reads nothing more is out');
        } finally { Date.now = realNow; }
        assert.ok(await p.none((m) => m.type === 'ice-candidate' && m.fromPeerId === ws.welcome.peerId && !m.__taken), 'nothing after the scope went');
        if (u === narrowed) assert.strictEqual(ws.readyState, WebSocket.OPEN, 'one cut down to read stays in and listens');
        await bye(p, ws);
    }
});

for (const step of ['kick', 'ban']) t(`a bot ${step === 'ban' ? 'bann' : step}ed while its offer waits on Live does not reach anyone after`, async () => {
    const ctx = require('../server/live-context');
    const owner = h.addUser(`callwait${step}`, { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(owner.id));
    const ch = callServer.createChannel({ name: `Wait ${step}`, mode: 'mic', createdBy: owner.id });
    const own = await join({ channelId: ch.id, token: owner.token });
    const o = await join({ channelId: ch.id, token: other.token });
    const b = await join({ channelId: ch.id, token: chatter.token });
    assert.ok(own.welcome && o.welcome && b.welcome);
    const real = ctx.authenticate;
    let release, held = null;
    ctx.authenticate = async (tok) => {
        if (tok === chatter.token && !held) await new Promise((r) => { held = true; release = r; });
        return real(tok);
    };
    try {
        b.sendJson({ type: 'offer', targetPeerId: o.welcome.peerId, sdp: offer });
        for (let i = 0; !held && i < 1000; i++) await new Promise((r) => setImmediate(r));
        assert.ok(held, 'the bot\'s token check is waiting on Live');
        own.sendJson({ type: step, targetPeerId: b.welcome.peerId });
        await o.next((m) => m.type === 'peer-left' && m.peerId === b.welcome.peerId);
        release();
        assert.ok(await o.none((m) => m.type === 'offer' && m.fromPeerId === b.welcome.peerId), `nothing of a ${step === 'ban' ? 'bann' : step}ed bot reaches the call`);
    } finally { ctx.authenticate = real; }
    await bye(own, o, b);
});
