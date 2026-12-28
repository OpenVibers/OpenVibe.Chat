'use strict';
/**
 * A chat room on any website (server/web/room-embed-pages.js): only public rooms embed (not private ones, Vibe chats or
 * server channels); the frame may sit on any site; a person signs in through a window and the frame collects their
 * token once with a ticket; with it the socket joins the room as them and they post; anyone reads live; the owner's
 * room settings give the tag.
 */
const assert = require('assert');
const crypto = require('crypto');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('room embed');
const SITE = 'https://openvibe.chat';
let h, ann, bob, cat, zed;
const page = (path, u, opts = {}) => fetch(`${h.base}${path}`, { redirect: 'manual', ...opts, headers: { ...(u ? { cookie: `ov_token=${u.token}` } : {}), ...(opts.headers || {}) } })
    .then(async (r) => ({ status: r.status, text: await r.text(), headers: r.headers }));
const ticket = () => crypto.randomBytes(32).toString('base64url');
const collect = (tk) => fetch(`${h.base}/embed/ticket`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket: tk }) })
    .then(async (r) => ({ status: r.status, body: await r.json() }));

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE } });
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    // Cat and Zed have no subject and no username the shared items renderer can look up (items.js USERNAME), so their
    // names wear Live's decor from the row; Ann's is marked and dressed by the renderer from Inventory (main's rule).
    cat = h.addUser('cat!');
    zed = h.addUser('zed!');
    for (const u of [ann, bob, cat, zed]) await h.ctx.upsertUser(h.live.users.get(u.id));
    // Decor is set before anyone posts: the cosmetic cache warms on the first post and would hold {} otherwise.
    h.live.decor.set(Number(ann.id), { cosmetic: { nameFX: { itemId: 'fx_rainbow', cssClass: 'name-fx-rainbow' }, hatFX: { itemId: 'hat_crown', hatChar: '👑', animated: 'pulse' }, badgeFX: { mediaId: 'med_01JZ00000000000000000000B1' } }, tag: null });
    h.live.decor.set(Number(zed.id), { cosmetic: { nameFX: { itemId: 'fx_rainbow', cssClass: 'name-fx-rainbow' }, hatFX: { itemId: 'hat_crown', hatChar: '👑', animated: 'pulse' }, badgeFX: { mediaId: 'med_01JZ00000000000000000000B1' } }, tag: null });
    h.live.decor.set(Number(cat.id), { cosmetic: { nameFX: { itemId: 'x', cssClass: 'evil" onload="x' }, hatFX: { itemId: 'y', hatChar: '<b>' } }, tag: null });
    assert.strictEqual((await h.http('POST', '/api/chat/rooms', { token: ann.token, body: { name: 'Pixel Fans', slug: 'pixel-fans' } })).status, 201);
    assert.strictEqual((await h.http('POST', '/api/chat/rooms', { token: ann.token, body: { name: 'Secret Club', slug: 'secret-club', visibility: 'private' } })).status, 201);
    await h.http('POST', '/api/chat/rooms/pixel-fans/messages', { token: ann.token, body: { message: 'Welcome! New lamps on https://pixellamp.example/new' } });
});

t('only a public room embeds, on any site, with its latest messages', async () => {
    const r = await page('/embed/room/pixel-fans');
    assert.strictEqual(r.status, 200);
    assert.ok(/frame-ancestors \*/.test(r.headers.get('content-security-policy')));
    assert.ok(r.text.includes('data-room="pixel-fans"') && r.text.includes('Welcome! New lamps on https://pixellamp.example/new'));
    assert.ok(r.text.includes('Sign in with OpenVibe to chat') && !r.text.includes('data-close'), 'inline: no close button');
    assert.ok((await page('/embed/room/pixel-fans?bubble=1')).text.includes('data-close'), 'in a bubble it closes');
    assert.strictEqual((await page('/embed/room/secret-club')).status, 404, 'private rooms stay home');
    const vibe = (await h.http('POST', '/api/chat/vibe', { token: ann.token, body: { message: 'hi' } })).body;
    if (vibe && vibe.room) assert.strictEqual((await page(`/embed/room/${vibe.room.slug}`)).status, 404, 'a Vibe chat is private');
    assert.strictEqual((await page('/embed/room/no-such-room')).status, 404);
});

