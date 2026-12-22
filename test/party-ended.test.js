'use strict';
/**
 * An ended party stays ended when its address is opened again (walk 12-08, the config agent's recheck: End wrote
 * ended_at, yet the old address still showed the waiting screen and live controls).
 *
 *   - the room's socket refuses the remote and the clock once the host has ended it (party.ended), so a page left
 *     open, or an old one, cannot move it;
 *   - the page itself, run on the real shell Chat serves: before the end it opens the socket and offers the remote,
 *     the reactions, Invite and a chat box; after it, the stage says the party has ended, and none of those are drawn
 *     (no socket, no End, no "Waiting for ... to press play"), while its chat is read once from the history;
 *   - review of bfa6bc4c: pages left open when End lands (host, member and guest; Watch, Radio and a shared computer)
 *     become the ended page, by the socket's party_ended or by a guest's poll, and an answer arriving late draws
 *     nothing back; a socket that (re)joins an ended party is told so instead of getting the clock and the remote;
 *     End is terminal: a move still on its way (the clock, the remote, the music, the Radio queue, the agent-stream
 *     position, the chat) loses to it, and End leaves the clock paused with nobody holding the remote.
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
const TRACK_ID = 'rad_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const AUDIO = `https://openvibe.download/api/v1/radio/tracks/${TRACK_ID}/audio`;
const TRACK = { id: TRACK_ID, title: 'Friday Song', artist: 'Ann', source: 'creator', source_url: null,
    licence: 'creator_grant', licence_url: 'https://openvibe.download/radio/licence', ai_made: false, audio_url: AUDIO };
let h, ann, bob, slug, key, radioService;
const api = (method, p, u, body) => h.http(method, `/api/chat${p}`, { token: u && u.token, body });
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };

function page(p, u) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: h.port, path: p, method: 'GET', headers: { host: 'openvibe.party', ...(u ? { cookie: `ov_token=${u.token}` } : {}) } }, (res) => {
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

/**
 * Run party.js on a page and keep it open: its socket, its timers and its fetches are the test's to drive. A fetch
 * waits until the test answers it (answer), which then asks the real server, so an answer can arrive late on purpose.
 */
function open(html, { who = null, search = '', pathSlug } = {}) {
    const { window, document } = parseHTML(html);
    for (const tag of ['audio', 'video']) {
        const proto = Object.getPrototypeOf(document.createElement(tag));
        if (typeof proto.pause !== 'function') proto.pause = function () {};
        if (typeof proto.play !== 'function') proto.play = function () { return Promise.resolve(); };
    }
    Object.defineProperty(document, 'cookie', { configurable: true, get: () => (who ? `ov_token=${who.token}` : '') });
    const sockets = [], calls = [], intervals = [], timeouts = [];
    function WebSocket(url) {
        this.url = url; this.readyState = 0; this.sent = []; this.closed = false;
        this.send = (frame) => { this.sent.push(JSON.parse(frame)); };
        this.close = () => { this.closed = true; this.readyState = 3; };
        sockets.push(this);
    }
    const store = {};
    const where = pathSlug || slug;
    const ctx = vm.createContext({
        window, document, console, URL, URLSearchParams, WebSocket,
        navigator: { userAgent: 'node' },
        location: { protocol: 'https:', host: 'openvibe.party', pathname: `/p/${where}`, search, href: `https://openvibe.party/p/${where}${search}` },
        localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
        fetch: (url, opts) => new Promise((resolve, reject) => { calls.push({ url: String(url), opts: opts || {}, resolve, reject, done: false }); }),
        setTimeout: (fn) => { timeouts.push({ fn, cleared: false }); return timeouts.length; },
        clearTimeout: (id) => { if (timeouts[id - 1]) timeouts[id - 1].cleared = true; },
        setInterval: (fn) => { intervals.push({ fn, cleared: false }); return intervals.length; },
        clearInterval: (id) => { if (intervals[id - 1]) intervals[id - 1].cleared = true; },
    });
    ctx.window.WebSocket = WebSocket;
    vm.runInContext(PARTY_JS, ctx);
    const q = (sel) => document.querySelector(sel);
    const tab = {
        document, sockets, calls, intervals, timeouts, q,
        get socket() { return sockets[sockets.length - 1]; },
        /** The server says something on the room socket. */
        frame(m) { const ws = tab.socket; if (ws && ws.onmessage) ws.onmessage({ data: JSON.stringify(m) }); },
        connect() { const ws = tab.socket; ws.readyState = 1; ws.onopen(); },
        /** Answer the waiting fetches whose URL matches, from the real server, as `who`. */
        async answer(match) {
            for (const c of calls.filter((x) => !x.done && match.test(x.url))) {
                c.done = true;
                const r = await h.http(c.opts.method || 'GET', c.url, { token: who && who.token, body: c.opts.body ? JSON.parse(c.opts.body) : undefined });
                c.resolve({ ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body });
            }
            await flush();
        },
        /** Every poll the page runs, once (a timer firing). */
        async poll() { for (const i of intervals.filter((x) => !x.cleared)) i.fn(); await flush(); },
        /** What a person could still press or start on this page. */
        controls() {
            const player = q('.pt-frame video, .pt-frame audio');
            return {
                end: !!q('.pt-end'), invite: !!q('.pt-invite'), react: !!q('.pt-react-btn'), bar: !!q('.pt-bar'),
                remote: !!q('.pt-remote-btn'), say: !!q('.pt-say'), music: !!q('[data-party-music]'), radio: !!q('.pt-radio'),
                layout: !!q('.pt-desktop-layout'), join: !!q('article.oc-party a[href^="/auth/login"]'), listen: !!q('.pt-veil .pt-join'),
                desktop: !!q('iframe.pt-desktop'), playerControls: !!(player && player.controls), playerSrc: !!(player && player.getAttribute('src')),
            };
        },
        veil() { const v = q('.pt-veil'); return v && !v.hidden ? v.textContent : ''; },
    };
    return tab;
}

