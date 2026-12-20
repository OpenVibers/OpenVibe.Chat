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
let h, ann, bob, cat;
const page = (path, u, opts = {}) => fetch(`${h.base}${path}`, { redirect: 'manual', ...opts, headers: { ...(u ? { cookie: `ov_token=${u.token}` } : {}), ...(opts.headers || {}) } })
    .then(async (r) => ({ status: r.status, text: await r.text(), headers: r.headers }));
const ticket = () => crypto.randomBytes(32).toString('base64url');
const collect = (tk) => fetch(`${h.base}/embed/ticket`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket: tk }) })
    .then(async (r) => ({ status: r.status, body: await r.json() }));

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE } });
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    cat = h.addUser('cat', { subject: ids.newId('user') });
    for (const u of [ann, bob, cat]) await h.ctx.upsertUser(h.live.users.get(u.id));
    // Decor is set before anyone posts: the cosmetic cache warms on the first post and would hold {} otherwise.
    h.live.decor.set(Number(ann.id), { cosmetic: { nameFX: { itemId: 'fx_rainbow', cssClass: 'name-fx-rainbow' }, hatFX: { itemId: 'hat_crown', hatChar: '👑', animated: 'pulse' }, badgeFX: { mediaId: 'med_01JZ00000000000000000000B1' } }, tag: null });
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

t('names in the frame wear their decor: name effect, hat and community badge, with items.css loaded', async () => {
    assert.strictEqual((await h.http('POST', '/api/chat/rooms/pixel-fans/join', { token: cat.token })).status, 200);
    assert.strictEqual((await h.http('POST', '/api/chat/rooms/pixel-fans/messages', { token: ann.token, body: { message: 'decorated hello' } })).status, 201);
    assert.strictEqual((await h.http('POST', '/api/chat/rooms/pixel-fans/messages', { token: cat.token, body: { message: 'plain hello' } })).status, 201);
    const r = await page('/embed/room/pixel-fans');
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('/shared/items.css'), 'the frame loads the shared items.css that draws name effects');
    assert.ok(r.text.includes('class="ov-fx name-fx-rainbow"'), 'Ann\'s name carries her effect');
    assert.ok(r.text.includes('ov-hat ov-hat-pulse') && r.text.includes('👑'), 'her hat stands before her name');
    assert.ok(r.text.includes('src="https://openvibe.media/o/med_01JZ00000000000000000000B1"'), 'her community badge image leads');
    assert.ok(!r.text.includes('evil" onload="x'), 'Bob\'s malformed effect class is refused, never printed raw');
    assert.ok(!r.text.includes('<span class="ov-hat" aria-hidden="true"><b></span>'), 'his markup hat glyph is escaped text, not an element');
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


t('the tag: widget.js knows rooms (bubble or inline), and the owner\'s settings give it', async () => {
    const js = await (await fetch(`${h.base}/widget.js`)).text();
    assert.ok(js.includes("'/embed/room/'") && js.includes('data-target'));
    const settings = await page('/r/pixel-fans/settings', ann);
    assert.ok(settings.text.includes('Put this room on your site') && settings.text.includes('data-room=&quot;pixel-fans&quot;'));
    assert.ok(!(await page('/r/secret-club/settings', ann)).text.includes('Put this room on your site'), 'a private room has no tag');
});

t.run(async () => { require('../server/web/room-embed-pages')._reset(); if (h && h.close) await h.close(); });
