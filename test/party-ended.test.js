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
function open(html, { who = null, search = '', pathSlug, globals = {} } = {}) {
    const { window, document } = parseHTML(html);
    for (const tag of ['audio', 'video']) {
        const proto = Object.getPrototypeOf(document.createElement(tag));
        if (typeof proto.pause !== 'function') proto.pause = function () {};
        if (typeof proto.play !== 'function') proto.play = function () { return Promise.resolve(); };
    }
    // linkedom keeps no focus: model a browser's. focus() makes an element the active one; once it leaves the document
    // the active element is the body again (what a keyboard user is left on when their control is removed).
    window.HTMLElement.prototype.focus = function () { this.ownerDocument.__focused = this; };
    Object.defineProperty(document, 'activeElement', { configurable: true, get: () => (document.__focused && document.__focused.isConnected ? document.__focused : document.body) });
    // linkedom's window writes through to Node's globalThis: each tab gets a window of its own over it, so what one tab
    // is given (a player, Shared's sheet) is not another's.
    const own = { ...(typeof globals === 'function' ? globals(window, document) : globals) };
    const tabWindow = new Proxy(window, {
        get: (target, name) => (Object.prototype.hasOwnProperty.call(own, name) ? own[name] : target[name]),
        set: (target, name, value) => { own[name] = value; return true; },
        has: (target, name) => Object.prototype.hasOwnProperty.call(own, name) || name in target,
    });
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
        window: tabWindow, document, console, URL, URLSearchParams, WebSocket,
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
        window: tabWindow, document, sockets, calls, intervals, timeouts, q,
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
async function party(kind, member = bob) {
    const host = h.addUser(`host${++hosts}`, { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(host.id));
    const body = kind === 'radio' ? { radio_track_id: TRACK_ID }
        : kind === 'desktop' ? { desktop_hosting: 'link', desktop_node_id: ids.newId('link'), title: 'Shared computer' }
            : { media: MEDIA_URL, title: 'Friday film' };
    const made = await api('POST', '/parties', host, body);
    assert.strictEqual(made.status, 201, made.text);
    const out = { slug: made.body.party.id, key: made.body.join_secret, host };
    assert.strictEqual((await api('POST', `/rooms/${out.slug}/party/join`, member, { k: out.key })).status, 200);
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

// ── review of e865be6d: answers still on their way, Radio's card and the keyboard, End landing before and after ──────
/** A YouTube-like player the test drives: its ready answer and its events come when the test says. */
function fakePlayers() {
    const made = [];
    return {
        made,
        globals: {
            PartyProviders: {
                parse: (url) => ({ kind: 'youtube', url }),
                create(target, url, onState) {
                    const p = { onState, live: false, destroyed: false, time: () => 12, destroy() { p.destroyed = true; } };
                    p.ready = new Promise((resolve, reject) => { p.resolve = resolve; p.reject = reject; });
                    made.push(p);
                    return p;
                },
            },
            PartyProviderSync: { follow() {}, expected: () => 0 },
        },
    };
}
/** Shared's share sheet as the page sees it: a modal <dialog class="ov-share"> that takes the focus and locks scroll. */
const fakeShare = (opened) => (window, document) => ({
    OVShare: {
        open(o) {
            const d = document.createElement('dialog'); d.className = 'ov-share';
            const copy = document.createElement('button'); copy.setAttribute('data-k', 'copy'); d.appendChild(copy);
            document.body.appendChild(d);
            document.documentElement.classList.add('ov-share-locked');
            copy.focus();
            opened.push(o);
            return new Promise(() => {});
        },
    },
});
/** What a person sees and can reach: the same for a page that saw End land and a page opened after it. */
function shape(tab) {
    const q = tab.q, refusal = q('.pt-provider-refusal'), np = q('.pt-np');
    return {
        veil: tab.veil(), controls: tab.controls(),
        refusal: !!(refusal && !refusal.hidden), nowPlaying: np ? np.textContent : null,
        sheet: !!q('dialog.ov-share'), locked: tab.document.documentElement.classList.contains('ov-share-locked'),
        line: !!q('.oc-party-ended'), leave: !!q('.pt-leave'), thread: !!q('.pt-thread'),
    };
}
async function reopened(p, who) {
    const shell = await page(`/p/${p.slug}`, who);
    assert.strictEqual(shell.status, 200);
    return shape(open(shell.text, { who, pathSlug: p.slug }));
}
async function liveTab(p, who, opts = {}) {
    const shell = await page(`/p/${p.slug}${opts.search || ''}`, who);
    const tab = open(shell.text, { who, pathSlug: p.slug, ...opts });
    if (who) {
        tab.connect();
        tab.frame({ type: 'room_joined', room: p.slug, kind: 'party', role: who === p.host ? 'owner' : 'member', subject: who.subject_id });
        tab.frame({ type: 'lease', room: p.slug, state: { holder: { kind: 'person', subject: who.subject_id }, watchers: [p.host.subject_id, bob.subject_id], seq: 3 } });
    }
    return tab;
}
async function endIt(p, tabs) {
    const end = await api('POST', `/rooms/${p.slug}/party/end`, p.host, {});
    assert.strictEqual(end.status, 200, end.text);
    for (const tab of tabs) tab.frame({ type: 'party_ended', room: p.slug, ended_at: end.body.party.ended_at });
    return end;
}
const lineFocused = (tab) => tab.document.activeElement === tab.q('.oc-party-ended') && tab.q('.oc-party-ended').getAttribute('tabindex') === '-1';

t('pending Watch, Invite and Radio answers and the keyboard, in both orders: an open page ends as a reopened one', async () => {
    // Watch: the party's player answers before End, or after it (ready, refused, or an event from a player now gone).
    {
        const p = await party('media');
        const players = fakePlayers();
        const before = await liveTab(p, bob, { globals: players.globals });
        players.made[0].reject(new Error('refused')); await flush();
        assert.ok(shape(before).refusal, 'a live page says its player could not play the link');
        const afterReady = await liveTab(p, bob, { globals: players.globals });
        const afterRefused = await liveTab(p, bob, { globals: players.globals });
        await endIt(p, [before, afterReady, afterRefused]);
        players.made[1].resolve(); players.made[2].reject(new Error('refused')); await flush();
        assert.doesNotThrow(() => { players.made[1].onState('playing'); players.made[2].onState('refused'); }, 'a player event after End is ignored');
        const ref = await reopened(p, bob);
        assert.strictEqual(ref.refusal, false);
        for (const [label, tab] of [['answered before End', before], ['ready after End', afterReady], ['refused after End', afterRefused]]) {
            assert.deepStrictEqual(shape(tab), ref, `Watch, ${label}: the open page is the reopened one (${JSON.stringify(shape(tab))})`);
            assert.ok(!tab.socket.sent.some((f) => f.type === 'sync'), `Watch, ${label}: a late player moves no clock`);
        }
    }
    // Invite: the host's new link (a browser that never saw the key) or Shared's sheet answers before End, or after it.
    {
        const p = await party('media');
        const opened = [];
        const sheetFirst = await liveTab(p, p.host, { globals: fakeShare(opened) });
        sheetFirst.q('.pt-invite').click();
        await sheetFirst.answer(/\/party\/invite$/);
        assert.strictEqual(opened.length, 1, 'the new link opens the sheet');
        assert.ok(shape(sheetFirst).sheet && shape(sheetFirst).locked && sheetFirst.document.activeElement.getAttribute('data-k') === 'copy');
        const linkAfter = await liveTab(p, p.host, { globals: fakeShare(opened) });
        linkAfter.q('.pt-invite').click();
        const scriptAfter = await liveTab(p, p.host, { search: `?k=${encodeURIComponent(p.key)}` });
        scriptAfter.q('.pt-invite').click();
        const script = Array.from(scriptAfter.document.querySelectorAll('script')).find((x) => x.src === '/shared/ov-share.js' || x.getAttribute('src') === '/shared/ov-share.js');
        assert.ok(script, 'without Shared\'s sheet yet, the page loads it');
        await endIt(p, [sheetFirst, scriptAfter]);   // linkAfter's party_ended was lost: the invite answer tells it
        await linkAfter.answer(/\/party\/invite$/);
        Object.assign(scriptAfter.window, fakeShare(opened)(scriptAfter.window, scriptAfter.document));
        script.onload();
        assert.strictEqual(opened.length, 1, 'no sheet opens for an ended party');
        const ref = await reopened(p, p.host);
        for (const [label, tab] of [['sheet open before End', sheetFirst], ['new link answered after End', linkAfter], ['sheet loaded after End', scriptAfter]]) {
            assert.deepStrictEqual(shape(tab), ref, `Invite, ${label}: the open page is the reopened one (${JSON.stringify(shape(tab))})`);
        }
        assert.ok(lineFocused(sheetFirst), 'the focus in the closed sheet goes to the ended line');
    }
    // Radio: the card says Now playing; a queue change answers before End or after it.
    {
        const p = await party('radio');
        const first = await liveTab(p, p.host), late = await liveTab(p, p.host), listener = await liveTab(p, bob);
        for (const tab of [first, late, listener]) assert.match(tab.q('.pt-np').textContent, /Now playing/, 'a live Radio party shows what plays');
        const skip = (tab) => Array.from(tab.q('.pt-radio').querySelectorAll('button')).find((b) => /Skip/.test(b.textContent)).click();
        skip(first);
        await first.answer(/\/radio\/skip$/);
        skip(late);
        await endIt(p, [first, late, listener]);
        await late.answer(/\/radio\/skip$/);
        const ref = await reopened(p, p.host);
        assert.ok(!/Now playing/.test(ref.nowPlaying || ''), 'a reopened ended Radio party says nothing plays');
        for (const [label, tab] of [['a skip answered before End', first], ['a skip answered after End', late], ['a listener', listener]]) {
            assert.deepStrictEqual(shape(tab), ref, `Radio, ${label}: the open page is the reopened one (${JSON.stringify(shape(tab))})`);
        }
    }
    // The keyboard: the control it was on goes with End; focus goes to the line that says why, and stays there when a
    // late answer comes. A control that stays (Leave) keeps the focus.
    {
        const p = await party('media');
        const onRemote = await liveTab(p, bob), onBox = await liveTab(p, bob), onLeave = await liveTab(p, bob);
        onRemote.q('.pt-remote-btn').focus();
        onBox.q('.pt-say-input').focus();
        onLeave.q('.pt-leave').focus();
        await endIt(p, [onRemote, onBox, onLeave]);
        await onRemote.answer(/radio\/tracks/);
        assert.ok(lineFocused(onRemote), `the remote's button was focused: now ${onRemote.document.activeElement.className}`);
        assert.ok(lineFocused(onBox), `the chat box was focused: now ${onBox.document.activeElement.className}`);
        assert.strictEqual(onLeave.document.activeElement, onLeave.q('.pt-leave'), 'Leave stays focused');

        const r = await party('radio');
        const search = `?k=${encodeURIComponent(r.key)}`;
        const guest = await liveTab(r, null, { search });
        guest.q('.pt-veil .pt-join').focus();
        assert.strictEqual((await api('POST', `/rooms/${r.slug}/party/end`, r.host, {})).status, 200);
        await guest.poll();
        await guest.answer(/\/api\/chat\/parties\//);
        assert.strictEqual(guest.veil(), 'This party has ended.');
        assert.ok(lineFocused(guest), 'a guest on Start listening lands on the ended line');
    }
});

t('End overtaking a new invite link or a layout change: the answer is party.ended, and nothing was written', async () => {
    const db = require('../server/db/database');
    const parties = require('../server/rooms/parties');
    const userOf = (u) => db.get('SELECT * FROM ctx_users WHERE subject_id = ?', [u.subject_id]);
    const endUnder = async (s) => {
        const row = await parties.bySlug(s);
        const stale = parties.partyOf(row);
        await db.run('UPDATE room_parties SET ended_at = now() WHERE room_id = ?', [row.id]);
        return { row, stale };
    };
    const w = await party('media');
    const inv = await endUnder(w.slug);
    const hashBefore = (await db.get('SELECT join_secret_hash FROM room_parties WHERE room_id = ?', [inv.row.id])).join_secret_hash;
    await assert.rejects(async () => parties.newInvite(inv.row, inv.stale, await userOf(w.host)), (e) => e.code === 'party.ended' && e.status === 410, 'no link for a key never kept');
    assert.strictEqual((await db.get('SELECT join_secret_hash FROM room_parties WHERE room_id = ?', [inv.row.id])).join_secret_hash, hashBefore, 'the key stayed');
    const asked = await api('POST', `/rooms/${w.slug}/party/invite`, w.host, {});
    assert.strictEqual(asked.status, 410, asked.text); assert.strictEqual(asked.body.code, 'party.ended');
    assert.strictEqual((await api('POST', `/rooms/${w.slug}/party/invite`, bob, {})).status, 403, 'a member is told only that it is not theirs');

    const d = await party('desktop');
    const lay = await endUnder(d.slug);
    await assert.rejects(async () => parties.setDesktopLayout(lay.row, lay.stale, await userOf(d.host), 'listen'), (e) => e.code === 'party.ended' && e.status === 410, 'no layout after End');
    assert.notStrictEqual((await db.get('SELECT desktop_layout FROM room_parties WHERE room_id = ?', [lay.row.id])).desktop_layout, 'listen', 'the layout stayed');

    // The host's open page: its layout answer says the party ended, and the page becomes the ended one.
    const p = await party('desktop');
    const tab = await liveTab(p, p.host);
    tab.q('.pt-desktop-layout').click();
    assert.strictEqual((await api('POST', `/rooms/${p.slug}/party/end`, p.host, {})).status, 200);
    await tab.answer(/desktop\/layout$/);
    assert.deepStrictEqual(shape(tab), await reopened(p, p.host), `the layout answer ends the page (${JSON.stringify(shape(tab))})`);
});

t('an End that fails after its write still ends the room, and the host\'s retry finishes what it left', async () => {
    const pool = require('../server/rooms/party-pool');
    const syncClock = require('../server/rooms/sync-clock');
    const controlLease = require('../server/rooms/control-lease');
    const playing = async () => {
        const p = await party('media');
        const annWs = await h.ws({ token: p.host.token });
        const bobWs = await h.ws({ token: bob.token });
        annWs.sendJson({ type: 'join_room', room: p.slug }); await annWs.next((m) => m.type === 'room_joined');
        bobWs.sendJson({ type: 'join_room', room: p.slug }); await bobWs.next((m) => m.type === 'room_joined');
        annWs.sendJson({ type: 'sync', media: MEDIA_URL, position_ms: 4000, rate: 1, paused: false });
        await bobWs.next((m) => m.type === 'sync' && m.state && m.state.paused === false);
        return { ...p, annWs, bobWs };
    };
    const once = (obj, name) => {
        const real = obj[name];
        obj[name] = async () => { obj[name] = real; throw new Error('the database timed out'); };
    };
    const after = async (p) => (await api('GET', `/parties/${p.slug}`, bob)).body.party;

    // The answer's own reads fail once ended_at is written (a timeout, a 5xx): the room is already told, paused, freed.
    const a = await playing();
    once(pool, 'where');
    assert.strictEqual((await api('POST', `/rooms/${a.slug}/party/end`, a.host, {})).status, 500);
    await a.bobWs.next((m) => m.type === 'party_ended');
    let seen = await after(a);
    assert.ok(seen.ended_at, 'the party ended');
    assert.strictEqual(seen.clock.paused, true, 'the clock paused even though the answer failed');
    assert.strictEqual(seen.lease.holder.kind, 'nobody', 'and nobody has the remote');
    a.annWs.close(); a.bobWs.close();

    // Pausing the clock and freeing the remote fail once: the host retries End, and the retry finishes both and
    // tells the room again; a further End then changes nothing and tells nobody.
    const b = await playing();
    once(syncClock, 'stop'); once(controlLease, 'end');
    assert.strictEqual((await api('POST', `/rooms/${b.slug}/party/end`, b.host, {})).status, 200);
    await b.bobWs.next((m) => m.type === 'party_ended');
    // (Read from the table: reading the party would settle it, see the test below.)
    const stored = await require('../server/db/database').get('SELECT paused FROM room_sync_clocks r JOIN rooms ON rooms.id = r.room_id WHERE rooms.slug = ?', [b.slug]);
    assert.strictEqual(stored.paused, false, 'the first End could not pause the clock (the case under test)');
    const retry = await api('POST', `/rooms/${b.slug}/party/end`, b.host, {});
    assert.strictEqual(retry.status, 200, retry.text);
    seen = await after(b);
    assert.strictEqual(seen.clock.paused, true, 'the retry pauses the clock');
    assert.strictEqual(seen.lease.holder.kind, 'nobody', 'and frees the remote');
    await h.settle(b.bobWs);
    assert.strictEqual(b.bobWs.all.filter((m) => m.type === 'party_ended').length, 2, 'the retry tells the open pages');
    assert.strictEqual((await api('POST', `/rooms/${b.slug}/party/end`, b.host, {})).status, 200);
    await h.settle(b.bobWs);
    assert.strictEqual(b.bobWs.all.filter((m) => m.type === 'party_ended').length, 2, 'an End with nothing left to do tells nobody');
    b.annWs.close(); b.bobWs.close();
});

t('nothing lands after End: a message End overtook, a late AI answer; and an ended party reads paused where it stopped', async () => {
    const db = require('../server/db/database');
    const rooms = require('../server/rooms/rooms');
    const linkCards = require('../server/chat/link-cards');
    const syncClock = require('../server/rooms/sync-clock');
    const controlLease = require('../server/rooms/control-lease');
    // A member of its own: bob's joins in the tests above have used his minute's budget.
    const cat = h.addUser('cat', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(cat.id));
    const messages = async (p) => (await api('GET', `/rooms/${p.slug}/messages`, cat)).body.messages.map((m) => m.message);
    const after = async (p) => (await api('GET', `/parties/${p.slug}`, cat)).body.party;

    // A member's message is on its way (its link card has a second's budget, its files are checked with Media) when
    // the host presses End: it is refused, and the ended party's chat does not gain it.
    const a = await party('media', cat);
    const catWs = await h.ws({ token: cat.token });
    catWs.sendJson({ type: 'join_room', room: a.slug }); await catWs.next((m) => m.type === 'room_joined');
    const real = linkCards.forSend;
    let entered, release;
    const inside = new Promise((r) => { entered = r; });
    const gate = new Promise((r) => { release = r; });
    linkCards.forSend = async (...args) => { linkCards.forSend = real; entered(); await gate; return real(...args); };
    catWs.sendJson({ type: 'room_message', message: 'on its way' });
    await inside;
    assert.strictEqual((await api('POST', `/rooms/${a.slug}/party/end`, a.host, {})).status, 200);
    release();
    const answer = await catWs.next((m) => m.type === 'room_message' || m.type === 'room_error');
    assert.strictEqual(answer.type === 'room_error' && answer.code, 'party.ended', `the overtaken message is refused (${JSON.stringify(answer)})`);
    assert.deepStrictEqual(await messages(a), [], 'nothing was written after End');
    catWs.close();

    // An AI member's answer (or a hook's line) that arrives after End is refused the same way.
    const b = await party('media', cat);
    const row = await rooms.bySlug(b.slug);
    const made = await db.get("INSERT INTO room_ai_members (room_id, name, handle, persona, memory) VALUES (?, 'Helper', 'helper', '', '') RETURNING id", [row.id]);
    const member = await db.get('SELECT * FROM room_ai_members WHERE id = ?', [made.id]);
    assert.strictEqual((await api('POST', `/rooms/${b.slug}/party/end`, b.host, {})).status, 200);
    await assert.rejects(rooms.postAsAi(row, member, 'a late answer'), (err) => err.code === 'party.ended', 'the late AI answer is refused');
    assert.deepStrictEqual(await messages(b), [], 'and not stored');

    const playing = async () => {
        const p = await party('media', cat);
        const ws = await h.ws({ token: p.host.token });
        ws.sendJson({ type: 'join_room', room: p.slug }); await ws.next((m) => m.type === 'room_joined');
        ws.sendJson({ type: 'sync', media: MEDIA_URL, position_ms: 4000, rate: 1, paused: false });
        await ws.next((m) => m.type === 'sync' && m.state && m.state.paused === false);
        ws.close();
        return { ...p, id: (await rooms.bySlug(p.slug)).id };
    };
    // End could not pause the clock; the host retries a minute later (the clock moved on): the retry pauses the
    // timeline where it stood when the party ended, not a minute further on.
    const c = await playing();
    const stop = syncClock.stop;
    syncClock.stop = async () => { syncClock.stop = stop; throw new Error('the database timed out'); };
    assert.strictEqual((await api('POST', `/rooms/${c.slug}/party/end`, c.host, {})).status, 200);
    await db.run("UPDATE room_parties SET ended_at = ended_at - interval '60 seconds' WHERE room_id = ?", [c.id]);
    await db.run('UPDATE room_sync_clocks SET at_ms = at_ms - 60000 WHERE room_id = ?', [c.id]);
    syncClock.evict(c.id);
    assert.strictEqual((await api('POST', `/rooms/${c.slug}/party/end`, c.host, {})).status, 200);
    let seen = await after(c);
    assert.strictEqual(seen.clock.paused, true, 'the retry pauses the clock');
    assert.ok(seen.clock.position_ms >= 4000 && seen.clock.position_ms < 34000, `where it stood at the end, not later (${seen.clock.position_ms})`);

    // A party the running release ended (it wrote ended_at only, then restarted): reading it gives the clock paused
    // where it stood and nobody holding the remote, as a party ended now.
    const d = await playing();
    await db.run('UPDATE room_parties SET ended_at = now(), playing = false, music_state = NULL WHERE room_id = ?', [d.id]);
    syncClock.evict(d.id); controlLease.evict(d.id);
    seen = await after(d);
    assert.ok(seen.ended_at, 'it has ended');
    assert.strictEqual(seen.clock.paused, true, 'its clock reads paused');
    assert.ok(seen.clock.position_ms >= 4000 && seen.clock.position_ms < 34000, `where it stood (${seen.clock.position_ms})`);
    assert.strictEqual(seen.lease.holder.kind, 'nobody', 'nobody holds its remote');
});

t('close', async () => { await h.close(); if (radioService) radioService.close(); });
