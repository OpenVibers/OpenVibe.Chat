'use strict';
/**
 * Activity on the Network's notifications (server/chat/activity-notify.js): what happened to a person in Chat is one
 * OpenVibe notification each, so the menu's Alerts and openvibe.chat/activity are one list.
 *
 *   a mention pushes one notification (chat.mention, the title, the place on openvibe.chat, the excerpt)
 *   the same activity pushed again pushes none (the dedupe key is the activity row's own id)
 *   a person who switched Chat notifications off gets none (the Network skips the push, as for a direct message)
 *   reading the activity on /activity clears its notification on the Network
 *   the page carries the shared list's mount for a signed-in person
 *   a person who left a group conversation or a room gets no reply to their old message; a current one still does
 *   a row its person can no longer read is skipped at the push, by the feed's own check
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('activity-notify');

// The SDK's notifications client is stubbed: there is no Network here, and every push is captured. The Network's own
// rule is in the stub: a person who switched a category off gets nothing of it.
const pushed = [];
const switchedOff = new Set();
require('openvibe-sdk/notifications').createNotificationsClient = () => ({
    push: async (n) => {
        pushed.push(n);
        return { sent: true, skipped: switchedOff.has(n.subjectId) && n.category === 'chat' };
    },
});

let h, ann, bob, roomSlug, notify, config;
const api = (method, path, u, body) => h.http(method, path, { token: u && u.token, body });
const room = (method, path, u, body) => api(method, `/api/chat/rooms${path}`, u, body);
const web = async (path, u) => {
    const r = await fetch(`${h.base}${path}`, { headers: u ? { cookie: `ov_token=${u.token}` } : {} });
    return { status: r.status, text: await r.text() };
};

t('boot and the people', async () => {
    h = await boot();
    require('../server/chat/activity-routes');
    require('../server/rooms/routes');
    require('../server/chat/dm-routes');
    notify = require('../server/chat/activity-notify');
    config = require('../server/config');
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    for (const u of [ann, bob]) await h.ctx.upsertUser(h.live.users.get(u.id));
    const r = await room('POST', '/', ann, { name: 'Activity Lab' });
    assert.strictEqual(r.status, 201, r.text);
    roomSlug = r.body.room.slug;
    assert.strictEqual((await room('POST', `/${roomSlug}/join`, bob)).status, 200);
});

t('a mention pushes one Network notification', async () => {
    const r = await room('POST', `/${roomSlug}/messages`, bob, { message: 'morning @ann, are you around?' });
    assert.strictEqual(r.status, 201, r.text);
    await notify.settled();
    assert.strictEqual(pushed.length, 1, 'one mention, one notification');
    const n = pushed[0];
    assert.strictEqual(n.type, 'chat.mention');
    assert.strictEqual(n.category, 'chat', "the person's Chat switch governs it, as it governs a direct message");
    assert.strictEqual(n.service, 'chat');
    assert.strictEqual(n.title, 'Bob mentioned you in #Activity Lab');
    assert.strictEqual(n.url, `${config.web.baseUrl}/r/${roomSlug}`, 'the place, on openvibe.chat');
    assert.strictEqual(n.message, 'morning @ann, are you around?', 'the excerpt the activity row shows');
    assert.strictEqual(n.subjectId, ann.subject_id);
    assert.strictEqual(n.rich_content.dedupe_key, `chat.activity.${n.rich_content.activity_id}`);
});

t('the same activity pushed again pushes none', async () => {
    const id = pushed[0].rich_content.activity_id;
    const before = pushed.length;
    const again = await notify.push(id);
    assert.strictEqual(again.duplicate, true, 'the activity row was already told');
    assert.strictEqual(pushed.length, before, 'a retry never doubles it');
});

t('a reaction is a notification without an excerpt', async () => {
    const r = await room('POST', `/${roomSlug}/messages`, bob, { message: 'a line to react to' });
    const id = r.body.message.id;
    await room('POST', `/${roomSlug}/messages/${id}/react`, ann, { reaction: 'heart' });
    await notify.settled();
    const n = pushed[pushed.length - 1];
    assert.strictEqual(n.type, 'chat.reaction');
    assert.strictEqual(n.title, 'Ann reacted to your message in #Activity Lab');
    assert.strictEqual(n.message, null, 'the activity row shows no excerpt for a reaction');
});

t('a person who switched Chat notifications off gets none', async () => {
    switchedOff.add(ann.subject_id);
    const before = pushed.length;
    await room('POST', `/${roomSlug}/messages`, bob, { message: 'and one more @ann' });
    await notify.settled();
    assert.strictEqual(pushed.length, before + 1, 'the Network was told');
    const n = pushed[pushed.length - 1];
    assert.strictEqual(n.category, 'chat', 'the switch that governs it is the Chat one');
    const row = await h.db.get('SELECT status FROM chat_activity_notifications WHERE activity_id = ?', [n.rich_content.activity_id]);
    assert.strictEqual(row.status, 'skipped', 'the Network made no notification for them');
    switchedOff.delete(ann.subject_id);
});

t('reading the activity on /activity clears its notification on the Network', async () => {
    const before = h.netIdentity.markReads.length;
    const page = await web('/activity', ann);
    assert.strictEqual(page.status, 200, page.text.slice(0, 200));
    await notify.settled();
    const reads = h.netIdentity.markReads.slice(before);
    assert.ok(reads.length >= 1, 'the notification was cleared on the Network');
    const r = reads[reads.length - 1];
    assert.strictEqual(r.type, 'chat.mention', 'the same kind of notification');
    assert.ok(String(r.url_pattern || '').includes(`/r/${roomSlug}`), 'the same place');
    assert.ok(Number(r.user_id) > 0, 'the person it was filed under');
});

t('the page carries the shared list for a signed-in person', async () => {
    const page = await web('/activity', ann);
    assert.strictEqual(page.status, 200);
    assert.match(page.text, /id="oc-notif-list"/, 'the mount for the Network\'s own list');
    assert.match(page.text, /activity-notifications\.js/, 'and the script that mounts it');
    const out = await web('/activity', null);
    assert.strictEqual(out.status, 200, 'the page answers 200 signed out');
    assert.ok(!/id="oc-notif-list"/.test(out.text), 'and no list of anyone\'s');
});

// The Network answers { ok: true, count } (review of #1143, point 4): Chat read `unread`, which it never sends, so a
// person with only Network notifications (Chat's own count zero: what was read above) saw the bell's count and no dot.
t('the Activity dot counts what the menu counts', async () => {
    notify._reset();
    h.setNetUnread(null);
    let page = await web('/messages', ann);
    assert.match(page.text, /"label":"Activity"[^}]*"dot":false/, 'nothing unread in Chat\'s own count');
    h.setNetUnread({ raw: '{"ok":true,"count":7}' });
    notify._reset();
    assert.strictEqual(await notify.networkUnread({ kind: 'user', user: { id: ann.id, subject_id: ann.subject_id }, token: ann.token }), 7, 'the Network\'s count, as it sends it');
    h.setNetUnread(7);
    notify._reset();
    page = await web('/messages', ann);
    assert.match(page.text, /"label":"Activity"[^}]*"dot":true/, 'the Network\'s unread count');
    h.setNetUnread(0);
    notify._reset();
    page = await web('/messages', ann);
    assert.match(page.text, /"label":"Activity"[^}]*"dot":false/, 'and no dot when the Network says none');
    h.setNetUnread(null);
    notify._reset();
});

// A 200 without a count is no answer (review of #1143, point 4): it used to read as zero, so a person with unread
// Chat activity lost the dot until the cached zero ran out. Now the page takes Chat's own count, as for a 404.
t('a Network answer without a count leaves the dot to Chat\'s own count', async () => {
    const r = await room('POST', `/${roomSlug}/messages`, bob, { message: '@ann one more thing' });
    assert.strictEqual(r.status, 201, r.text);
    await notify.settled();
    h.setNetUnread(null);
    notify._reset();
    let page = await web('/messages', ann);
    assert.match(page.text, /"label":"Activity"[^}]*"dot":true/, 'Chat\'s own count has the mention');
    for (const raw of ['null', '{"count":null}', '{"count":""}', '{"count":false}', '{"count":[]}', '{"count":"0"}', '{"count":-1}', '{"count":1.5}', '{"ok":true}', '{"ok":true,"unread":0}', 'not json']) {
        h.setNetUnread({ raw });
        notify._reset();
        assert.strictEqual(await notify.networkUnread({ kind: 'user', user: { id: ann.id, subject_id: ann.subject_id }, token: ann.token }), null, `${raw}: no count`);
        notify._reset();
        page = await web('/messages', ann);
        assert.match(page.text, /"label":"Activity"[^}]*"dot":true/, `${raw}: the dot stays (Chat's own count)`);
    }
    h.setNetUnread({ raw: '{"ok":true,"count":0}' });
    notify._reset();
    page = await web('/messages', ann);
    assert.match(page.text, /"label":"Activity"[^}]*"dot":false/, 'a real zero is still no dot');
    h.setNetUnread(null);
    notify._reset();
});

t('a malformed answer from the Network is no answer: the dot falls back to Chat\'s own count', async () => {
    // Unread Chat activity for ann (a fresh mention, not read on /activity).
    const r = await room('POST', `/${roomSlug}/messages`, bob, { message: '@ann one more thing' });
    assert.strictEqual(r.status, 201, r.text);
    await notify.settled();
    assert.ok(await require('../server/chat/activity').unreadCount(ann) > 0, 'ann has unread activity in Chat');
    const actor = { kind: 'user', token: ann.token, user: { id: ann.id, subject_id: ann.subject_id } };
    // A 200 whose count is not a whole, non-negative number ({ ok: true, count: '' }, false, [], '0', '3', -1, 1.5, {}).
    for (const bad of ['', false, [], '0', '3', -1, 1.5, {}]) {
        h.setNetUnread(bad);
        notify._reset();
        assert.strictEqual(await notify.networkUnread(actor), null, `count ${JSON.stringify(bad)} is not a count`);
        notify._reset();
        const page = await web('/messages', ann);
        assert.match(page.text, /"label":"Activity"[^}]*"dot":true/, `count ${JSON.stringify(bad)}: the dot is Chat's own count`);
    }
    h.setNetUnread(2);
    notify._reset();
    assert.strictEqual(await notify.networkUnread(actor), 2, 'a whole number is the count');
    h.setNetUnread(null);
    notify._reset();
});

t('the dot reads the Network\'s own answer, { ok: true, count }, even where Chat counts otherwise', async () => {
    // ann still has unread Chat activity (the mention above); the menu's bell, the Network's count, is what the dot shows.
    assert.ok(await require('../server/chat/activity').unreadCount(ann) > 0, 'ann has unread activity in Chat');
    const actor = { kind: 'user', token: ann.token, user: { id: ann.id, subject_id: ann.subject_id } };
    h.setNetUnread(4);
    notify._reset();
    const res = await fetch(`${require('../server/config').networkInternalUrl}/api/notifications/unread-count`, { headers: { Authorization: `Bearer ${ann.token}` } });
    assert.deepStrictEqual(await res.json(), { ok: true, count: 4 }, 'the stub answers what the Network answers');
    assert.strictEqual(await notify.networkUnread(actor), 4, 'the Network\'s count is read');
    h.setNetUnread(0);
    notify._reset();
    assert.strictEqual(await notify.networkUnread(actor), 0, 'and its zero is a zero');
    notify._reset();
    const page = await web('/messages', ann);
    assert.match(page.text, /"label":"Activity"[^}]*"dot":false/, 'the Network says none: no dot, as the menu\'s bell shows none');
    h.setNetUnread(null);
    notify._reset();
});

// Reading Chat's activity clears its notifications on the Network, so the Network's count drops with it. The dot reads
// that count through a 15-second cache that the read did not drop: a person who opened /activity still saw the dot
// there and on the next page, though nothing was unread any more (main's dot, Chat's own count, was off at once).
t('reading the activity takes the dot off at once, on /activity and the page after', async () => {
    const notifyNet = require('../server/inbox/notify');
    const r = await room('POST', `/${roomSlug}/messages`, bob, { message: '@ann the dot test' });
    assert.strictEqual(r.status, 201, r.text);
    await notify.settled();
    // The Network counts what is unread, and a read it takes makes that count zero.
    notifyNet._setMarkRead(async () => { h.setNetUnread(0); return { ok: true, marked: 1 }; });
    try {
        h.setNetUnread(1);
        notify._reset();
        let page = await web('/messages', ann);
        assert.match(page.text, /"label":"Activity"[^}]*"dot":true/, 'the mention is unread: the dot (and the count is kept)');
        page = await web('/activity', ann);
        assert.strictEqual(page.status, 200);
        assert.match(page.text, /"label":"Activity"[^}]*"dot":false/, 'on /activity, which read it: no dot');
        await notify.settled();
        page = await web('/messages', ann);
        assert.match(page.text, /"label":"Activity"[^}]*"dot":false/, 'nor on the next page');
    } finally {
        notifyNet._setMarkRead(null);
        h.setNetUnread(null);
        notify._reset();
    }
});

// The read goes to the Network in the background. A count asked for while it is on its way is the count from before
// the read, and it was kept for 15 seconds: the count waits for the read to land.
t('a count asked for while a read is on its way to the Network waits for it', async () => {
    const notifyNet = require('../server/inbox/notify');
    // bob's room posting budget (six in ten seconds): with main's tests beside these he has posted that many by now.
    require('../server/rooms/rooms')._reset();
    const r = await room('POST', `/${roomSlug}/messages`, bob, { message: '@ann the second dot test' });
    assert.strictEqual(r.status, 201, r.text);
    await notify.settled();
    // The Network answers its count as it is when the question arrives: 1 until it has taken the read, then 0.
    let cleared = false, askedEarly = false, release, reached;
    h.setNetUnread({ get raw() { if (!cleared) askedEarly = true; return JSON.stringify({ ok: true, count: cleared ? 0 : 1 }); } });
    const gate = new Promise((ok) => { release = ok; });
    const atNetwork = new Promise((ok) => { reached = ok; });
    notifyNet._setMarkRead(async () => { reached(); await gate; cleared = true; return { ok: true, marked: 1 }; });
    try {
        notify._reset();
        const read = await api('POST', '/api/v1/activity/read', ann, { all: 1 });
        assert.strictEqual(read.status, 200, read.text);
        await atNetwork;
        const count = notify.networkUnread({ kind: 'user', user: { id: ann.id, subject_id: ann.subject_id }, token: ann.token });
        // One whole trip to the Network after the count was asked for: a question sent at once has arrived by then.
        await fetch(`${String(config.networkInternalUrl).replace(/\/+$/, '')}/no-such-path`).then((x) => x.text());
        release();
        assert.strictEqual(await count, 0, 'the count after the read, not the one before it');
        assert.strictEqual(askedEarly, false, 'the Network was not asked while the read was on its way');
    } finally {
        release();
        await notify.settled();
        notifyNet._setMarkRead(null);
        h.setNetUnread(null);
        notify._reset();
    }
});

// The pushes for one person, and their claims, after a point.
const pushesFor = (u, from) => pushed.slice(from).filter((n) => n.subjectId === u.subject_id);
const claimsFor = async (u) => (await h.db.all('SELECT activity_id, status FROM chat_activity_notifications WHERE user_id = ?', [u.id]));
const repliesFor = async (u, where) => (await h.db.all(`SELECT id FROM chat_activity WHERE user_id = ? AND kind = 'reply' AND ${where.room ? 'room_id' : 'conversation_id'} = ?`,
    [u.id, where.room || where.conversation]));
let cat;

t('a person removed from a group conversation gets no reply to their old message; a current one does', async () => {
    cat = h.addUser('cat', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(cat.id));
    let r = await api('POST', '/api/dm/conversations', ann, { user_ids: [bob.id, cat.id], name: 'Planning' });
    assert.strictEqual(r.status, 200, r.text);
    const conv = r.body.conversation.id;
    const say = async (u, message, reply_to_id) => {
        const s = await api('POST', `/api/dm/conversations/${conv}/messages`, u, { message, reply_to_id });
        assert.strictEqual(s.status, 200, s.text);
        return s.body.message.id;
    };
    const catLine = await say(cat, 'my plan for Friday');
    const bobLine = await say(bob, 'mine too');
    await notify.settled();
    // ann, who started it, takes cat out of the conversation.
    r = await api('DELETE', `/api/dm/conversations/${conv}/participants/${cat.id}`, ann);
    assert.strictEqual(r.status, 200, r.text);
    const before = pushed.length;
    const catClaims = (await claimsFor(cat)).length;
    await say(ann, 'about your plan, cat', catLine);
    await say(ann, 'about yours, bob', bobLine);
    await notify.settled();
    assert.deepStrictEqual(await repliesFor(cat, { conversation: conv }), [], 'no reply is recorded for cat');
    assert.strictEqual((await claimsFor(cat)).length, catClaims, 'no notification row for cat');
    assert.strictEqual(pushesFor(cat, before).length, 0, 'nothing is pushed to cat');
    const toBob = pushesFor(bob, before);
    assert.strictEqual(toBob.length, 1, 'bob, still in it, gets the reply');
    assert.strictEqual(toBob[0].type, 'chat.reply');
    assert.strictEqual(toBob[0].message, 'about yours, bob');
});

t('a person who left a private room, or was blocked in it, gets no reply to their old message', async () => {
    let r = await room('POST', '/', ann, { name: 'Quiet Lab', visibility: 'private' });
    assert.strictEqual(r.status, 201, r.text);
    const slug = r.body.room.slug;
    for (const u of ['bob', 'cat']) {
        r = await room('POST', `/${slug}/members`, ann, { username: u, role: 'member' });
        assert.strictEqual(r.status, 200, r.text);
    }
    const line = async (u, message, reply_to_id) => {
        const s = await room('POST', `/${slug}/messages`, u, { message, reply_to_id });
        assert.strictEqual(s.status, 201, s.text);
        return s.body.message.id;
    };
    const catLine = await line(cat, 'a draft for the room');
    const bobLine = await line(bob, 'a second draft');
    await notify.settled();
    assert.strictEqual((await room('POST', `/${slug}/leave`, cat)).status, 200, 'cat leaves');
    r = await room('POST', `/${slug}/members`, ann, { username: 'bob', role: 'blocked' });
    assert.strictEqual(r.status, 200, r.text);
    const before = pushed.length;
    await line(ann, 'replying to cat', catLine);
    await line(ann, 'replying to bob', bobLine);
    await notify.settled();
    const roomId = (await h.db.get('SELECT id FROM rooms WHERE slug = ?', [slug])).id;
    assert.deepStrictEqual(await repliesFor(cat, { room: roomId }), [], 'no reply for cat, who left');
    assert.deepStrictEqual(await repliesFor(bob, { room: roomId }), [], 'no reply for bob, blocked in the room');
    assert.strictEqual(pushesFor(cat, before).length + pushesFor(bob, before).length, 0, 'nothing pushed to either');
});

t('a row its person can no longer read is skipped at the push', async () => {
    // A reply row made while cat was still in the conversation, pushed after they left: the push reads it with the
    // feed's own check and sends nothing.
    const conv = (await h.db.get("SELECT id FROM dm_conversations WHERE name = 'Planning'")).id;
    const msg = (await h.db.get('SELECT id FROM dm_messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1', [conv])).id;
    const before = pushed.length;
    const id = await require('../server/chat/activity').record({ userId: cat.id, kind: 'reply', actor: ann,
        conversationId: conv, messageId: msg, scope: 'dm', excerpt: 'said after cat left' });
    assert.ok(id, 'the row is written');
    await notify.settled();
    assert.strictEqual(pushesFor(cat, before).length, 0, 'nothing is pushed to cat');
    const claim = await h.db.get('SELECT status FROM chat_activity_notifications WHERE activity_id = ?', [id]);
    assert.strictEqual(claim && claim.status, 'skipped', 'the row is marked skipped, so it is never sent later');
    assert.strictEqual((await notify.push(id)).duplicate, true, 'a second push sends nothing either');
    assert.strictEqual(pushesFor(cat, before).length, 0);
});

t.run();
