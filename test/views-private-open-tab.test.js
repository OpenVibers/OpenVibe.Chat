'use strict';
/**
 * A tab left open on a public room or server channel stops reporting its opens to Media once the room or its server
 * is made private (12-28 review of #942, point 2). A member who keeps reading keeps their role, so nothing reloaded
 * the page, and ov-views.js went on sending the room's and the whole server's open time (5 s, 60 s, pagehide) for a
 * place that is invite-only now.
 *
 *   - the room sockets say whether the page still counts (room_joined and room_access carry counted, from
 *     rooms.viewsCounted): false once the room or its server is private, through the room and server PATCH and the
 *     server's settings form, and for a socket that joins again afterwards;
 *   - the room page (chat.js) run with openvibe-shared's real ov-views.js: on counted: false it drops its
 *     data-ov-view-open markers, ov-views stops both opens, and nothing for either ref is sent after the switch,
 *     neither the 60 s sample nor the one on page exit; the same on room_left and on a join refused as not found;
 *   - a forum channel's page has no room feed, so it follows the room's access with a socket of its own and stops
 *     its markers the same way;
 *   - (12-28 review, point 1) the markers the pages really render wait (data-oc-view-wait) until the page's room
 *     socket confirms a public join, and pause when it closes: a socket that never joins, is refused, or is cut off
 *     while the owner makes the server invite-only sends Media no 60 s or exit sample; a confirmed public rejoin opens
 *     them again;
 *   - (second 12-28 review, point 1) deleting a channel or its server archives the room, and later refreshes skip
 *     archived rooms: every socket following it is told it left (room_left, reason deleted), so an open channel or
 *     forum tab sends no further sample when the owner then makes the server invite-only.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('views-private-open-tab');
let h, ann, bob, media;

t('boot', async () => {
    h = await boot();
    ann = h.addUser('privtabann', { subject: ids.newId('user') });
    bob = h.addUser('privtabbob', { subject: ids.newId('user') });
    for (const u of [ann, bob]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
    // Media's ownership route takes every send: the outbox drains, nothing here waits on a Media that is not there.
    media = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true,"versioned":true}'); }); });
    await new Promise((r) => media.listen(0, '127.0.0.1', r));
    require('../server/config').media.baseUrl = `http://127.0.0.1:${media.address().port}`;
});

/** A public server of ann's that bob has joined, and its general channel's room slug. */
async function joinedServer(name, owner = ann) {
    const r = await h.http('POST', '/api/chat/servers', { token: owner.token, body: { name } });
    assert.strictEqual(r.status, 201, r.text);
    const slug = r.body.server.slug;
    const j = await h.http('POST', `/api/chat/servers/${slug}/join`, { token: bob.token, body: {} });
    assert.strictEqual(j.status, 200, j.text);
    const server = await require('../server/rooms/servers').bySlug(slug);
    const room = (await h.db.get("SELECT slug FROM rooms WHERE server_id = ? AND channel_slug = 'general'", [server.id])).slug;
    return { slug, server, room };
}
async function follow(user, room) {
    const ws = await h.ws({ token: user.token });
    ws.sendJson({ type: 'join_room', room });
    return { ws, joined: await ws.next((m) => m.type === 'room_joined') };
}

t('the room sockets say when a page stops counting: a room or server made private, its member still reading', async () => {
    const form = (p, fields) => fetch(`${h.base}${p}`, { method: 'POST', redirect: 'manual', body: new URLSearchParams(fields).toString(),
        headers: { cookie: `ov_token=${ann.token}`, 'content-type': 'application/x-www-form-urlencoded' } });
    const cases = [
        ['PATCH /api/chat/servers/:slug', async () => { const s = await joinedServer('Private Tab Patch'); return { room: s.room, go: () => h.http('PATCH', `/api/chat/servers/${s.slug}`, { token: ann.token, body: { visibility: 'private' } }) }; }],
        ['POST /s/:slug/settings', async () => { const s = await joinedServer('Private Tab Form'); return { room: s.room, go: () => form(`/s/${s.slug}/settings`, { visibility: 'private' }) }; }],
        ['PATCH /api/chat/rooms/:slug', async () => {
            const r = await h.http('POST', '/api/chat/rooms', { token: ann.token, body: { name: 'Private Tab Room', visibility: 'public' } });
            assert.strictEqual(r.status, 201, r.text);
            const slug = r.body.room.slug;
            assert.strictEqual((await h.http('POST', `/api/chat/rooms/${slug}/join`, { token: bob.token, body: {} })).status, 200);
            return { room: slug, go: () => h.http('PATCH', `/api/chat/rooms/${slug}`, { token: ann.token, body: { visibility: 'private' } }) };
        }],
    ];
    for (const [caller, make] of cases) {
        const { room, go } = await make();
        const { ws, joined } = await follow(bob, room);
        assert.strictEqual(joined.counted, true, `${caller}: a public room's page counts`);
        const role = joined.role;
        const r = await go();
        assert.ok([200, 303].includes(r.status), `${caller}: ${r.status}`);
        const acc = await ws.next((m) => m.type === 'room_access' && m.counted === false);
        assert.strictEqual(acc.role, role, `${caller}: the member keeps their role (nothing else reloads the page)`);
        assert.ok(!ws.all.some((m) => m.type === 'room_left'), `${caller}: the member still reads it`);
        // A page that joins again after the switch (its socket was away) is told at once too.
        const again = await follow(bob, room);
        assert.strictEqual(again.joined.counted, false, `${caller}: a socket joining the private room again is told it does not count`);
        ws.close(); again.ws.close();
    }
    // A role change in a room that stays public keeps counting.
    const s = await joinedServer('Private Tab Still Public');
    const { ws } = await follow(bob, s.room);
    await require('../server/rooms/server-routes').applyServerChange(s.server);
    assert.strictEqual((await ws.next((m) => m.type === 'room_access')).counted, true, 'a public channel still counts');
    ws.close();
});

