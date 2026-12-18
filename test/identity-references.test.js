'use strict';
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');
const t = suite('network identity references');
let h, ann, bob, cat, conv, message, refs, room;
const api = (method, path, user, body) => h.http(method, path, { token: user?.token, body });
const create = body => api('POST', '/api/dm/conversations', ann, body);
const subject = () => ids.newId('user');
const change = async (user, username, displayName = username) => {
    // The signed Live lookup pairs a Network name with its identity revision.
    const previous = h.live.users.get(user.id);
    const p = { ...previous, username, display_name: displayName, identity_revision: (previous.identity_revision || 0) + 1 };
    h.netFriends.names.set(user.subject_id, p);
    h.live.users.set(user.id, p);
    await h.ctx.refreshUser(user.id);
};

t('bootstrap and controlled parsing', async () => {
    h = await boot();
    refs = require('../server/chat/references');
    require('../server/chat/dm-routes');
    require('../server/rooms/routes');
    require('../server/chat/routes');
    ann = h.addUser('ann', { subject: subject() });
    bob = h.addUser('bob', { subject: subject() });
    cat = h.addUser('cat', { subject: subject() });
    for (const u of [ann, bob, cat]) await h.ctx.upsertUser(h.live.users.get(u.id));
    assert.deepStrictEqual([...refs.handleSet('a@bob.com @@ann @caté @aa https://x.test/@bob @BOB @bob')], ['bob']);
    assert.strictEqual(refs.handleSet(Array.from({ length: 60 }, (_, i) => `@acct${i}`).join(' ')).size, 10);
});

t('one recipient selector, no partial groups and no subject relinking', async () => {
    const missing = subject();
    for (const body of [{ subject_ids: [missing] }, { subject_ids: ['bob'] }, { subject_ids: [bob.subject_id, missing] },
        { subject_ids: [bob.subject_id], user_ids: [cat.id] }, { subject_ids: [missing], usernames: ['bob'] }]) {
        assert.strictEqual((await create(body)).status, 400);
    }
    await h.ctx.upsertUser({ ...cat, subject_id: bob.subject_id, username: 'pretender' });
    assert.strictEqual((await h.ctx.getUserById(cat.id)).subject_id, cat.subject_id);
    assert.strictEqual((await h.ctx.getUserById(cat.id)).username, 'cat');
    await h.ctx.upsertUser({ ...cat, display_name: 'Administrator' });
    assert.strictEqual((await h.ctx.getUserById(cat.id)).display_name, 'Cat', 'an unversioned update cannot replace the linked label');
    await change(cat, cat.username, 'CAT');
    await h.ctx.upsertUser(cat); // A late, unversioned snapshot must not flatten or revert the label.
    const branded = await h.ctx.getUserById(cat.id);
    assert.deepStrictEqual([branded.subject_id, branded.username, branded.display_name, branded.identity_revision],
        [cat.subject_id, 'cat', 'CAT', 1]);
    const group = await create({ subject_ids: [bob.subject_id, cat.subject_id], name: 'People' });
    assert.strictEqual(group.status, 200, group.text);
    assert.strictEqual(group.body.conversation.name, 'People');
    const direct = await create({ subject_ids: [bob.subject_id] });
    assert.strictEqual(direct.status, 200, direct.text);
    conv = direct.body.conversation.id;
    assert.ok(direct.body.conversation.participants.some(p => p.subject_id === bob.subject_id));
});