// The frame's first page, one <li> per line, found by its words.
const rowOf = (html, words) => (html.match(/<li class="re-msg[^"]*"[^>]*>[\s\S]*?<\/li>/g) || []).find((li) => li.includes(words)) || '';

t('names in the frame wear their decor: a marked name is the shared renderer\'s, a name it cannot look up wears Live\'s', async () => {
    for (const u of [cat, zed]) assert.strictEqual((await h.http('POST', '/api/chat/rooms/pixel-fans/join', { token: u.token })).status, 200);
    assert.strictEqual((await h.http('POST', '/api/chat/rooms/pixel-fans/messages', { token: ann.token, body: { message: 'decorated hello' } })).status, 201);
    assert.strictEqual((await h.http('POST', '/api/chat/rooms/pixel-fans/messages', { token: cat.token, body: { message: 'plain hello' } })).status, 201);
    assert.strictEqual((await h.http('POST', '/api/chat/rooms/pixel-fans/messages', { token: zed.token, body: { message: 'unmarked hello' } })).status, 201);
    const r = await page('/embed/room/pixel-fans');
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('/shared/items.css') && r.text.includes('/shared/items.js'), 'the frame loads the shared items renderer and the styles it draws with');
    // Ann has a subject: the server marks her name and leaves what she wears to items.js (Inventory), as chat.js does.
    const annRow = rowOf(r.text, 'decorated hello');
    assert.ok(annRow.includes(`data-user="${ann.id}"`) && annRow.includes(`<b class="re-name" data-ov-subject="${ann.subject_id}">Ann</b>`), annRow);
    assert.ok(!/ov-fx|ov-hat|ov-badge/.test(annRow), 'a marked name is not drawn from Live\'s row as well: one source per name');
    // Zed cannot be looked up: the server draws Live's decor from the row, in the shape OpenVibeItems.apply draws.
    const zedRow = rowOf(r.text, 'unmarked hello');
    assert.ok(zedRow.includes('<img class="ov-badge" src="https://openvibe.media/o/med_01JZ00000000000000000000B1?w=64&amp;fmt=webp"'), zedRow);
    assert.ok(zedRow.includes('<span class="ov-hat ov-hat-pulse" aria-hidden="true">👑</span><b class="re-name ov-fx name-fx-rainbow">Zed!</b>'), 'badge, then hat, then the name with its effect');
    assert.ok(zedRow.indexOf('ov-badge') < zedRow.indexOf('ov-hat'), 'the community badge leads');
    // Cat's decor is malformed: the class is refused, the hat glyph is text.
    const catRow = rowOf(r.text, 'plain hello');
    assert.ok(!r.text.includes('evil" onload="x') && catRow.includes('<b class="re-name">Cat!</b>'), 'a malformed effect class is refused, never printed raw');
    assert.ok(catRow.includes('<span class="ov-hat" aria-hidden="true">&lt;b&gt;</span>') && !catRow.includes('<span class="ov-hat" aria-hidden="true"><b></span>'), 'a markup hat glyph is escaped text, not an element');
});