t('a forum channel page names its room, so it can follow the room\'s access without a feed', async () => {
    const forum = require('../server/rooms/community-forum');
    const keep = forum.list;
    forum.list = async () => ({ space: { slug: 'privtab-forum', name: 'Forum' }, categories: [], threads: [] });
    try {
        const s = await joinedServer('Private Tab Forum');
        const servers = require('../server/rooms/servers');
        const room = await servers.createChannel(s.server, { id: ann.id, subject_id: ann.subject_id, username: ann.username }, { name: 'Forum', kind: 'forum', community_space: 'privtab-forum' });
        const pub = await h.http('GET', `/s/${s.slug}/${room.channel_slug}`, {});
        assert.strictEqual(pub.status, 200);
        assert.ok(pub.text.includes(`"watch":"${room.slug}"`), 'the public forum page follows its room');
        assert.ok(pub.text.includes(`data-oc-view-wait="chat:room:${room.id}"`), 'and carries its room\'s open, waiting for the join');
        const { ws, joined } = await follow(bob, room.slug);
        assert.strictEqual(joined.counted, true);
        assert.strictEqual((await h.http('PATCH', `/api/chat/servers/${s.slug}`, { token: ann.token, body: { visibility: 'private' } })).status, 200);
        await ws.next((m) => m.type === 'room_access' && m.counted === false);
        ws.close();
    } finally { forum.list = keep; }
});

// ── The page itself: chat.js with Shared's real ov-views.js, a small DOM, a socket and a clock of the test's own ──

function runPage(chatCfg) {
    let clock = 1767225600000;
    const timers = [];
    let seq = 0;
    const setT = (fn, ms) => { const id = ++seq; timers.push({ id, at: clock + Math.max(0, Number(ms) || 0), fn }); return id; };
    const clearT = (id) => { const i = timers.findIndex((x) => x.id === id); if (i >= 0) timers.splice(i, 1); };
    const advance = (ms) => {
        const end = clock + ms;
        for (;;) {
            timers.sort((a, b) => a.at - b.at || a.id - b.id);
            const next = timers[0];
            if (!next || next.at > end) break;
            timers.shift();
            clock = next.at;
            next.fn();
        }
        clock = end;
    };
    const observers = [];
    const all = [];
    function node(tag, attrs = {}) {
        const n = {
            nodeType: 1, tagName: tag.toUpperCase(), attrs: { ...attrs }, children: [], listeners: {}, style: {}, dataset: {}, hidden: false, value: '',
            classList: { add() {}, remove() {}, contains() { return false; }, toggle() {} },
            setAttribute(k, v) { this.attrs[k] = String(v); for (const o of observers) o({ type: 'attributes', attributeName: k, target: this }); },
            removeAttribute(k) { if (!(k in this.attrs)) return; delete this.attrs[k]; for (const o of observers) o({ type: 'attributes', attributeName: k, target: this }); },
            getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
            hasAttribute(k) { return k in this.attrs; },
            matches(sel) { const m = /^\[([a-z-]+)\]$/.exec(sel); return !!m && m[1] in this.attrs; },
            appendChild(c) { this.children.push(c); return c; },
            insertBefore(c) { this.children.push(c); return c; },
            remove() {}, addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); }, removeEventListener() {},
            insertAdjacentHTML() {}, insertAdjacentElement(where, c) { return c; }, scrollTo() {}, focus() {},
            querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; },
        };
        all.push(n);
        return n;
    }
    const main = node('main', chatCfg.markers[0]);
    const extra = chatCfg.markers.slice(1).map((a) => node('span', a));
    const feed = node('ol');
    const docListeners = {};
    const winListeners = {};
    const document = {
        readyState: 'complete', hidden: false, cookie: '',
        documentElement: node('html'), body: node('body'), head: node('head'),
        getElementById: (id) => (id === 'oc-feed' ? feed : null),
        createElement: (tag) => node(tag), createTextNode: (text) => ({ nodeType: 3, textContent: text }),
        querySelector: () => null,
        querySelectorAll: (sel) => { const m = /^\[([a-z-]+)\]$/.exec(String(sel)); return m ? all.filter((n) => m[1] in n.attrs) : []; },
        addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); }, removeEventListener() {},
    };
    void main; void extra;
    const sent = [];   // the view events posted to Media, in order
    const sockets = [];
    function WebSocket(url) {
        this.url = url; this.sent = []; this.readyState = 1; this.closed = false;
        this.send = (raw) => this.sent.push(JSON.parse(raw));
        this.close = () => { this.closed = true; };
        sockets.push(this);
    }
    // A promise that has already settled, its callbacks run at once.
    const done = (value) => ({ then(ok) { try { return done(ok ? ok(value) : value); } catch (e) { return done(undefined); } }, catch() { return this; } });
    let reloads = 0;
    const g = {
        document, console, URL, JSON, Math, Promise, Object, Array, String, Number, Boolean, RegExp, Error, Map, Set, WeakMap, WeakSet,
        Date: class extends Date { static now() { return clock; } },
        setTimeout: setT, clearTimeout: clearT, setInterval: () => 0, clearInterval: () => {},
        location: { protocol: 'https:', host: 'openvibe.chat', hostname: 'openvibe.chat', href: 'https://openvibe.chat/x', reload() { reloads++; } },
        navigator: {}, sessionStorage: { getItem: () => null, setItem() {} },
        fetch: (url, init) => {
            if (String(url).startsWith('https://openvibe.media/api/v1/views')) for (const e of JSON.parse(init.body).events) sent.push(e);
            // Settled at once (not on a later microtask): the test's clock runs every timer synchronously, and
            // ov-views sends its next batch only once the one before has settled.
            return done({ ok: true, json: () => done({}) });
        },
        MutationObserver: function (cb) { this.observe = () => observers.push((rec) => cb([rec])); },
        WebSocket, Event: function (type) { this.type = type; },
        addEventListener(type, fn) { (winListeners[type] = winListeners[type] || []).push(fn); }, removeEventListener() {},
        OvChatHistory: { attach() {} },
        __OV_PAGE: { chat: chatCfg.page },
    };
    g.window = g;
    vm.createContext(g);
    const shared = path.join(path.dirname(require.resolve('openvibe-shared/package.json')), 'ov-views.js');
    vm.runInContext(fs.readFileSync(shared, 'utf8'), g);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.js'), 'utf8'), g);
    const deliver = (m) => { const ws = sockets[sockets.length - 1]; ws.onmessage({ data: JSON.stringify(m) }); };
    const leave = () => { for (const fn of winListeners.pagehide || []) fn({ type: 'pagehide', persisted: false }); };
    const open = () => { const ws = sockets[sockets.length - 1]; if (ws.onopen) ws.onopen(); };
    return { advance, sent, sockets, deliver, leave, open, cfg: chatCfg.page, markers: () => all.filter((n) => 'data-ov-view-open' in n.attrs).length, reloads: () => reloads };
}

