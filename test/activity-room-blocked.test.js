'use strict';
/**
 * A person blocked from a private room (room_members keeps their row with role 'blocked') hears nothing more from it:
 *
 *   a member who writes @them there names nobody: no mention is stored or recorded
 *   a reply to their old message there is not in their activity, not in their unread count, and not told to the Network
 *   a row that was written while they could still read the room is not told to the Network once they are blocked
 *   the members who may still read the room get their mentions as before
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('activity-room-blocked');

// The SDK's notifications client is stubbed: there is no Network here, and every push is captured.
// `duringPush` runs while a push is on its way, before the Network has it (a block that lands in that moment).
const pushed = [];
const network = [];   // what the Network holds, in order: { push } and { read } (mark-read) events
let duringPush = null;
let refuseReads = 0;  // the next mark-reads the Network does not take
require('openvibe-sdk/notifications').createNotificationsClient = () => ({
    push: async (n) => {
        if (duringPush) { const f = duringPush; duringPush = null; await f(n); }
        pushed.push(n); network.push({ push: n });
        return { sent: true };
    },
});

let h, ann, bob, cat, notify, slug, bobOld;
const api = (method, path, u, body) => h.http(method, path, { token: u && u.token, body });
const room = (method, path, u, body) => api(method, `/api/chat/rooms${path}`, u, body);
const pushedTo = (u) => pushed.filter((n) => n.subjectId === u.subject_id);

// The Activity dot is the Network's unread count for the person (server/web/pages.js countsOf): what was pushed to
// them and not marked read after it, on the same type and address. `kind` counts only that kind (chat.mention).
const networkUnreadOf = (u, kind = null) => {
    const uid = h.netIdentity.userId(u.subject_id);
    let open = [];
    for (const e of network) {
        if (e.push && e.push.subjectId === u.subject_id) open.push(e.push);
        if (e.read && e.read.userId === uid) {
            const tail = String(e.read.urlPattern || '').replace(/^%/, '');
            open = open.filter((n) => !(n.type === e.read.type && String(n.url).endsWith(tail)));
        }
    }
    return open.filter((n) => !kind || n.type === kind).length;
};
const dotOf = async (u) => {
    // The Network answers its count as it is when it is asked: a clear the page starts (a retried withdrawal) and the
    // count waits for (activity-notify networkUnread) is in it, as on the real Network.
    h.setNetUnread({ get raw() { return JSON.stringify({ ok: true, count: networkUnreadOf(u) }); } });
    const r = await fetch(`${h.base}/messages`, { headers: { cookie: `ov_token=${u.token}` } });
    const m = /"label":"Activity"[^}]*"dot":(true|false)/.exec(await r.text());
    assert.ok(m, 'the page carries the Activity dot');
    return m[1] === 'true';
};

t('boot, a private room, and bob blocked from it', async () => {
    h = await boot();
    require('../server/chat/activity-routes');
    require('../server/rooms/routes');
    notify = require('../server/chat/activity-notify');
    require('../server/inbox/notify')._setMarkRead(async (userId, type, urlPattern) => {
        if (refuseReads > 0) { refuseReads--; throw new Error('the Network answered 503'); }
        network.push({ read: { userId: Number(userId), type, urlPattern } });
        return { marked: 1 };
    });
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    cat = h.addUser('cat', { subject: ids.newId('user') });
    for (const u of [ann, bob, cat]) await h.ctx.upsertUser(h.live.users.get(u.id));
    let r = await room('POST', '/', ann, { name: 'Quiet Lab', visibility: 'private' });
    assert.strictEqual(r.status, 201, r.text);
    slug = r.body.room.slug;
    for (const name of ['bob', 'cat']) {
        r = await room('POST', `/${slug}/members`, ann, { username: name, role: 'member' });
        assert.strictEqual(r.status, 200, r.text);
    }
    r = await room('POST', `/${slug}/messages`, bob, { message: 'an old line of mine' });
    assert.strictEqual(r.status, 201, r.text);
    bobOld = r.body.message.id;
    r = await room('POST', `/${slug}/members`, ann, { username: 'bob', role: 'blocked' });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.role, 'blocked');
    assert.strictEqual((await room('GET', `/${slug}/messages`, bob)).status >= 400, true, 'bob can no longer read the room');
    await notify.settled();
    pushed.length = 0;
});

t('a mention and a reply in the room reach nobody blocked from it', async () => {
    let r = await room('POST', `/${slug}/messages`, cat, { message: '@bob and @ann, the private plan is ready' });
    assert.strictEqual(r.status, 201, r.text);
    const mentionId = r.body.message.id;
    r = await room('POST', `/${slug}/messages`, cat, { message: 'the private answer', reply_to_id: bobOld });
    assert.strictEqual(r.status, 201, r.text);
    await notify.settled();

    const stored = await h.db.get('SELECT mentions FROM room_messages WHERE id = ?', [mentionId]);
    const named = (typeof stored.mentions === 'string' ? JSON.parse(stored.mentions) : stored.mentions || []).map((m) => m.username);
    assert.deepStrictEqual(named, ['ann'], 'the message names only the people who may read it');
    const mentionRows = await h.db.all("SELECT id FROM chat_activity WHERE user_id = ? AND kind = 'mention'", [bob.id]);
    assert.deepStrictEqual(mentionRows, [], 'no mention is recorded for bob');

    const feed = await api('GET', '/api/v1/activity', bob);
    assert.strictEqual(feed.status, 200, feed.text);
    assert.deepStrictEqual(feed.body.items, [], 'bob\'s activity stays empty');
    assert.strictEqual(feed.body.unread, 0);
    const unread = await api('GET', '/api/v1/activity/unread', bob);
    assert.strictEqual(unread.status, 200, unread.text);
    assert.strictEqual(unread.body.unread, 0, 'and so does his unread count');
    assert.deepStrictEqual(pushedTo(bob), [], 'nothing is told to the Network for bob');

    // ann may still read the room: her mention is in her feed and on the Network.
    const annFeed = await api('GET', '/api/v1/activity', ann);
    assert.deepStrictEqual(annFeed.body.items.filter((x) => x.kind === 'mention').map((x) => x.what.excerpt),
        ['@bob and @ann, the private plan is ready']);
    assert.deepStrictEqual(pushedTo(ann).map((n) => n.type), ['chat.mention']);
});

t('a row written before the block is not told to the Network after it', async () => {
    const activity = require('../server/chat/activity');
    const config = require('../server/config');
    // Recorded while the push is off, the way a queued row waits; bob is blocked by the time it is sent.
    config.activity.notify = false;
    let id;
    try {
        id = await activity.record({ userId: bob.id, kind: 'reply', actor: h.live.users.get(cat.id), roomId: (await h.db.get('SELECT id FROM rooms WHERE slug = ?', [slug])).id,
            messageId: bobOld, parentId: bobOld, scope: 'room', excerpt: 'a line bob may not read' });
    } finally { config.activity.notify = true; }
    assert.ok(id > 0, 'the row exists');
    const r = await notify.push(id);
    assert.strictEqual(r.sent, false);
    assert.strictEqual(r.hidden, true, 'the person may no longer read it');
    assert.deepStrictEqual(pushedTo(bob), [], 'so the Network hears nothing');
    const claim = await h.db.get('SELECT status FROM chat_activity_notifications WHERE activity_id = ?', [id]);
    assert.strictEqual(claim.status, 'skipped', 'and it is never tried again');
});

t('a failed access check sends nothing and gives the claim back', async () => {
    const activity = require('../server/chat/activity');
    const id = Number((await h.db.get("SELECT id FROM chat_activity WHERE user_id = ? AND kind = 'mention' ORDER BY id DESC LIMIT 1", [ann.id])).id);
    await h.db.run('DELETE FROM chat_activity_notifications WHERE activity_id = ?', [id]);
    const before = pushed.length;
    const real = activity.visibleTo;
    activity.visibleTo = () => { throw new Error('the database is away'); };
    try {
        const r = await notify.push(id);
        assert.strictEqual(r.failed, true, 'an error is not "visible"');
    } finally { activity.visibleTo = real; }
    assert.strictEqual(pushed.length, before, 'nothing was sent');
    assert.ok(!(await h.db.get('SELECT 1 FROM chat_activity_notifications WHERE activity_id = ?', [id])), 'the claim was given back');
});

// The dot reads the Network's count, not the feed: what was told before the block must leave it too.
const newRoom = async (name) => {
    let r = await room('POST', '/', ann, { name, visibility: 'private' });
    assert.strictEqual(r.status, 201, r.text);
    const s = r.body.room.slug;
    for (const u of ['bob', 'cat']) {
        r = await room('POST', `/${s}/members`, ann, { username: u, role: 'member' });
        assert.strictEqual(r.status, 200, r.text);
    }
    await notify.settled();     // their 'member' role is told to the Network too
    return s;
};

t('a block takes what the Network was already told out of the Activity dot', async () => {
    const s = await newRoom('Dot Lab');
    const r = await room('POST', `/${s}/messages`, cat, { message: '@bob the secret recipe is ready' });
    assert.strictEqual(r.status, 201, r.text);
    await notify.settled();
    assert.strictEqual(networkUnreadOf(bob, 'chat.mention'), 1, 'bob was told while he could read the room');
    assert.strictEqual(await dotOf(bob), true, 'and his dot shows it');
    const b = await room('POST', `/${s}/members`, ann, { username: 'bob', role: 'blocked' });
    assert.strictEqual(b.status, 200, b.text);
    await notify.settled();
    assert.strictEqual(networkUnreadOf(bob), 0, 'the block clears it on the Network');
    assert.strictEqual(await dotOf(bob), false, 'so the dot is off, as the feed is empty');
    assert.deepStrictEqual((await api('GET', '/api/v1/activity', bob)).body.items, []);
});

t('a clear the Network did not take is tried again on the next page', async () => {
    const s = await newRoom('Retry Lab');
    const r = await room('POST', `/${s}/messages`, cat, { message: '@bob the retry plan' });
    assert.strictEqual(r.status, 201, r.text);
    await notify.settled();
    assert.strictEqual(networkUnreadOf(bob, 'chat.mention'), 1, 'bob was told while he could read the room');
    refuseReads = 1;
    assert.strictEqual((await room('POST', `/${s}/members`, ann, { username: 'bob', role: 'blocked' })).status, 200);
    await notify.settled();
    assert.strictEqual(refuseReads, 0, 'the Network refused the clear');
    assert.strictEqual(networkUnreadOf(bob, 'chat.mention'), 1, 'so it is still counted there');
    const row = await h.db.get("SELECT read_at FROM chat_activity WHERE user_id = ? AND kind = 'mention' ORDER BY id DESC LIMIT 1", [bob.id]);
    assert.strictEqual(row.read_at, null, 'and a refused clear is not taken as done');
    await dotOf(bob);           // the next page tries again
    await notify.settled();
    assert.strictEqual(networkUnreadOf(bob), 0, 'and this time the Network took it');
    assert.strictEqual(await dotOf(bob), false);
});

t('a block that lands while the push is on its way still leaves the dot off', async () => {
    const s = await newRoom('Race Lab');
    const roomId = (await h.db.get('SELECT id FROM rooms WHERE slug = ?', [s])).id;
    duringPush = async (n) => {
        assert.strictEqual(n.subjectId, bob.subject_id);
        // The block commits (on this instance or the one beside it) after the push's access check, and its clear
        // runs before the Network has this notification.
        await h.db.run("UPDATE room_members SET role = 'blocked' WHERE room_id = ? AND user_id = ?", [roomId, bob.id]);
        await notify.withdraw(bob.id);
    };
    const r = await room('POST', `/${s}/messages`, cat, { message: '@bob the racing line' });
    assert.strictEqual(r.status, 201, r.text);
    await notify.settled();
    assert.strictEqual(duringPush, null, 'the block landed during the push');
    assert.ok(pushedTo(bob).some((n) => /racing line/.test(n.message)), 'the Network got the notification after the clear');
    assert.strictEqual(networkUnreadOf(bob), 0, 'and it is taken back once it is there');
    notify._reset();
    assert.strictEqual(await dotOf(bob), false);
});

t('a server ban takes what its channels told out of the Activity dot', async () => {
    const srv = (method, path, u, body) => api(method, `/api/chat/servers${path}`, u, body);
    let r = await srv('POST', '/', ann, { name: 'Dot Raiders' });
    assert.strictEqual(r.status, 201, r.text);
    const sv = r.body.server.slug;
    for (const u of [bob, cat]) assert.strictEqual((await srv('POST', `/${sv}/join`, u)).status, 200);
    const general = (await srv('GET', `/${sv}`, ann)).body.channels[0].room;
    r = await room('POST', `/${general}/messages`, cat, { message: '@bob raid at nine' });
    assert.strictEqual(r.status, 201, r.text);
    await notify.settled();
    assert.strictEqual(networkUnreadOf(bob, 'chat.mention'), 1, 'bob was told while he was in the server');
    r = await srv('POST', `/${sv}/members`, ann, { username: 'bob', role: 'blocked' });
    assert.strictEqual(r.status, 200, r.text);
    await notify.settled();
    assert.strictEqual(networkUnreadOf(bob), 0, 'the ban clears it on the Network');
    assert.strictEqual(await dotOf(bob), false);
});

t.run();