t('DM and room references are scoped, authoritative, permanent and not supplied by the caller', async () => {
    const sent = await api('POST', `/api/dm/conversations/${conv}/messages`, ann,
        { message: 'hi @Bob @cat @ann', mentions: [{ username: 'bob', subject_id: cat.subject_id }] });
    assert.strictEqual(sent.status, 200, sent.text);
    message = sent.body.message;
    assert.strictEqual(message.subject, ann.subject_id);
    assert.deepStrictEqual(message.mentions, [{ username: 'bob', subject_id: bob.subject_id }]);
    const start = await api('POST', '/api/chat/rooms', ann, { name: 'Network Mentions' });
    room = '/api/chat/rooms/' + start.body.room.slug;
    assert.strictEqual((await api('POST', room + '/join', bob)).status, 200);
    const post = await api('POST', room + '/messages', ann, { message: 'hello @bob not @cat' });
    assert.deepStrictEqual(post.body.message.mentions, message.mentions);
    const old = await h.db.run("INSERT INTO chat_messages (user_id, username, message, channel_user_id, subject_id) VALUES (?, 'ann', 'first', ?, ?)", [ann.id, bob.id, ann.subject_id]);
    await h.db.run("INSERT INTO chat_messages (user_id, username, message, channel_user_id, subject_id) VALUES (?, 'ann', 'second', ?, ?)", [ann.id, bob.id, ann.subject_id]);
    const place = await api('GET', `/api/chat/channel/by-subject/${bob.subject_id}/history?after_id=${old.lastInsertRowid}`, ann);
    assert.deepStrictEqual(place.body.messages.map(m => [m.message, m.subject]), [['second', ann.subject_id]]);
    assert.strictEqual(place.body.channel_subject_id, bob.subject_id);
    assert.strictEqual((await api('GET', `/api/chat/channel/by-subject/${subject()}/history`, ann)).status, 404);
});

t('a delayed projection never binds a reserved alias, and historical URLs never transfer', async () => {
    h.netFriends.names.set(bob.subject_id, { username: 'new_bob' });
    assert.deepStrictEqual(await refs.bind('@bob', ann.id), []);
    assert.strictEqual((await create({ usernames: ['bob'] })).status, 400);
    await change(bob, 'new_bob');
    await change(cat, 'bob');
    const page = await api('GET', `/api/dm/conversations/${conv}/messages`, ann);
    assert.deepStrictEqual(page.body.messages[0].mentions, message.mentions);
    const roomHistory = await api('GET', room + '/messages', ann);
    assert.deepStrictEqual(roomHistory.body.messages[0].mentions, message.mentions);
    const r = await fetch(`${h.base}/messages/${conv}`, { headers: { cookie: `ov_token=${ann.token}` } });
    const html = await r.text();
    assert.ok(html.includes(`href="https://openvibe.network/u/${bob.subject_id}"`), html.slice(-1000));
    assert.ok(!html.includes(`href="https://openvibe.network/u/${cat.subject_id}"`));
    assert.strictEqual((await create({ subject_ids: [bob.subject_id] })).body.conversation.id, conv);
    assert.deepStrictEqual(await refs.bind('@bob', ann.id, { conversationId: conv }), []);
    const edited = await api('PATCH', `/api/dm/conversations/${conv}/messages/${message.id}`, ann, { message: 'yes @bob' });
    assert.deepStrictEqual(edited.body.message.mentions, message.mentions);
    const fresh = await api('POST', '/api/chat/send', ann, { message: 'hello again @bob' });
    assert.strictEqual(fresh.status, 200, fresh.text);
    const hist = (await api('GET', '/api/chat/global/history', ann)).body.messages.find(row => row.message === 'hello again @bob');
    assert.strictEqual(hist.subject, ann.subject_id);
    assert.deepStrictEqual(hist.mentions, [{ username: 'bob', subject_id: cat.subject_id }]);
});

t('ambiguous historical plain text, suspect links, blocked users and outages are not evidence', async () => {
    const bare = await h.db.run("INSERT INTO dm_messages(conversation_id, sender_id, message) VALUES (?, ?, 'old @bob')", [conv, ann.id]);
    assert.strictEqual((await h.db.get('SELECT mentions FROM dm_messages WHERE id = ?', [bare.lastInsertRowid])).mentions, null);
    const source = require('../server/chat/network-friends');
    const read = source.readNames;
    try {
        source.readNames = async () => { throw new Error('offline'); };
        assert.deepStrictEqual(await refs.bind('hello @bob', ann.id), []);
    } finally { source.readNames = read; }
    await require('../server/chat/network-blocks').apply({ blocker: cat.subject_id, blocked: ann.subject_id, active: true, revision: 1 });
    assert.deepStrictEqual(await refs.bind('hello @bob', ann.id), []);
    assert.strictEqual((await create({ subject_ids: [cat.subject_id] })).status, 403);
    const extra = h.addUser('conflict', { subject: bob.subject_id });
    await h.ctx.upsertUser(h.live.users.get(extra.id));
    assert.strictEqual(await refs.forSubjects([bob.subject_id]), null);
});

t.run();