const ROOM = { service: 'chat', kind: 'room', id: '41', site: 'chat' };
const MARKERS = [{ 'data-oc-view-wait': 'chat:room:41', 'data-ov-view-site': 'chat' }, { 'data-oc-view-wait': 'chat:server:privtab', 'data-ov-view-site': 'chat' }];
const roomPage = () => ({ markers: MARKERS, page: { view: 'room', room: 'privtab-general', back: '/s/privtab', kind: 'community', me: 7, post: true, moderate: false, role: 'member', openRef: { ...ROOM } } });
const can = { post: true, moderate: false, manage: false, join: false, talk: false };
const ofRefs = (events) => events.filter((e) => e.ref && (e.ref.kind === 'room' || e.ref.kind === 'server'));

t('an open room page stops sending the room\'s and the server\'s opens when the room or server is made private', async () => {
    const p = runPage(roomPage());
    p.open();
    p.deliver({ type: 'room_joined', room: 'privtab-general', kind: 'community', role: 'member', can, answers_by_ref: true, counted: true });
    p.advance(5000);
    p.advance(2000);   // the batch the 5 s samples went out in
    const before = ofRefs(p.sent);
    for (const kind of ['room', 'server']) {
        assert.ok(before.some((e) => e.ref.kind === kind && e.seconds === 0), `the ${kind} opened`);
        assert.ok(before.some((e) => e.ref.kind === kind && e.seconds === 5), `the ${kind}'s 5 s sample went while public`);
    }
    // The owner makes the server invite-only; bob keeps his role.
    p.deliver({ type: 'room_access', room: 'privtab-general', kind: 'community', role: 'member', can, counted: false });
    assert.strictEqual(p.markers(), 0, 'the page drops its view markers');
    assert.strictEqual(p.cfg.openRef, null, 'and records no chatter for a post');
    p.advance(0);   // ov-views stops each open after the change (its own setTimeout 0)
    p.advance(2000);   // its batch
    const atSwitch = ofRefs(p.sent).length;
    const finals = ofRefs(p.sent).slice(before.length);
    assert.ok(finals.length && finals.every((e) => e.seconds <= 7), 'the last sample is the time seen while public');
    p.advance(120000);
    p.leave();
    p.advance(5000);
    assert.deepStrictEqual(ofRefs(p.sent).slice(atSwitch), [], 'nothing for the room or the server after the switch: no 60 s sample, none on page exit');
    assert.strictEqual(p.reloads(), 0, 'the page was not reloaded (bob\'s role is the same)');
});