t('in the frame each name has one source: Live\'s announcement, else Inventory for a marked name, else Live\'s row', async () => {
    const fs = require('fs');
    const path = require('path');
    const vm = require('vm');
    const { parseHTML } = require('linkedom');
    const r = await page('/embed/room/pixel-fans');
    const { document } = parseHTML(r.text);
    // Inventory (through Network's frame relay) says Ann wears neon; Live's row says rainbow. A username is never found.
    const asked = [];
    const fetch = async (url) => {
        asked.push(String(url));
        const json = async () => (String(url).includes('/items/equipped') ? { equipped: [{ subject: ann.subject_id, slots: { 'live.name_effect': { token: 'name-fx-neon' } } }] }
            : String(url).includes('/people/subjects') ? { subjects: {} } : String(url).includes('/items/definitions') ? { definitions: [] } : { messages: [] });
        return { ok: true, status: 200, json };
    };
    let socket = null;
    function WebSocket() { socket = this; this.send = () => {}; this.close = () => {}; }
    const win = { document, fetch, WebSocket, localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, parent: { postMessage() {} }, addEventListener() {}, open() {} };
    const run = (file) => vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
        window: win, document, fetch, WebSocket, Event: class {}, location: { protocol: 'http:', host: 'chat.test', pathname: '/embed/room/pixel-fans', hash: '' },
        history: { replaceState() {} }, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, console,
    });
    run(path.join(path.dirname(require.resolve('openvibe-shared/package.json')), 'items.js'));
    run(path.join(__dirname, '..', 'public', 'web', 'room-embed.js'));
    assert.ok(socket, 'the frame opened its socket');
    const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate); };
    await settle();
    const rows = (who) => [...document.querySelectorAll(`.re-msg[data-user="${who.id}"]`)];
    const nameIn = (li) => li.querySelector('.re-name');
    const before = (li) => [...li.children].filter((c) => c.classList.contains('ov-hat') || c.classList.contains('ov-badge')).map((c) => c.className);
    const frame = (m) => socket.onmessage({ data: JSON.stringify(m) });
    const line = (u, id, message, extra = {}) => frame({ type: 'room_message', room: 'pixel-fans', message: { id, user_id: Number(u.id), username: u.username, display_name: u.display_name, subject: u.subject_id || null, message, ai_member_id: null, ...extra } });
    const RAINBOW = { nameFX: { itemId: 'fx_rainbow', cssClass: 'name-fx-rainbow' }, hatFX: { itemId: 'hat_crown', hatChar: '👑', animated: 'pulse' }, badgeFX: { mediaId: 'med_01JZ00000000000000000000B1' } };

    // The first page: Ann dressed by Inventory, Zed by the server from Live's row.
    assert.ok(asked.some((u) => u.includes('/items/equipped') && u.includes(ann.subject_id)), 'the frame asks Inventory about the marked names');
    for (const li of rows(ann)) assert.ok(nameIn(li).classList.contains('name-fx-neon') && !nameIn(li).classList.contains('name-fx-rainbow'), nameIn(li).outerHTML);
    for (const li of rows(zed)) assert.ok(nameIn(li).classList.contains('name-fx-rainbow'), nameIn(li).outerHTML);

    // Live lines: Ann's row carries Live's rainbow, but her name is Inventory's (neon); Zed's wears Live's row.
    line(ann, 90001, 'ann live', RAINBOW);
    line(zed, 90002, 'zed live', RAINBOW);
    line(cat, 90003, 'cat live', { nameFX: { cssClass: 'evil" onload="x' }, hatFX: { hatChar: '<b>' } });
    await settle();
    const annLive = document.querySelector('[data-id="90001"]'), zedLive = document.querySelector('[data-id="90002"]'), catLive = document.querySelector('[data-id="90003"]');
    assert.strictEqual(nameIn(annLive).getAttribute('data-ov-subject'), ann.subject_id);
    assert.ok(nameIn(annLive).classList.contains('name-fx-neon') && !annLive.innerHTML.includes('rainbow') && before(annLive).length === 0, annLive.outerHTML);
    assert.deepStrictEqual(before(zedLive), ['ov-badge', 'ov-hat ov-hat-pulse'], zedLive.outerHTML);
    assert.ok(nameIn(zedLive).classList.contains('ov-fx') && nameIn(zedLive).classList.contains('name-fx-rainbow') && nameIn(zedLive).textContent === 'Zed!', zedLive.outerHTML);
    assert.strictEqual(nameIn(catLive).className, 're-name', 'a malformed class is refused');
    assert.ok(!catLive.querySelector('.ov-hat b') && catLive.querySelector('.ov-hat').textContent === '<b>', 'a markup hat glyph is text');

    // Live announces Zed's new decor: every Zed line, the server's and the live one, is redrawn in place (no second hat).
    frame({ type: 'decor-updated', user_id: Number(zed.id), decor: { nameFX: { itemId: 'fx_neon', cssClass: 'name-fx-neon' } } });
    await settle();
    for (const li of rows(zed)) {
        assert.ok(nameIn(li).classList.contains('name-fx-neon') && !nameIn(li).classList.contains('name-fx-rainbow'), li.outerHTML);
        assert.deepStrictEqual(before(li), [], 'the old hat and badge are gone');
    }
    // And a later Zed line still carrying the old decor on its row wears the announced set.
    line(zed, 90004, 'zed after', RAINBOW);
    await settle();
    const after = document.querySelector('[data-id="90004"]');
    assert.ok(nameIn(after).classList.contains('name-fx-neon') && before(after).length === 0, after.outerHTML);
});

