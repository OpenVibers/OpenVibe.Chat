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
const pushed = [];
require('openvibe-sdk/notifications').createNotificationsClient = () => ({
    push: async (n) => { pushed.push(n); return { sent: true }; },
});

let h, ann, bob, cat, notify, slug, bobOld;
const api = (method, path, u, body) => h.http(method, path, { token: u && u.token, body });
const room = (method, path, u, body) => api(method, `/api/chat/rooms${path}`, u, body);
const pushedTo = (u) => pushed.filter((n) => n.subjectId === u.subject_id);

t('boot, a private room, and bob blocked from it', async () => {
    h = await boot();
    require('../server/chat/activity-routes');
    require('../server/rooms/routes');
    notify = require('../server/chat/activity-notify');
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
    const real = activity.visibleNow;
    activity.visibleNow = async () => { throw new Error('the database is away'); };
    try {
        const r = await notify.push(id);
        assert.strictEqual(r.failed, true, 'an error is not "visible"');
    } finally { activity.visibleNow = real; }
    assert.strictEqual(pushed.length, before, 'nothing was sent');
    assert.ok(!(await h.db.get('SELECT 1 FROM chat_activity_notifications WHERE activity_id = ?', [id])), 'the claim was given back');
});

t.run();