const NONE = { end: false, invite: false, react: false, bar: false, remote: false, say: false, music: false, radio: false,
    layout: false, join: false, listen: false, desktop: false, playerControls: false, playerSrc: false };
const endedLine = (kind) => (kind === 'desktop' ? 'This shared computer has stopped.' : 'This party has ended.');

/** A fresh party of a kind, a host of its own (a person may start ten a minute) and bob a member. → { slug, key, host } */
let hosts = 0;
async function party(kind) {
    const host = h.addUser(`host${++hosts}`, { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(host.id));
    const body = kind === 'radio' ? { radio_track_id: TRACK_ID }
        : kind === 'desktop' ? { desktop_hosting: 'link', desktop_node_id: ids.newId('link'), title: 'Shared computer' }
            : { media: MEDIA_URL, title: 'Friday film' };
    const made = await api('POST', '/parties', host, body);
    assert.strictEqual(made.status, 201, made.text);
    const out = { slug: made.body.party.id, key: made.body.join_secret, host };
    assert.strictEqual((await api('POST', `/rooms/${out.slug}/party/join`, bob, { k: out.key })).status, 200);
    return out;
}

t('boot', async () => {
    radioService = http.createServer((req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/api/v1/radio/tracks') return res.end(JSON.stringify({ tracks: [TRACK] }));
        if (req.url === `/api/v1/radio/tracks/${TRACK_ID}`) return res.end(JSON.stringify({ track: TRACK }));
        res.writeHead(404); res.end('{}');
    });
    await new Promise((r) => radioService.listen(0, '127.0.0.1', r));
    process.env.CHAT_RADIO_URL = `http://127.0.0.1:${radioService.address().port}`;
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

t('pages left open when End lands become the ended page: host and member (socket), Watch, Radio, a shared computer', async () => {
    for (const kind of ['media', 'radio', 'desktop']) {
        const p = await party(kind);
        const tabs = [];
        for (const who of [p.host, bob]) {
            const shell = await page(`/p/${p.slug}`, who);
            const tab = open(shell.text, { who, pathSlug: p.slug });
            tab.connect();
            tab.frame({ type: 'room_joined', room: p.slug, kind: 'party', role: who === p.host ? 'owner' : 'member', subject: who.subject_id });
            tab.frame({ type: 'lease', room: p.slug, state: { holder: { kind: 'person', subject: who.subject_id }, watchers: [p.host.subject_id, bob.subject_id], seq: 3 } });
            const live = tab.controls();
            assert.ok(live.remote && live.react && live.say && live.bar, `${kind}: a live tab offers the remote (${JSON.stringify(live)})`);
            if (who === p.host) assert.ok(live.end, `${kind}: the host's other tab offers End`);
            if (kind === 'radio') assert.ok(live.radio, 'a live Radio tab shows its queue');
            if (kind === 'desktop' && who === p.host) assert.ok(live.layout, 'the host can switch the layout');
            tabs.push({ who, tab });
        }
        const end = await api('POST', `/rooms/${p.slug}/party/end`, p.host, {});
        assert.strictEqual(end.status, 200, end.text);
        for (const { who, tab } of tabs) {
            const label = `${kind}/${who.username}`;
            tab.frame({ type: 'party_ended', room: p.slug, ended_at: end.body.party.ended_at });
            assert.strictEqual(tab.veil(), endedLine(kind), `${label}: the stage says so (${tab.veil()})`);
            assert.deepStrictEqual(tab.controls(), NONE, `${label}: nothing left to press`);
            assert.ok(tab.q('.pt-leave') && tab.q('.pt-thread'), `${label}: Leave and the chat to read stay`);
            assert.match(tab.q('.oc-party-head').textContent, /This party has ended\. Its chat stays here to read\./, `${label}: the same line as a reopened page`);
            assert.ok(tab.socket.closed && tab.socket.onmessage === null, `${label}: the socket is closed and listens no more`);
            tab.socket.onclose && tab.socket.onclose();
            assert.ok(tab.timeouts.every((x) => x.cleared || x.fn.name !== 'connect'), `${label}: no reconnect`);
            assert.ok(tab.intervals.filter((x) => x.fn.toString().includes('/api/chat/parties/')).every((x) => x.cleared), `${label}: its polls stop`);
            // Late answers: the Radio catalogue and the people's frames arrive after the end and draw nothing back.
            await tab.answer(/radio\/tracks/);
            tab.frame({ type: 'lease', room: p.slug, state: { holder: { kind: 'person', subject: who.subject_id }, watchers: [who.subject_id], seq: 9 } });
            assert.deepStrictEqual(tab.controls(), NONE, `${label}: a late answer draws nothing back`);
        }
    }
});

t('a move refused because the party ended turns an open page into the ended one', async () => {
    const p = await party('media');
    const shell = await page(`/p/${p.slug}`, bob);
    const tab = open(shell.text, { who: bob, pathSlug: p.slug });
    tab.connect();
    tab.frame({ type: 'room_joined', room: p.slug, kind: 'party', role: 'member', subject: bob.subject_id });
    assert.ok(tab.controls().say);
    assert.strictEqual((await api('POST', `/rooms/${p.slug}/party/end`, p.host, {})).status, 200);
    // The party_ended frame was lost with a dropped socket; the next move answers party.ended.
    tab.frame({ type: 'room_error', room: p.slug, code: 'party.ended', message: 'This party has ended' });
    assert.strictEqual(tab.veil(), 'This party has ended.');
    assert.deepStrictEqual(tab.controls(), NONE);
});

t('open guest pages learn of the end from their poll: Watch, Radio, a shared computer', async () => {
    for (const kind of ['media', 'radio', 'desktop']) {
        const p = await party(kind);
        const search = `?k=${encodeURIComponent(p.key)}`;
        const shell = await page(`/p/${p.slug}${search}`, null);
        assert.strictEqual(shell.status, 200, shell.text.slice(0, 200));
        const tab = open(shell.text, { who: null, search, pathSlug: p.slug });
        assert.deepStrictEqual(tab.sockets, [], `${kind}: a guest has no socket`);
        const live = tab.controls();
        assert.ok(live.join || live.listen, `${kind}: a live guest page offers to join or listen (${JSON.stringify(live)})`);
        assert.ok(tab.intervals.length >= 1, `${kind}: a guest page polls the party`);
        assert.strictEqual((await api('POST', `/rooms/${p.slug}/party/end`, p.host, {})).status, 200);
        await tab.poll();
        await tab.answer(/\/api\/chat\/parties\//);
        assert.strictEqual(tab.veil(), endedLine(kind), `${kind}: the guest's stage says so (${tab.veil()})`);
        assert.deepStrictEqual(tab.controls(), NONE, `${kind}: no Sign in to join, no Start listening, no player`);
        assert.ok(tab.intervals.every((x) => x.fn.toString().indexOf('/api/chat/parties/') < 0 || x.cleared), `${kind}: the guest's polls stop`);
    }
});

t('a shared computer member\'s open page learns of the end from its poll too', async () => {
    const p = await party('desktop');
    const shell = await page(`/p/${p.slug}`, bob);
    const tab = open(shell.text, { who: bob, pathSlug: p.slug });
    tab.connect();
    tab.frame({ type: 'room_joined', room: p.slug, kind: 'party', role: 'member', subject: bob.subject_id });
    assert.strictEqual((await api('POST', `/rooms/${p.slug}/party/end`, p.host, {})).status, 200);
    await tab.poll();
    await tab.answer(new RegExp(`/api/chat/parties/${p.slug}$`));
    assert.strictEqual(tab.veil(), 'This shared computer has stopped.');
    assert.deepStrictEqual(tab.controls(), NONE);
    assert.ok(tab.socket.closed, 'its socket closes');
});

t('reopened by host, member and guest: Watch, Radio and a shared computer show no live control', async () => {
    for (const kind of ['media', 'radio', 'desktop']) {
        const p = await party(kind);
        assert.strictEqual((await api('POST', `/rooms/${p.slug}/party/end`, p.host, {})).status, 200);
        for (const who of [p.host, bob, null]) {
            const search = who ? '' : `?k=${encodeURIComponent(p.key)}`;
            const shell = await page(`/p/${p.slug}${search}`, who);
            assert.strictEqual(shell.status, 200);
            const tab = open(shell.text, { who, search, pathSlug: p.slug });
            const label = `${kind}/${who ? who.username : 'guest'}`;
            assert.strictEqual(tab.veil(), endedLine(kind), `${label} (${tab.veil()})`);
            assert.deepStrictEqual(tab.controls(), NONE, label);
            assert.deepStrictEqual(tab.sockets, [], `${label}: no socket`);
            assert.ok(tab.intervals.every((x) => x.fn.toString().indexOf('/api/chat/parties/') < 0), `${label}: no poll`);
        }
    }
});

t('End reaches the open sockets, and a socket that (re)joins an ended party gets no clock and no remote', async () => {
    const p = await party('media');
    const annWs = await h.ws({ token: p.host.token });
    const bobWs = await h.ws({ token: bob.token });
    annWs.sendJson({ type: 'join_room', room: p.slug }); await annWs.next((m) => m.type === 'room_joined');
    bobWs.sendJson({ type: 'join_room', room: p.slug }); await bobWs.next((m) => m.type === 'room_joined');
    annWs.sendJson({ type: 'sync', media: MEDIA_URL, position_ms: 4000, rate: 1, paused: false });
    await bobWs.next((m) => m.type === 'sync' && m.state && m.state.paused === false);
    const end = await api('POST', `/rooms/${p.slug}/party/end`, p.host, {});
    assert.strictEqual(end.status, 200, end.text);
    const told = await bobWs.next((m) => m.type === 'party_ended');
    assert.strictEqual(told.room, p.slug);
    assert.strictEqual(told.ended_at, end.body.party.ended_at);
    await annWs.next((m) => m.type === 'party_ended');

    // A tab reconnecting after End (or opened just before it) joins again: it is told the party ended.
    const again = await h.ws({ token: bob.token });
    again.sendJson({ type: 'join_room', room: p.slug });
    await again.next((m) => m.type === 'room_joined');
    await again.next((m) => m.type === 'party_ended');
    assert.ok(await again.quiet((m) => m.type === 'sync' || m.type === 'lease' || m.type === 'music'), `no clock, remote or music (${JSON.stringify(again.all.map((m) => m.type))})`);
    again.close(); annWs.close(); bobWs.close();

    // What a reopened page is given: the clock paused where End left it, and nobody holding the remote.
    const seen = await api('GET', `/parties/${p.slug}`, bob);
    assert.strictEqual(seen.body.party.clock.paused, true, 'End pauses the clock');
    assert.ok(seen.body.party.clock.position_ms >= 4000, 'where it stood');
    assert.strictEqual(seen.body.party.lease.holder.kind, 'nobody', 'nobody has the remote after End');
});

t('the chat of an ended party is read, not written: the socket and the API refuse a message', async () => {
    const p = await party('media');
    const bobWs = await h.ws({ token: bob.token });
    bobWs.sendJson({ type: 'join_room', room: p.slug }); await bobWs.next((m) => m.type === 'room_joined');
    bobWs.sendJson({ type: 'room_message', message: 'before' });
    await bobWs.next((m) => m.type === 'room_message' && m.message.message === 'before');
    assert.strictEqual((await api('POST', `/rooms/${p.slug}/party/end`, p.host, {})).status, 200);
    bobWs.sendJson({ type: 'room_message', message: '🔥' });
    assert.strictEqual((await bobWs.next((m) => m.type === 'room_error')).code, 'party.ended', 'a reaction from an open page is refused');
    const posted = await api('POST', `/rooms/${p.slug}/messages`, bob, { message: 'after' });
    assert.strictEqual(posted.status, 410, posted.text);
    assert.strictEqual(posted.body.code, 'party.ended');
    const history = await api('GET', `/rooms/${p.slug}/messages`, bob);
    assert.deepStrictEqual(history.body.messages.map((m) => m.message), ['before'], 'its chat stays to read');
    bobWs.close();
});

t('End is terminal: a move already on its way when End lands loses (clock, remote, music, Radio queue, position)', async () => {
    const db = require('../server/db/database');
    const parties = require('../server/rooms/parties');
    const syncClock = require('../server/rooms/sync-clock');
    const controlLease = require('../server/rooms/control-lease');
    const music = require('../server/rooms/party-music');
    const radio = require('../server/rooms/radio');
    const userOf = (u) => db.get('SELECT * FROM ctx_users WHERE subject_id = ?', [u.subject_id]);
    const refusedWith = async (code, run, what) => {
        await assert.rejects(run, (err) => { assert.strictEqual(err.code, code, `${what}: ${err.code} ${err.message}`); return true; }, `${what} is refused`);
    };
    // Each move below read the party while it was live (the stale row a request holds), then End's ended_at was
    // written before the move reached its own write: the write itself must see the end.
    const endUnder = async (s) => {
        const row = await parties.bySlug(s);
        const stale = parties.partyOf(row);
        await db.run('UPDATE room_parties SET ended_at = now(), music_version = music_version + 1 WHERE room_id = ?', [row.id]);
        return { row, stale, room: { id: row.id, slug: row.slug } };
    };

    const w = await party('media');
    const watch = await endUnder(w.slug);
    const clockBefore = await db.get('SELECT seq FROM room_sync_clocks WHERE room_id = ?', [watch.row.id]);
    await refusedWith('party.ended', () => syncClock.set(watch.room, w.host.subject_id, { position_ms: 9000, paused: false }), 'the clock');
    assert.strictEqual((await db.get('SELECT seq FROM room_sync_clocks WHERE room_id = ?', [watch.row.id])).seq, clockBefore.seq, 'the clock did not move');
    await refusedWith('party.ended', () => controlLease.take(watch.room, bob.subject_id, { watchers: [bob.subject_id] }), 'taking the remote');
    await refusedWith('party.ended', () => controlLease.grant(watch.room, w.host.subject_id, { kind: 'person', subject: bob.subject_id }, { watchers: [w.host.subject_id, bob.subject_id] }), 'passing the remote');
    await controlLease.release(watch.room, w.host.subject_id, { watchers: [w.host.subject_id] });
    await refusedWith('party.ended', () => controlLease.request(watch.room, bob.subject_id, { watchers: [bob.subject_id] }), 'asking for a free remote');
    const lease = await db.get('SELECT holder_kind FROM room_control_leases WHERE room_id = ?', [watch.row.id]);
    assert.strictEqual(lease.holder_kind, 'nobody', 'nobody got the remote after the end');

    const m = await party('media');
    const mus = await endUnder(m.slug);
    const musicBefore = await db.get('SELECT music_state, music_version FROM room_parties WHERE room_id = ?', [mus.row.id]);
    await refusedWith('party.ended', async () => music.change(mus.row, mus.stale, await userOf(m.host), 'play', { track_id: TRACK_ID }), 'starting the music');
    const musicAfter = await db.get('SELECT music_state, music_version FROM room_parties WHERE room_id = ?', [mus.row.id]);
    assert.strictEqual(musicAfter.music_state, null, 'no music in an ended party');
    assert.strictEqual(Number(musicAfter.music_version), Number(musicBefore.music_version), 'and no write after End');

    const r = await party('radio');
    const rad = await endUnder(r.slug);
    const radioBefore = await db.get('SELECT radio_version FROM room_parties WHERE room_id = ?', [rad.row.id]);
    await refusedWith('party.ended', async () => radio.change(rad.row, rad.stale, await userOf(r.host), 'queue', { track_id: TRACK_ID }), 'queueing a Radio track');
    await refusedWith('party.ended', async () => radio.change(rad.row, rad.stale, await userOf(r.host), 'allow', { allow_everyone: true }), 'changing queue rights');
    assert.strictEqual(Number((await db.get('SELECT radio_version FROM room_parties WHERE room_id = ?', [rad.row.id])).radio_version), Number(radioBefore.radio_version), 'the queue did not change');

    const made = await api('POST', '/parties', ann, { agent_stream_id: 'ags_01JAB2C3D4E5F6G7H8J9K0MNPX', vod_id: '9', title: 'Agent film' });
    assert.strictEqual(made.status, 201, made.text);
    const ags = await endUnder(made.body.party.id);
    await refusedWith('party.ended', async () => parties.setSync(ags.row, ags.stale, await userOf(ann), { position_s: 60, playing: true }), 'moving an agent-stream party');
    assert.strictEqual(Number((await db.get('SELECT position_s FROM room_parties WHERE room_id = ?', [ags.row.id])).position_s) || 0, 0, 'its position stayed');
});

t('close', async () => { await h.close(); if (radioService) radioService.close(); });