t('signing in from the frame: the window keeps the ticket out of every address, binds it, the frame collects the token once', async () => {
    const tk = ticket();
    assert.deepStrictEqual(await collect(tk), { status: 202, body: { pending: true } });
    const anon = await page('/embed/signin');
    assert.ok(anon.status === 200 && anon.text.includes("/auth/login?next=") && anon.text.includes('location.hash'), 'the window sends a stranger to sign in, keeping the ticket itself');
    assert.ok(/frame-ancestors 'none'/.test(anon.headers.get('content-security-policy')) && anon.headers.get('cache-control') === 'no-store');
    assert.ok((await page('/embed/signin', ann)).text.includes('Signing you in as Ann'));
    const bind = (u, body, origin = SITE) => page('/embed/bind', u, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) });
    assert.strictEqual((await bind(null, { ticket: tk })).status, 401, 'only a signed-in person binds');
    assert.strictEqual((await bind(ann, { ticket: tk }, 'https://elsewhere.example')).status, 403, 'and only from openvibe.chat');
    assert.strictEqual((await bind(ann, { ticket: 'short' })).status, 400);
    assert.strictEqual((await bind(ann, { ticket: tk })).status, 200);
    assert.deepStrictEqual(await collect(tk), { status: 200, body: { token: ann.token } });
    assert.deepStrictEqual(await collect(tk), { status: 202, body: { pending: true } }, 'once');
    assert.strictEqual((await collect('short')).status, 400);
});

t('with the token the socket joins as them: a newcomer joins, posts, and everyone reading sees it', async () => {
    const reader = await h.ws({});
    reader.sendJson({ type: 'join_room', room: 'pixel-fans' });
    const r = await reader.next((m) => m.type === 'room_joined');
    assert.strictEqual(r.can.post, false, 'anyone reads, nobody anonymous writes');
    const tk = ticket();
    await page('/embed/bind', bob, { method: 'POST', headers: { 'content-type': 'application/json', origin: SITE }, body: JSON.stringify({ ticket: tk }) });
    const token = (await collect(tk)).body.token;
    const writer = await h.ws({});
    writer.sendJson({ type: 'join_room', room: 'pixel-fans', token });
    const first = await writer.next((m) => m.type === 'room_joined');
    assert.deepStrictEqual([first.role, first.can.post], [null, false], 'not a member yet');
    assert.strictEqual((await h.http('POST', '/api/chat/rooms/pixel-fans/join', { token })).status, 200);
    writer.sendJson({ type: 'join_room', room: 'pixel-fans', token });
    const joined = await writer.next((m) => m.type === 'room_joined' && m.can.post);
    assert.strictEqual(joined.role, 'member');
    writer.sendJson({ type: 'room_message', message: 'Hi from a fan site!' });
    const got = await reader.next((m) => m.type === 'room_message' && m.message.message === 'Hi from a fan site!');
    assert.strictEqual(got.message.username, 'bob');
    reader.close(); writer.close();
});