t('a page that rejoins a room made private while away, or is put out of it, stops its opens too', async () => {
    for (const [what, frame] of [
        ['room_joined counted: false', { type: 'room_joined', room: 'privtab-general', kind: 'community', role: 'member', can, answers_by_ref: true, counted: false }],
        ['room_left', { type: 'room_left', reason: 'removed' }],
        ['a join refused as not found', { type: 'room_error', room: 'privtab-general', code: 'rooms.not_found', message: 'No such room' }],
    ]) {
        const p = runPage(roomPage());
        p.open();
        p.advance(1000);
        p.deliver(frame);
        assert.strictEqual(p.markers(), 0, `${what}: the markers are gone`);
        p.advance(2000);
        const at = ofRefs(p.sent).length;
        p.advance(120000);
        p.leave();
        p.advance(5000);
        assert.deepStrictEqual(ofRefs(p.sent).slice(at), [], `${what}: nothing more is sent`);
    }
    // A public room keeps counting.
    const p = runPage(roomPage());
    p.open();
    p.deliver({ type: 'room_joined', room: 'privtab-general', kind: 'community', role: 'member', can, answers_by_ref: true, counted: true });
    p.deliver({ type: 'room_access', room: 'privtab-general', kind: 'community', role: 'member', can, counted: true });
    assert.strictEqual(p.markers(), 2, 'a room that stays public keeps its markers');
});

t('a forum channel page follows its room with a socket of its own and stops its opens when it goes private', async () => {
    const p = runPage({ markers: MARKERS, page: { openRef: { ...ROOM }, watch: 'privtab-forum' } });
    assert.strictEqual(p.sockets.length, 1, 'the forum page opens a room socket');
    p.open();
    assert.deepStrictEqual(p.sockets[0].sent.map((m) => [m.type, m.room]), [['join_room', 'privtab-forum']]);
    p.deliver({ type: 'room_joined', room: 'privtab-forum', kind: 'community', role: 'member', can, counted: true });
    assert.strictEqual(p.markers(), 2, 'public: still counting');
    p.advance(6000);
    p.deliver({ type: 'room_access', room: 'privtab-forum', kind: 'community', role: 'member', can, counted: false });
    assert.strictEqual(p.markers(), 0, 'private: the markers are gone');
    assert.strictEqual(p.sockets[0].closed, true, 'and the socket is closed');
    p.advance(2000);
    const at = ofRefs(p.sent).length;
    p.advance(120000);
    p.leave();
    p.advance(5000);
    assert.deepStrictEqual(ofRefs(p.sent).slice(at), [], 'nothing more is sent for the room or the server');
    assert.strictEqual(p.sockets.length, 1, 'and it does not connect again');
});

// ── Review of #942, 12-28, point 1: the page's opens wait for a confirmed public join and stop on a disconnect ──

/** The view markers a page really carries: its <main>'s first, then each hidden marker inside it. */
function markersOf(html) {
    const main = /<main id="main"([^>]*)>/.exec(html);
    assert.ok(main, 'the page has its <main>');
    const out = [];
    for (const raw of [main[1], ...[...html.matchAll(/<span hidden ([^>]*)><\/span>/g)].map((m) => m[1])]) {
        const a = {};
        for (const m of raw.matchAll(/(data-o[cv]-view-[a-z]+)="([^"]*)"/g)) a[m[1]] = m[2];
        if (Object.keys(a).length) out.push(a);
    }
    return out;
}
let real = null;
/** A public server's channel page and forum page as Chat renders them, with the whole-server open on. */
async function realPages() {
    if (real) return real;
    const config = require('../server/config');
    const forum = require('../server/rooms/community-forum');
    const keep = forum.list;
    forum.list = async () => ({ space: { slug: 'privtab-real-forum', name: 'Forum' }, categories: [], threads: [] });
    config.media.serverOpens = true;
    try {
        const s = await joinedServer('Private Tab Real');
        const servers = require('../server/rooms/servers');
        const board = await servers.createChannel(s.server, { id: ann.id, subject_id: ann.subject_id, username: ann.username }, { name: 'Board', kind: 'forum', community_space: 'privtab-real-forum' });
        const channel = await h.http('GET', `/s/${s.slug}/general`, {});
        const forumPage = await h.http('GET', `/s/${s.slug}/${board.channel_slug}`, {});
        assert.strictEqual(channel.status, 200); assert.strictEqual(forumPage.status, 200);
        real = { room: s.room, forumRoom: board.slug, channel: markersOf(channel.text), forum: markersOf(forumPage.text) };
        assert.strictEqual(real.channel.length, 2, 'the channel page carries the room\'s and the server\'s markers');
        assert.strictEqual(real.forum.length, 2, 'so does the forum page');
        return real;
    } finally { forum.list = keep; config.media.serverOpens = false; }
}
const joinedFrame = (room, counted) => ({ type: 'room_joined', room, kind: 'community', role: 'member', can, answers_by_ref: true, counted });
const pages = (r) => [
    ['channel', () => runPage({ markers: r.channel, page: { ...roomPage().page, room: r.room } }), r.room],
    ['forum', () => runPage({ markers: r.forum, page: { openRef: { ...ROOM }, watch: r.forumRoom } }), r.forumRoom],
];
const drop = (p) => { const ws = p.sockets[p.sockets.length - 1]; ws.closed = true; ws.onclose(); };

