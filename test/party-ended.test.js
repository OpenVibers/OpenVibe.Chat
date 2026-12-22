'use strict';
/**
 * An ended party stays ended when its address is opened again (walk 12-08, the config agent's recheck: End wrote
 * ended_at, yet the old address still showed the waiting screen and live controls).
 *
 *   - the room's socket refuses the remote and the clock once the host has ended it (party.ended), so a page left
 *     open, or an old one, cannot move it;
 *   - the page itself, run on the real shell Chat serves: before the end it opens the socket and offers the remote,
 *     the reactions, Invite and a chat box; after it, the stage says the party has ended, and none of those are drawn
 *     (no socket, no End, no "Waiting for ... to press play"), while its chat is read once from the history.
 *
 *   node test/party-ended.test.js
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('party ended');
const PARTY_JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'party.js'), 'utf8');
const MEDIA_URL = 'https://openvibe.media/vod/friday.webm';
let h, ann, bob, slug, key;
const api = (method, p, u, body) => h.http(method, `/api/chat${p}`, { token: u && u.token, body });

function page(p, u) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: h.port, path: p, method: 'GET', headers: { host: 'openvibe.party', cookie: `ov_token=${u.token}` } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => resolve({ status: res.statusCode, text }));
        });
        req.on('error', reject);
        req.end();
    });
}

/** Run party.js on the page's own HTML, signed in, and report what it drew and what it reached for. */
function run(html) {
    const { window, document } = parseHTML(html);
    // linkedom draws <audio>/<video> without a media engine: give them a silent one.
    for (const tag of ['audio', 'video']) {
        const proto = Object.getPrototypeOf(document.createElement(tag));
        if (typeof proto.pause !== 'function') proto.pause = function () {};
        if (typeof proto.play !== 'function') proto.play = function () { return Promise.resolve(); };
    }
    Object.defineProperty(document, 'cookie', { configurable: true, get: () => 'ov_token=signed-in' });
    const sockets = [], fetched = [];
    function WebSocket(url) { sockets.push(url); this.readyState = 0; this.send = () => {}; this.close = () => {}; }
    const store = {};
    const ctx = vm.createContext({
        window, document, console, URL, URLSearchParams, WebSocket,
        navigator: { userAgent: 'node' },
        location: { protocol: 'https:', host: 'openvibe.party', pathname: `/p/${slug}`, search: '', href: `https://openvibe.party/p/${slug}` },
        localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
        fetch: (url) => { fetched.push(String(url)); return new Promise(() => {}); },
        setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    });
    ctx.window.WebSocket = WebSocket;
    vm.runInContext(PARTY_JS, ctx);
    const q = (s) => document.querySelector(s);
    const veil = q('.pt-veil');
    return {
        sockets, fetched,
        veil: veil && !veil.hidden ? veil.textContent : '',
        end: !!q('.pt-end'), leave: !!q('.pt-leave'), invite: !!q('.pt-invite'), react: !!q('.pt-react-btn'),
        remote: !!q('.pt-bar [data-party-remote]'), say: !!q('.pt-say'), music: !!q('[data-party-music]'),
        thread: !!q('.pt-thread'),
    };
}

t('boot', async () => {
    h = await boot({ env: { CHAT_PARTY_URL: 'https://openvibe.party', CHAT_PARTY_OAUTH_REDIRECT_URI: 'https://openvibe.party/auth/callback',
        CHAT_PARTY_CONNECT_SECRET: 'party-test-shared-secret-01234567890123456789' } });
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    for (const u of [ann, bob]) await h.ctx.upsertUser(h.live.users.get(u.id));
    const made = await api('POST', '/parties', ann, { media: MEDIA_URL, title: 'Friday film' });
    assert.strictEqual(made.status, 201, made.text);
    slug = made.body.party.id; key = made.body.join_secret;
    assert.strictEqual((await api('POST', `/rooms/${slug}/party/join`, bob, { k: key })).status, 200);
});

t('a live party\'s page joins the room and offers its controls', async () => {
    const live = await page(`/p/${slug}`, ann);
    assert.strictEqual(live.status, 200);
    const seen = run(live.text);
    assert.strictEqual(seen.sockets.length, 1, 'the room socket opens');
    assert.ok(seen.end && seen.leave && seen.invite && seen.react && seen.say, JSON.stringify(seen));
    assert.ok(seen.remote, 'the remote sits under the picture');
    assert.ok(!/ended/i.test(seen.veil), seen.veil);
});

t('after End the socket refuses the remote and the clock', async () => {
    const annWs = await h.ws({ token: ann.token });
    const bobWs = await h.ws({ token: bob.token });
    annWs.sendJson({ type: 'join_room', room: slug }); await annWs.next((m) => m.type === 'room_joined');
    bobWs.sendJson({ type: 'join_room', room: slug }); await bobWs.next((m) => m.type === 'room_joined');
    annWs.sendJson({ type: 'lease.take' });
    await annWs.next((m) => m.type === 'lease' && m.state.holder.subject === ann.subject_id);

    const end = await api('POST', `/rooms/${slug}/party/end`, ann, {});
    assert.strictEqual(end.status, 200, end.text);

    annWs.sendJson({ type: 'sync', media: MEDIA_URL, position_ms: 5000, rate: 1, paused: false });
    assert.strictEqual((await annWs.next((m) => m.type === 'sync_error')).code, 'party.ended', 'the holder cannot move an ended party');
    annWs.sendJson({ type: 'lease.take' });
    assert.strictEqual((await annWs.next((m) => m.type === 'lease_error')).code, 'party.ended', 'nor take the remote');
    bobWs.sendJson({ type: 'lease.request' });
    assert.strictEqual((await bobWs.next((m) => m.type === 'lease_error')).code, 'party.ended', 'nor can a member ask for it');
    annWs.close(); bobWs.close();
});

t('reopening an ended party\'s address shows it ended: no waiting room, no socket, no End', async () => {
    for (const who of [ann, bob]) {
        const after = await page(`/p/${slug}`, who);
        assert.strictEqual(after.status, 200, 'the page and its chat stay');
        const seen = run(after.text);
        assert.strictEqual(seen.veil, 'This party has ended.', `the stage says so (${seen.veil})`);
        assert.deepStrictEqual(seen.sockets, [], 'no room socket for an ended party');
        assert.ok(!seen.end, 'no End on an ended party');
        assert.ok(!seen.invite && !seen.react && !seen.remote && !seen.say && !seen.music, JSON.stringify(seen));
        assert.ok(seen.leave, 'Leave still goes home');
        assert.ok(seen.thread, 'the chat stays to read');
        assert.ok(seen.fetched.some((u) => u === `/api/chat/rooms/${slug}/messages`), `its history is read once (${seen.fetched})`);
        assert.ok(!seen.fetched.some((u) => /\/party\/invite|radio\/tracks/.test(u)), `nothing that only works in a live party (${seen.fetched})`);
    }
});

t('close', async () => { await h.close(); });