t('live and reconnect delivery wear the same decor: the socket broadcast and the HTTP backfill, unequipped names plain', async () => {
    const reader = await h.ws({});
    reader.sendJson({ type: 'join_room', room: 'pixel-fans' });
    await reader.next((m) => m.type === 'room_joined');
    const writer = await h.ws({});
    writer.sendJson({ type: 'join_room', room: 'pixel-fans', token: ann.token });
    await writer.next((m) => m.type === 'room_joined' && m.can.post);
    writer.sendJson({ type: 'room_message', message: 'live decor line' });
    const got = await reader.next((m) => m.type === 'room_message' && m.message.message === 'live decor line');
    assert.ok(got.message.nameFX && got.message.nameFX.cssClass === 'name-fx-rainbow', 'the live broadcast carries her name effect');
    assert.ok(got.message.hatFX && got.message.hatFX.hatChar === '👑', 'and her hat');
    assert.ok(got.message.badgeFX && got.message.badgeFX.mediaId === 'med_01JZ00000000000000000000B1', 'and her community badge');
    reader.close(); writer.close();
    // Reconnect backfill over HTTP — the embed frame's catch-up fetch after a socket drop.
    const back = await h.http('GET', '/api/chat/rooms/pixel-fans/messages?after=0');
    assert.strictEqual(back.status, 200);
    const live = back.body.messages.find((m) => m.message === 'live decor line');
    assert.ok(live && live.nameFX && live.nameFX.cssClass === 'name-fx-rainbow' && live.hatFX && live.badgeFX, 'the backfill carries the same decor');
    assert.strictEqual((await h.http('POST', '/api/chat/rooms/pixel-fans/join', { token: bob.token })).status, 200);
    assert.strictEqual((await h.http('POST', '/api/chat/rooms/pixel-fans/messages', { token: bob.token, body: { message: 'bob plain line' } })).status, 201);
    const back2 = await h.http('GET', '/api/chat/rooms/pixel-fans/messages?after=0');
    const plain = back2.body.messages.find((m) => m.message === 'bob plain line');
    assert.ok(plain && !plain.nameFX && !plain.hatFX && !plain.badgeFX, 'an unequipped name stays plain');
});

t('the frame takes the visitor\'s light or dark and motion before its first paint, for every name it draws', async () => {
    const fs = require('fs');
    const path = require('path');
    const vm = require('vm');
    const r = await page('/embed/room/pixel-fans');
    const head = r.text.slice(0, r.text.indexOf('</head>'));
    const tag = /<script src="(\/web\/room-embed-mode\.js\?v=[^"]+)"><\/script>/.exec(head);
    assert.ok(tag, 'the mode script is in <head>, neither deferred nor async: it runs before the first page of names is painted');
    assert.ok(head.indexOf(tag[0]) < head.indexOf('items.css'), 'and before the effects\' styles');
    assert.strictEqual((await fetch(`${h.base}${tag[1]}`)).status, 200);
    // It sets what openvibe-shared items.css keys a light page's effects on, by the question embed.css asks for its ground.
    const script = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'room-embed-mode.js'), 'utf8');
    const run = (wants) => {
        const attrs = {}, listeners = {};
        const html = { setAttribute: (k, v) => { attrs[k] = String(v); }, removeAttribute: (k) => { delete attrs[k]; } };
        const matchMedia = (q) => ({ get matches() { return !!wants[q]; }, addEventListener: (type, fn) => { listeners[q] = fn; } });
        vm.runInNewContext(script, { document: { documentElement: html }, window: { matchMedia } });
        return { attrs, change: (q, on) => { wants[q] = on; listeners[q](); } };
    };
    const DARK = '(prefers-color-scheme: dark)', CALM = '(prefers-reduced-motion: reduce)';
    const light = run({});
    assert.deepStrictEqual(light.attrs, { 'data-theme-mode': 'light' }, 'a light page gets the light depth of every effect (about 4.5:1 on white), not the dark one');
    const dark = run({ [DARK]: true });
    assert.deepStrictEqual(dark.attrs, { 'data-theme-mode': 'dark' });
    const calm = run({ [CALM]: true });
    assert.deepStrictEqual(calm.attrs, { 'data-theme-mode': 'light', 'data-ov-motion': 'off' }, 'less motion asked: nothing loops');
    calm.change(DARK, true); calm.change(CALM, false);
    assert.deepStrictEqual(calm.attrs, { 'data-theme-mode': 'dark' }, 'both follow the system when it changes');
    const bare = { attrs: {} };
    vm.runInNewContext(script, { document: { documentElement: { setAttribute: (k, v) => { bare.attrs[k] = v; }, removeAttribute() {} } }, window: {} });
    assert.deepStrictEqual(bare.attrs, { 'data-theme-mode': 'light' }, 'no matchMedia: the light ground embed.css then shows');
    // With motion off, a name's effect and hat stop in the frame, whichever path drew it (the server's page, a live line, a catch-up).
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'embed.css'), 'utf8');
    assert.match(css, /html\[data-ov-motion=off\] \.re-msg :is\(\.ov-fx, \.ov-fx \*, \.ov-hat\)/);
    assert.match(css, /:is\(\.ov-fx, \.ov-fx \*\)::after \{ animation: none !important;/);
});