t('a rendered page sends Media nothing until its room socket confirms a public join', async () => {
    const r = await realPages();
    for (const [what, make, room] of pages(r)) {
        // The socket never opens, opens and is never answered, or is refused (not a public join): nothing goes out.
        for (const [how, act] of [
            ['no socket answer', () => {}],
            ['an open socket that never joins', (p) => p.open()],
            ['a refused join', (p) => { p.open(); p.deliver({ type: 'room_error', room, code: 'rooms.forbidden', message: 'No' }); }],
            ['a join without counted (an older server)', (p) => { p.open(); p.deliver(joinedFrame(room, undefined)); }],
            ['a socket that keeps failing', (p) => { for (let i = 0; i < 4; i++) { drop(p); p.advance(31000); } }],
        ]) {
            const p = make();
            act(p);
            assert.strictEqual(p.markers(), 0, `${what}, ${how}: no marker is open`);
            p.advance(120000);
            p.leave();
            p.advance(5000);
            assert.deepStrictEqual(ofRefs(p.sent), [], `${what}, ${how}: no open, 5 s, 60 s or exit sample`);
        }
        // A confirmed public join opens both.
        const p = make();
        p.open();
        p.deliver(joinedFrame(room, true));
        assert.strictEqual(p.markers(), 2, `${what}: a confirmed public join opens the room and the server`);
        p.advance(2000);
        for (const kind of ['room', 'server']) assert.ok(ofRefs(p.sent).some((e) => e.ref.kind === kind && e.seconds === 0), `${what}: the ${kind} opened`);
    }
});

t('a page whose socket is cut off stops its opens; the owner making the server invite-only meanwhile gets nothing to Media', async () => {
    const r = await realPages();
    for (const [what, make, room] of pages(r)) {
        for (const [how, rejoin] of [
            ['a private rejoin', (p) => { p.open(); p.deliver(joinedFrame(room, false)); }],
            ['a refused rejoin', (p) => { p.open(); p.deliver({ type: 'room_error', room, code: 'rooms.not_found', message: 'No such room' }); }],
            ['no rejoin at all', (p) => { for (let i = 0; i < 4; i++) { drop(p); p.advance(31000); } }],
        ]) {
            const p = make();
            p.open();
            p.deliver(joinedFrame(room, true));
            p.advance(6000);
            p.advance(2000);
            const before = ofRefs(p.sent).length;
            for (const kind of ['room', 'server']) assert.ok(ofRefs(p.sent).some((e) => e.ref.kind === kind && e.seconds === 5), `${what}: the ${kind}'s 5 s sample went while confirmed public`);
            // The socket fails; while it is away the owner makes the server invite-only.
            drop(p);
            assert.strictEqual(p.markers(), 0, `${what}, ${how}: the disconnect stops both markers`);
            p.advance(0);
            p.advance(2000);   // the batch; the reconnect (1 s) is made in it too
            const finals = ofRefs(p.sent).slice(before);
            assert.strictEqual(finals.length, 2, `${what}, ${how}: one last sample each`);
            assert.ok(finals.every((e) => e.seconds <= 8), `${what}, ${how}: only the time seen while connected`);
            const at = ofRefs(p.sent).length;
            assert.strictEqual(p.sockets.length, 2, `${what}, ${how}: it connects again`);
            rejoin(p);
            assert.strictEqual(p.markers(), 0, `${what}, ${how}: still no marker`);
            p.advance(120000);
            p.leave();
            p.advance(5000);
            assert.deepStrictEqual(ofRefs(p.sent).slice(at), [], `${what}, ${how}: no 60 s or exit sample after the disconnect`);
        }
        // A rejoin the server confirms as public opens them again.
        const p = make();
        p.open();
        p.deliver(joinedFrame(room, true));
        drop(p);
        p.advance(1000);
        assert.strictEqual(p.sockets.length, 2, `${what}: it connects again`);
        p.open();
        p.deliver(joinedFrame(room, true));
        assert.strictEqual(p.markers(), 2, `${what}: a confirmed public rejoin opens them again`);
    }
});

// ── Review of #942, 12-28 (second), point 1: a deleted channel's open tabs are told, so its opens stop ──
// Deleting a channel (or the whole server) archives its room, and the later refreshes (applyServerChange on an
// invite-only switch) skip archived rooms: before this, a tab opened on a forum or channel page went on sending
// Media the room's and the server's 60 s and exit samples. Every socket following an archived room now leaves it.

