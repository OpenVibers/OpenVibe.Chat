'use strict';
/**
 * Room audience (views plan step 5, Task 20, 12-16): a room page records one open per person and UTC day in Chat
 * itself (never DMs), GET /api/rooms/:id/audience breaks down openers by account and anonymous visitor-day for today and the 7 days to
 * the owner, the mods and admins only, and the numbers add up (opened = chatted + lurked).
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('room-audience');
let h, ann, bob, cat, mod, admin;
const api = (method, path, u, body) => h.http(method, `/api/chat/rooms${path}`, { token: u && u.token, body });
const getPage = async (urlPath, u) => {
    const r = await fetch(`${h.base}${urlPath}`, { headers: u ? { cookie: `ov_token=${u.token}` } : {}, redirect: 'manual' });
    return { status: r.status, text: await r.text(), location: r.headers.get('location') };
};
const DAY = 86_400_000;
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const addsUp = (x) => { assert.strictEqual(x.opened, x.chatted + x.lurked, 'opened = chatted + lurked'); };

t('boot', async () => {
    h = await boot();
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    cat = h.addUser('cat', { subject: ids.newId('user') });
    mod = h.addUser('staffmod', { subject: ids.newId('user'), role: 'global_mod' });
    admin = h.addUser('boss', { subject: ids.newId('user'), role: 'admin' });
    for (const u of [ann, bob, cat, mod, admin]) {
        await h.ctx.upsertUser(h.live.users.get(u.id));
        h.netModules.subjects.add(u.subject_id);
    }
});

t('an open is recorded once per person and day; DMs record nothing; the page ref is chat:room:<id>', async () => {
    const created = await api('POST', '/', ann, { name: 'Audience Room' });
    assert.strictEqual(created.status, 201, created.text);
    const room = created.body.room;

    const rows = async () => Number((await h.db.get('SELECT COUNT(*) AS n FROM room_audience_opens WHERE room_key = ?', [String(room.id)])).n);
    assert.strictEqual(await rows(), 0);

    const first = await getPage(`/r/${room.slug}`, ann);
    assert.strictEqual(first.status, 200);
    assert.ok(first.text.includes(`"openRef":{"service":"chat","kind":"room","id":"${room.id}","site":"chat","creator":"${ann.subject_id}"}`), 'the room ref is chat:room:<room id> site chat with the owner creator');
    assert.strictEqual(await rows(), 1);
    await getPage(`/r/${room.slug}`, ann);
    assert.strictEqual(await rows(), 1, 'the same person opening twice today is one person');
    await getPage(`/r/${room.slug}`, bob);
    assert.strictEqual(await rows(), 2);

    // A DM page never carries a view ref and never writes an audience open.
    const dm = require('../server/chat/dm');
    const convId = await dm.createConversation(ann.id, [ann.id, bob.id]);
    const before = Number((await h.db.get('SELECT COUNT(*) AS n FROM room_audience_opens')).n);
    const dmPage = await getPage(`/messages/${convId}`, ann);
    assert.strictEqual(dmPage.status, 200);
    assert.ok(!dmPage.text.includes('"openRef"') && !/"kind":"dm"/.test(dmPage.text), 'a DM never gets an open ref');
    assert.strictEqual(Number((await h.db.get('SELECT COUNT(*) AS n FROM room_audience_opens')).n), before, 'a DM never writes a room open');
});

t('the audience route refuses a stranger, answers the owner and mods/admins, and the numbers add up', async () => {
    const room = (await api('GET', '/audience-room', ann)).body.room;
    const join = await api('POST', '/audience-room/join', bob);
    assert.strictEqual(join.status, 200, join.text);

    // Before any message: two opened, none chatted.
    let r = await h.http('GET', `/api/rooms/${room.id}/audience`, { token: ann.token });
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.body, { today: { opened: 2, chatted: 0, lurked: 2, signedInOpeners: 2, anonymousVisitorDays: 0 }, week: { opened: 2, chatted: 0, lurked: 2, signedInOpeners: 2, anonymousVisitorDays: 0 } });
    addsUp(r.body.today); addsUp(r.body.week);

    // Bob sends two messages: still one chatter.
    assert.strictEqual((await api('POST', '/audience-room/messages', bob, { message: 'hello' })).status, 201);
    assert.strictEqual((await api('POST', '/audience-room/messages', bob, { message: 'again' })).status, 201);
    r = await h.http('GET', `/api/rooms/${room.id}/audience`, { token: ann.token });
    assert.deepStrictEqual(r.body.today, { opened: 2, chatted: 1, lurked: 1, signedInOpeners: 2, anonymousVisitorDays: 0 });
    assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
    addsUp(r.body.today); addsUp(r.body.week);

    // Authorization: owner yes; member no until made mod; mod/staff/admin yes; stranger 403; signed out 401.
    assert.strictEqual((await h.http('GET', `/api/rooms/${room.id}/audience`, { token: bob.token })).status, 403, 'a plain member is refused');
    assert.strictEqual((await h.http('GET', `/api/rooms/${room.id}/audience`, { token: cat.token })).status, 403, 'a stranger is refused');
    assert.strictEqual((await h.http('GET', `/api/rooms/${room.id}/audience`, {})).status, 401, 'signed out is refused');
    assert.strictEqual((await h.http('GET', `/api/rooms/${room.slug}/audience`, { token: ann.token })).status, 200, 'the route accepts the slug too');
    assert.strictEqual((await h.http('GET', `/api/rooms/${room.id}/audience`, { token: mod.token })).status, 200, 'chat staff can read it');
    assert.strictEqual((await h.http('GET', `/api/rooms/${room.id}/audience`, { token: admin.token })).status, 200, 'an admin can read it');
    assert.strictEqual((await api('POST', '/audience-room/members', ann, { username: 'bob', role: 'mod' })).status, 200);
    assert.strictEqual((await h.http('GET', `/api/rooms/${room.id}/audience`, { token: bob.token })).status, 200, 'a room mod can read it');

    // The 7-day window: a person 3 days ago counts (and chatted); one 10 days ago does not.
    const now = Date.now();
    await h.db.run('INSERT INTO room_audience_opens (room_key, day, person) VALUES (?, ?, ?)', [String(room.id), dayOf(now - 3 * DAY), 'u:9001']);
    await h.db.run('INSERT INTO room_audience_opens (room_key, day, person) VALUES (?, ?, ?)', [String(room.id), dayOf(now - 10 * DAY), 'u:9002']);
    await h.db.run('INSERT INTO room_messages (room_id, user_id, subject_id, message, created_at) VALUES (?, ?, ?, ?, ?)', [room.id, 9001, null, 'three days ago', `${dayOf(now - 3 * DAY)} 12:00:00`]);
    r = await h.http('GET', `/api/rooms/${room.id}/audience`, { token: ann.token });
    assert.deepStrictEqual(r.body.today, { opened: 2, chatted: 1, lurked: 1, signedInOpeners: 2, anonymousVisitorDays: 0 }, 'today is unchanged');
    assert.deepStrictEqual(r.body.week, { opened: 3, chatted: 2, lurked: 1, signedInOpeners: 3, anonymousVisitorDays: 0 }, '7 days includes the 3-day-old opener and excludes 10 days ago');
    addsUp(r.body.today); addsUp(r.body.week);
});

t('a server channel page records its room open and carries the room ref', async () => {
    const made = await h.http('POST', '/api/chat/servers', { token: ann.token, body: { name: 'Audience Server' } });
    assert.strictEqual(made.status, 201, made.text);
    const chan = await h.db.get("SELECT r.id FROM rooms r JOIN chat_servers s ON s.id = r.server_id WHERE s.slug = 'audience-server' AND r.channel_slug = 'general'");
    const page = await getPage('/s/audience-server/general', ann);
    assert.strictEqual(page.status, 200);
    assert.ok(page.text.includes(`"openRef":{"service":"chat","kind":"room","id":"${chan.id}","site":"chat","creator":"${ann.subject_id}"}`), 'the channel page opens its room');
    const opens = Number((await h.db.get('SELECT COUNT(*) AS n FROM room_audience_opens WHERE room_key = ?', [String(chan.id)])).n);
    assert.strictEqual(opens, 1, 'the channel open was recorded for the audience');
});

t('a returning guest counts in visitor-days, a returning account counts once per window', async () => {
    const { noteOpen } = require('../server/rooms/audience');
    const created = await api('POST', '/', ann, { name: 'Visitor Days' });
    assert.strictEqual(created.status, 201, created.text);
    const { id } = created.body.room;
    const req = { ip: '192.0.2.42', headers: { 'user-agent': 'Mozilla/5.0' } };
    const now = Date.now();
    for (const when of [now - 7 * DAY, now - DAY, now, now]) {
        await noteOpen(req, id, null, { now: when });
        await noteOpen(req, id, ann, { now: when });
    }
    const r = await h.http('GET', `/api/rooms/${id}/audience`, { token: ann.token });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.today, { opened: 2, chatted: 0, lurked: 2, signedInOpeners: 1, anonymousVisitorDays: 1 });
    assert.deepStrictEqual(r.body.week, { opened: 3, chatted: 0, lurked: 3, signedInOpeners: 1, anonymousVisitorDays: 2 });
});

t('the audience route never caches (private, no-store)', async () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'rooms', 'audience-routes.js'), 'utf8');
    assert.ok(src.includes("res.set('Cache-Control', 'private, no-store')"));
});

t('prune drops room-open rows older than 8 days and keeps the 7-day window', async () => {
    const audience = require('../server/rooms/audience');
    const now = Date.now();
    const oldDay = dayOf(now - 9 * 86_400_000), keepDay = dayOf(now - 6 * 86_400_000);
    const roomId = 'prune-test-room';
    await h.db.run('INSERT INTO room_audience_opens (room_key, day, person) VALUES (?, ?, ?)', [roomId, oldDay, 'u:9003']);
    await h.db.run('INSERT INTO room_audience_opens (room_key, day, person) VALUES (?, ?, ?)', [roomId, keepDay, 'u:9004']);
    const removed = await audience.prune({ now });
    assert.ok(removed >= 1, 'the old row is removed');
    assert.strictEqual(Number((await h.db.get('SELECT COUNT(*) AS n FROM room_audience_opens WHERE room_key = ? AND day = ?', [roomId, oldDay])).n), 0, 'the 9-day-old row is gone');
    assert.strictEqual(Number((await h.db.get('SELECT COUNT(*) AS n FROM room_audience_opens WHERE room_key = ? AND day = ?', [roomId, keepDay])).n), 1, 'the 6-day-old row is kept');
});

t.run();