t('the first page asks Live for cosmetics once under one deadline, whether the cache is failing, slow or warm', async () => {
    // Fay's name cannot be looked up by the shared renderer, so the server draws what Live's row says she wears.
    const fay = h.addUser('fay!');
    await h.ctx.upsertUser(h.live.users.get(fay.id));
    h.live.decor.set(Number(fay.id), { cosmetic: { nameFX: { itemId: 'fx_neon', cssClass: 'name-fx-neon' } }, tag: null });
    const FAY = Number(fay.id);
    let reads = 0;
    // Live erring while Fay posts keeps her cold for the pages below.
    h.live.onDecor = async (asked) => (asked.includes(FAY) ? 'fail' : undefined);
    assert.strictEqual((await h.http('POST', '/api/chat/rooms', { token: ann.token, body: { name: 'Neon Corner', slug: 'neon-corner' } })).status, 201);
    assert.strictEqual((await h.http('POST', '/api/chat/rooms/neon-corner/join', { token: fay.token })).status, 200);
    assert.strictEqual((await h.http('POST', '/api/chat/rooms/neon-corner/messages', { token: fay.token, body: { message: 'neon hello' } })).status, 201);
    await h.ctx.ensureDecor([FAY]);   // the post's own background read (if still on its way) is done before counting

    // Failing: one read, the page at once, her name plain.
    h.live.onDecor = async (asked) => { if (!asked.includes(FAY)) return undefined; reads++; return 'fail'; };
    let r = await page('/embed/room/neon-corner');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(reads, 1, 'a failing Live is asked once for the page');
    assert.ok(r.text.includes('neon hello') && !r.text.includes('name-fx-neon'));

    // Slow: the first read hangs; any further one would answer at once (so a second read shows in the count, not as a hang).
    reads = 0;
    let release;
    const held = new Promise((res) => { release = res; });
    h.live.onDecor = async (asked) => { if (!asked.includes(FAY)) return undefined; if (++reads === 1) await held; return undefined; };
    const started = Date.now();
    r = await page('/embed/room/neon-corner');
    const took = Date.now() - started;
    assert.strictEqual(r.status, 200);
    assert.strictEqual(reads, 1, 'cosmetics are fetched once for the first page, not again after the deadline');
    assert.ok(took < 1500 + 1000, `one 1.5 s deadline for the page (took ${took} ms)`);
    assert.ok(r.text.includes('neon hello') && !r.text.includes('name-fx-neon'), 'past the deadline her name is plain');

    // Warm: the slow read lands; the next page asks nothing and wears it.
    release();
    await h.ctx.ensureDecor([FAY]);   // joins the read already on its way
    assert.strictEqual(reads, 1, 'a read on its way is shared, not repeated');
    r = await page('/embed/room/neon-corner');
    assert.strictEqual(reads, 1, 'a warm cache asks Live nothing');
    assert.ok(r.text.includes('<b class="re-name ov-fx name-fx-neon">Fay!</b>'), 'and her name wears her effect');
    h.live.onDecor = null;
});