// A server owner of its own for each server below (an owner makes up to five).
let owners = 0;
async function newOwner() {
    const u = h.addUser(`privtabown${++owners}`, { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id);
    return u;
}
const formPost = (user, p, fields) => fetch(`${h.base}${p}`, { method: 'POST', redirect: 'manual', body: new URLSearchParams(fields).toString(),
    headers: { cookie: `ov_token=${user.token}`, 'content-type': 'application/x-www-form-urlencoded' } });
const actorOf = (u) => ({ id: u.id, subject_id: u.subject_id, username: u.username });

t('deleting a channel or its server tells every socket following it to leave, and a private switch afterwards reaches none', async () => {
    const forum = require('../server/rooms/community-forum');
    const servers = require('../server/rooms/servers');
    const keep = forum.list;
    forum.list = async () => ({ space: { slug: 'privtab-gone-forum', name: 'Forum' }, categories: [], threads: [] });
    try {
        const cases = [
            ['forum channel, settings form', 'forum', (o, s, ch) => formPost(o, `/s/${s.slug}/channels/${ch.channel_slug}`, { delete: '1' })],
            ['forum channel, DELETE API', 'forum', (o, s, ch) => h.http('DELETE', `/api/chat/servers/${s.slug}/channels/${ch.channel_slug}`, { token: o.token })],
            ['text channel, settings form', 'text', (o, s, ch) => formPost(o, `/s/${s.slug}/channels/${ch.channel_slug}`, { delete: '1' })],
            ['text channel, DELETE API', 'text', (o, s, ch) => h.http('DELETE', `/api/chat/servers/${s.slug}/channels/${ch.channel_slug}`, { token: o.token })],
            ['the server, settings form', 'server', (o, s) => formPost(o, `/s/${s.slug}/delete`, { confirm: '1' })],
            ['the server, DELETE API', 'server', (o, s) => h.http('DELETE', `/api/chat/servers/${s.slug}`, { token: o.token })],
        ];
        let n = 0;
        for (const [what, kind, del] of cases) {
            const owner = await newOwner();
            const s = await joinedServer(`Private Tab Gone ${++n}`, owner);
            const ch = kind === 'server' ? { slug: s.room }
                : await servers.createChannel(s.server, actorOf(owner), kind === 'forum' ? { name: `Board ${n}`, kind: 'forum', community_space: 'privtab-gone-forum' } : { name: `Talk ${n}`, kind: 'text' });
            const { ws, joined } = await follow(bob, ch.slug);
            assert.strictEqual(joined.counted, true, `${what}: the public channel counts before`);
            const r = await del(owner, s, ch);
            assert.ok([204, 303].includes(r.status), `${what}: ${r.status}`);
            const left = await ws.next((m) => m.type === 'room_left');
            assert.strictEqual(left.reason, 'deleted', `${what}: the open tab is told the channel is gone`);
            if (kind !== 'server') {
                // The owner then makes the server invite-only: the archived room is skipped, its old socket hears nothing.
                const seen = ws.all.length;
                assert.strictEqual((await h.http('PATCH', `/api/chat/servers/${s.slug}`, { token: owner.token, body: { visibility: 'private' } })).status, 200);
                await h.settle(ws);
                assert.ok(!ws.all.slice(seen).some((m) => m.room === ch.slug && m.type === 'room_access'), `${what}: no room_access for the archived room`);
            }
            // A tab that connects again cannot rejoin it.
            const again = await h.ws({ token: bob.token });
            again.sendJson({ type: 'join_room', room: ch.slug });
            const refused = await again.next((m) => m.type === 'room_error' || m.type === 'room_joined');
            assert.strictEqual(refused.type, 'room_error', `${what}: the archived room is not joined again`);
            ws.close(); again.close();
        }
    } finally { forum.list = keep; }
});

t('a rendered forum or channel page whose channel is deleted sends Media no 60 s or exit sample (the frames the server sends)', async () => {
    const r = await realPages();
    const servers = require('../server/rooms/servers');
    const config = require('../server/config');
    const forum = require('../server/rooms/community-forum');
    const keep = forum.list;
    forum.list = async () => ({ space: { slug: 'privtab-real-gone', name: 'Forum' }, categories: [], threads: [] });
    config.media.serverOpens = true;
    try {
        for (const [what, form] of [['forum', true], ['forum', false], ['channel', true], ['channel', false]]) {
            const owner = await newOwner();
            const s = await joinedServer(`Private Tab Real Gone ${what} ${form ? 'form' : 'api'}`, owner);
            const ch = await servers.createChannel(s.server, actorOf(owner), what === 'forum' ? { name: 'Board', kind: 'forum', community_space: 'privtab-real-gone' } : { name: 'Talk', kind: 'text' });
            const p = what === 'forum'
                ? runPage({ markers: r.forum, page: { openRef: { ...ROOM }, watch: ch.slug } })
                : runPage({ markers: r.channel, page: { ...roomPage().page, room: ch.slug } });
            // The page's socket is a real one: what the server sends it is delivered to the page.
            const { ws, joined } = await follow(bob, ch.slug);
            p.open();
            p.deliver(joined);
            assert.strictEqual(p.markers(), 2, `${what}: a confirmed public join opens the room and the server`);
            p.advance(6000);
            p.advance(2000);
            const seen = ws.all.length;
            const del = form ? await formPost(owner, `/s/${s.slug}/channels/${ch.channel_slug}`, { delete: '1' })
                : await h.http('DELETE', `/api/chat/servers/${s.slug}/channels/${ch.channel_slug}`, { token: owner.token });
            assert.ok([204, 303].includes(del.status), `${what}: ${del.status}`);
            await ws.next((m) => m.type === 'room_left');
            assert.strictEqual((await h.http('PATCH', `/api/chat/servers/${s.slug}`, { token: owner.token, body: { visibility: 'private' } })).status, 200);
            await h.settle(ws);
            for (const m of ws.all.slice(seen)) p.deliver(m);
            assert.strictEqual(p.markers(), 0, `${what}: the deletion stops both markers`);
            p.advance(0);
            p.advance(2000);
            const at = ofRefs(p.sent).length;
            p.advance(50000);   // 60 s on the page
            p.advance(17000);   // and exit at 77 s
            p.leave();
            p.advance(5000);
            assert.deepStrictEqual(ofRefs(p.sent).slice(at), [], `${what} (${form ? 'form' : 'API'}): no 60 s or exit sample for the room or the server`);
            ws.close();
        }
    } finally { forum.list = keep; config.media.serverOpens = false; }
});

// ── Review of #942 on d70dbdc1 ──

/** The server's end of bob's socket following `roomId` (one per case). */
function serverEnd(roomId) {
    const found = [...h.chatServer.clients].filter(([, c]) => c.roomId != null && Number(c.roomId) === Number(roomId) && c.user && c.user.id === bob.id);
    assert.strictEqual(found.length, 1, 'one socket of bob follows the room');
    return found[0][0];
}
/** Its send buffer reads as full (262,145 bytes, over MAX_SEND_BACKPRESSURE): sendTo() drops every frame for it. */
function fillBuffer(end) { Object.defineProperty(end, 'bufferedAmount', { configurable: true, get: () => 256 * 1024 + 1 }); }
const closedOf = (ws) => new Promise((r) => { if (ws.readyState === 3) r(); else ws.once('close', r); });
// bob joins a server for every case: the per-minute join limit starts over for each test below.
const freshLimits = () => require('../server/net/actor-limits').limits.reset();

// Point 1: a tab whose socket's buffer is full when the room is archived (or made private, or it is removed) cannot be
// sent room_left or counted: false; sendTo() dropped it and the socket stayed open with its subscription cleared, so
// a later invite-only switch reached nobody. Such a socket is now cut: the page pauses its markers on close and, on
// joining again, is refused.
t('point 1: a socket too full to hear room_left, or counted: false, is cut, never left open and silent', async () => {
    freshLimits();
    const WebSocket = require('ws');
    const servers = require('../server/rooms/servers');
    const cases = [
        ['channel, settings form', 'text', (o, s, ch) => formPost(o, `/s/${s.slug}/channels/${ch.channel_slug}`, { delete: '1' })],
        ['channel, DELETE API', 'text', (o, s, ch) => h.http('DELETE', `/api/chat/servers/${s.slug}/channels/${ch.channel_slug}`, { token: o.token })],
        ['server, settings form', 'server', (o, s) => formPost(o, `/s/${s.slug}/delete`, { confirm: '1' })],
        ['server, DELETE API', 'server', (o, s) => h.http('DELETE', `/api/chat/servers/${s.slug}`, { token: o.token })],
        ['server made invite-only, PATCH API', 'private', (o, s) => h.http('PATCH', `/api/chat/servers/${s.slug}`, { token: o.token, body: { visibility: 'private' } })],
        ['server made invite-only, settings form', 'private', (o, s) => formPost(o, `/s/${s.slug}/settings`, { visibility: 'private' })],
    ];
    let n = 0;
    for (const [what, kind, act] of cases) {
        const owner = await newOwner();
        const s = await joinedServer(`Full Buffer ${++n}`, owner);
        const ch = kind === 'text' ? await servers.createChannel(s.server, actorOf(owner), { name: `Full ${n}`, kind: 'text' })
            : await h.db.get('SELECT * FROM rooms WHERE slug = ?', [s.room]);
        const { ws, joined } = await follow(bob, ch.slug);
        assert.strictEqual(joined.counted, true, `${what}: counted before`);
        const end = serverEnd(ch.id);
        const closed = closedOf(ws);
        fillBuffer(end);
        const r = await act(owner, s, ch);
        assert.ok([200, 204, 303].includes(r.status), `${what}: ${r.status}`);
        assert.notStrictEqual(end.readyState, WebSocket.OPEN, `${what}: the socket that could not be told is cut`);
        await closed;
        assert.ok(!ws.all.some((m) => m.type === 'room_access' && m.counted === true && m.room === ch.slug), `${what}: never told it still counts`);
    }
    // A member removed (removeFromRoom, the role and block routes): the same rule.
    const owner = await newOwner();
    const s = await joinedServer('Full Buffer Removed', owner);
    const ch = await h.db.get('SELECT * FROM rooms WHERE slug = ?', [s.room]);
    const { ws } = await follow(bob, ch.slug);
    const end = serverEnd(ch.id);
    const closed = closedOf(ws);
    fillBuffer(end);
    assert.strictEqual(h.chatServer.removeFromRoom(ch.id, bob.id), 1);
    assert.notStrictEqual(end.readyState, WebSocket.OPEN, 'removed: the socket that could not be told is cut');
    await closed;
});

// Point 2: deleting a whole server read its rooms a second time after the archive committed; that read failing made
// the request fail with the server archived (a retry finds nothing) and no open tab told. The rooms the archive read
// in its own transaction are the ones told.
t('point 2: a failed room read after the server archive commits neither fails the request nor leaves its tabs untold', async () => {
    freshLimits();
    const database = require('../server/db/database');
    const keep = database.all;
    let armed = false, failed = 0;
    database.all = async function (sql, ...rest) {
        const q = String(sql);
        // The archive's own read, in its transaction: from then on the next read of the server's rooms fails once.
        if (/^SELECT id, channel_slug FROM rooms WHERE server_id = \?$/.test(q)) { const out = await keep.call(this, sql, ...rest); armed = true; return out; }
        if (armed && !failed && /^SELECT [\w, ]+ FROM rooms WHERE server_id = \?$/.test(q)) { failed++; throw new Error('injected: room lookup failed'); }
        return await keep.call(this, sql, ...rest);
    };
    try {
        for (const [what, del] of [
            ['DELETE API', (o, s) => h.http('DELETE', `/api/chat/servers/${s.slug}`, { token: o.token })],
            ['settings form', (o, s) => formPost(o, `/s/${s.slug}/delete`, { confirm: '1' })],
        ]) {
            armed = false; failed = 0;
            const owner = await newOwner();
            const s = await joinedServer(`Archive Lookup ${what}`, owner);
            const { ws, joined } = await follow(bob, s.room);
            assert.strictEqual(joined.counted, true);
            const r = await del(owner, s);
            assert.ok(armed, `${what}: the archive read its rooms in its transaction`);
            assert.ok([204, 303].includes(r.status), `${what}: the request succeeds (${r.status})`);
            const left = await ws.next((m) => m.type === 'room_left');
            assert.strictEqual(left.reason, 'deleted', `${what}: the open tab is told`);
            ws.close();
        }
    } finally { database.all = keep; }
});

// Point 3: a join that had found the room and was still waiting for its access when the room was archived (or made
// private) was missed by closeRoom / refreshRoomAccess, then subscribed and was told counted: true from the old row.
// The join reads the room again after subscribing.
t('point 3: a join already waiting for access when its room is archived or made private is refused or not counted', async () => {
    freshLimits();
    const rooms = require('../server/rooms/rooms');
    const servers = require('../server/rooms/servers');
    const keep = rooms.access;
    let hook = null;
    rooms.access = async function (room, user) {
        const out = await keep.call(this, room, user);
        if (hook && user && user.id === bob.id && Number(room.id) === Number(hook.id)) { const run = hook.run; hook = null; await run(); }
        return out;   // the answer from before the change, as the waiting join had it
    };
    try {
        const standalone = async (name, member) => {
            const r = await h.http('POST', '/api/chat/rooms', { token: ann.token, body: { name, visibility: 'public' } });
            assert.strictEqual(r.status, 201, r.text);
            if (member) assert.strictEqual((await h.http('POST', `/api/chat/rooms/${r.body.room.slug}/join`, { token: bob.token, body: {} })).status, 200);
            return await h.db.get('SELECT * FROM rooms WHERE slug = ?', [r.body.room.slug]);
        };
        const cases = [
            ['channel deleted (DELETE API)', 'refused', async () => {
                const o = await newOwner(); const s = await joinedServer('Late Join Channel', o);
                const ch = await servers.createChannel(s.server, actorOf(o), { name: 'Late', kind: 'text' });
                return { room: ch, run: async () => assert.strictEqual((await h.http('DELETE', `/api/chat/servers/${s.slug}/channels/${ch.channel_slug}`, { token: o.token })).status, 204) };
            }],
            ['channel deleted (settings form)', 'refused', async () => {
                const o = await newOwner(); const s = await joinedServer('Late Join Form', o);
                const ch = await servers.createChannel(s.server, actorOf(o), { name: 'Late', kind: 'text' });
                return { room: ch, run: async () => assert.strictEqual((await formPost(o, `/s/${s.slug}/channels/${ch.channel_slug}`, { delete: '1' })).status, 303) };
            }],
            ['server deleted', 'refused', async () => {
                const o = await newOwner(); const s = await joinedServer('Late Join Server', o);
                const ch = await h.db.get('SELECT * FROM rooms WHERE slug = ?', [s.room]);
                return { room: ch, run: async () => assert.strictEqual((await h.http('DELETE', `/api/chat/servers/${s.slug}`, { token: o.token })).status, 204) };
            }],
            ['room made private, a member', 'uncounted', async () => {
                const room = await standalone('Late Join Member', true);
                return { room, run: async () => assert.strictEqual((await h.http('PATCH', `/api/chat/rooms/${room.slug}`, { token: ann.token, body: { visibility: 'private' } })).status, 200) };
            }],
            ['room made private, not a member', 'refused', async () => {
                const room = await standalone('Late Join Guest', false);
                return { room, run: async () => assert.strictEqual((await h.http('PATCH', `/api/chat/rooms/${room.slug}`, { token: ann.token, body: { visibility: 'private' } })).status, 200) };
            }],
        ];
        for (const [what, expect, make] of cases) {
            const { room, run } = await make();
            hook = { id: room.id, run };
            const ws = await h.ws({ token: bob.token });
            ws.sendJson({ type: 'join_room', room: room.slug });
            const answer = await ws.next((m) => m.type === 'room_joined' || m.type === 'room_error');
            assert.strictEqual(hook, null, `${what}: the change ran while the join waited`);
            if (expect === 'refused') {
                assert.strictEqual(answer.type, 'room_error', `${what}: the join is refused (${JSON.stringify(answer)})`);
                assert.strictEqual(answer.code, 'rooms.not_found');
                assert.ok(![...h.chatServer.clients.values()].some((c) => c.user && c.user.id === bob.id && Number(c.roomId) === Number(room.id)), `${what}: not subscribed`);
            } else {
                assert.strictEqual(answer.type, 'room_joined', what);
                assert.strictEqual(answer.counted, false, `${what}: the page is told it does not count`);
            }
            await h.settle(ws);
            assert.ok(!ws.all.some((m) => (m.type === 'room_joined' || m.type === 'room_access') && m.counted === true), `${what}: never told counted: true`);
            ws.close();
        }
    } finally { rooms.access = keep; hook = null; }
});

t.run(async () => { if (media) await new Promise((r) => media.close(r)); if (h && h.close) await h.close(); });
