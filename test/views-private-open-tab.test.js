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
 *     its markers the same way.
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
async function joinedServer(name) {
    const r = await h.http('POST', '/api/chat/servers', { token: ann.token, body: { name } });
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
        assert.ok(pub.text.includes(`data-ov-view-open="chat:room:${room.id}"`), 'and carries its room\'s open');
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
const MARKERS = [{ 'data-ov-view-open': 'chat:room:41', 'data-ov-view-site': 'chat' }, { 'data-ov-view-open': 'chat:server:privtab', 'data-ov-view-site': 'chat' }];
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

t.run(async () => { if (media) await new Promise((r) => media.close(r)); if (h && h.close) await h.close(); });