t('a slow author\'s cosmetics never hold a line back: lines go out as committed in either send order, and a reconnect loses none', async () => {
    const dan = h.addUser('dan', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(dan.id));
    h.live.decor.set(Number(dan.id), { cosmetic: { nameFX: { itemId: 'fx_fire', cssClass: 'name-fx-fire' } }, tag: null });
    const DAN = Number(dan.id);
    assert.strictEqual((await h.http('POST', '/api/chat/rooms/pixel-fans/join', { token: dan.token })).status, 200);
    // Live holds every read of Dan's cosmetics until the end; `asked` tells when one more read of them starts.
    let release, onAsk = () => {};
    const held = new Promise((res) => { release = res; });
    h.live.onDecor = async (asked) => { if (!asked.includes(DAN)) return undefined; onAsk(); await held; return undefined; };
    const nextAsk = () => new Promise((res) => { onAsk = res; });
    const joined = async (token) => {
        const s = await h.ws({});
        s.sendJson({ type: 'join_room', room: 'pixel-fans', ...(token ? { token } : {}) });
        await s.next((m) => m.type === 'room_joined' && (!token || m.can.post));
        return s;
    };
    let reader = await joined(null);
    const slow = await joined(dan.token), fast = await joined(ann.token);
    const arrived = [];
    const lineOf = (s, text) => s.next((m) => m.type === 'room_message' && m.message.message === text, 5000)
        .then((m) => { arrived.push(m.message); return m.message; });

    // Slow author first: their line is committed (Live is being asked, or the line is already out) before the fast one is sent.
    const s1 = lineOf(reader, 'dan first'), f1 = lineOf(reader, 'ann second');
    const asked1 = nextAsk();
    slow.sendJson({ type: 'room_message', message: 'dan first' });
    await Promise.race([asked1, s1]);
    fast.sendJson({ type: 'room_message', message: 'ann second' });
    const [a1, b1] = await Promise.all([s1, f1]);
    assert.ok(a1.id < b1.id, 'the slow author\'s line was committed first');
    const firstSeen1 = arrived[0];
    assert.strictEqual(firstSeen1.id, a1.id, 'and reaches readers first: a newer line does not overtake it');
    assert.ok(!a1.nameFX, 'it goes out plain while Live is slow');

    // Fast author first.
    arrived.length = 0;
    const f2 = lineOf(reader, 'ann first'), s2 = lineOf(reader, 'dan second');
    fast.sendJson({ type: 'room_message', message: 'ann first' });
    await f2;
    slow.sendJson({ type: 'room_message', message: 'dan second' });
    const b2 = await f2, a2 = await s2;
    assert.ok(b2.id < a2.id);
    assert.deepStrictEqual(arrived.map((m) => m.id), [b2.id, a2.id]);

    // Reconnect as the frame does: the socket drops right after its first line of each round, the frame comes back and
    // catches up after the newest id it had seen. Nothing committed is lost.
    release();
    reader.close();
    reader = await joined(null);
    for (const [cursor, want] of [[firstSeen1.id, [a1.id, b1.id]], [b2.id, [b2.id, a2.id]]]) {
        const back = await h.http('GET', `/api/chat/rooms/pixel-fans/messages?after=${cursor}`);
        assert.strictEqual(back.status, 200);
        const have = new Set([cursor, ...back.body.messages.map((m) => m.id)]);
        for (const id of want) assert.ok(have.has(id), `line ${id} is shown after the reconnect`);
    }
    const caught = (await h.http('GET', `/api/chat/rooms/pixel-fans/messages?after=${b1.id}`)).body.messages.find((m) => m.id === a2.id);
    assert.ok(caught && caught.nameFX && caught.nameFX.cssClass === 'name-fx-fire', 'once Live answers, the catch-up wears his effect');
    const s3 = reader.next((m) => m.type === 'room_message' && m.message.message === 'dan warm');
    slow.sendJson({ type: 'room_message', message: 'dan warm' });
    assert.strictEqual((await s3).message.nameFX.cssClass, 'name-fx-fire', 'and so does his next live line');
    h.live.onDecor = null;
    reader.close(); slow.close(); fast.close();
});

t('the tag: widget.js knows rooms (bubble or inline), and the owner\'s settings give it', async () => {
    const js = await (await fetch(`${h.base}/widget.js`)).text();
    assert.ok(js.includes("'/embed/room/'") && js.includes('data-target'));
    const settings = await page('/r/pixel-fans/settings', ann);
    assert.ok(settings.text.includes('Put this room on your site') && settings.text.includes('data-room=&quot;pixel-fans&quot;'));
    assert.ok(!(await page('/r/secret-club/settings', ann)).text.includes('Put this room on your site'), 'a private room has no tag');
});

t.run(async () => { require('../server/web/room-embed-pages')._reset(); if (h && h.close) await h.close(); });
