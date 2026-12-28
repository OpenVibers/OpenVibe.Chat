'use strict';
/**
 * Editing a room message follows the same rule as posting one: a member made a viewer (read-only) or under a chat
 * ban keeps their messages as they are, and edits again once they may post again. A change made while the edit
 * waits for its link card holds for that edit too.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('room edits follow who may post');
let h, rooms, linkCards, ann, bob;
const api = (method, path, user, body) => h.http(method, `/api/chat/rooms${path}`, { token: user && user.token, body });
const edited = async (type, id) => (await h.db.all('SELECT envelope FROM service_outbox WHERE envelope->>\'event_type\' = ?', [type]))
    .map((r) => r.envelope).filter((e) => e.payload.message_id === id);
const textOf = async (id) => (await h.db.get('SELECT message FROM room_messages WHERE id = ?', [id])).message;
const role = (r) => api('POST', '/edit-rights/members', ann, { username: 'bob', role: r });

t('boot', async () => {
    h = await boot();
    rooms = require('../server/rooms/rooms');
    linkCards = require('../server/chat/link-cards');
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    for (const u of [ann, bob]) await h.ctx.upsertUser(h.live.users.get(u.id));
    assert.strictEqual((await api('POST', '/', ann, { name: 'Edit Rights' })).status, 201);
    assert.strictEqual((await api('POST', '/edit-rights/join', bob)).status, 200);
});

t('a member made a viewer keeps their message as it is, and edits again as a member', async () => {
    const id = (await api('POST', '/edit-rights/messages', bob, { message: 'first words' })).body.message.id;
    assert.strictEqual((await role('viewer')).status, 200);
    const refused = await api('PATCH', `/edit-rights/messages/${id}`, bob, { message: 'changed as a viewer' });
    assert.strictEqual(refused.status, 403);
    assert.strictEqual(refused.body.code, 'rooms.read_only');
    assert.strictEqual(await textOf(id), 'first words');
    assert.strictEqual((await edited('chat.room.message.edited', id)).length, 0, 'nothing goes out');
    assert.strictEqual((await role('member')).status, 200);
    const ok = await api('PATCH', `/edit-rights/messages/${id}`, bob, { message: 'second words' });
    assert.strictEqual(ok.status, 200, ok.text);
    assert.strictEqual(await textOf(id), 'second words');
});

t('a chat ban stops edits until it ends', async () => {
    const id = (await api('POST', '/edit-rights/messages', bob, { message: 'before the ban' })).body.message.id;
    h.live.addBan({ user_id: bob.id });
    await h.ctx.invalidateBans();
    try {
        const refused = await api('PATCH', `/edit-rights/messages/${id}`, bob, { message: 'changed while banned' });
        assert.strictEqual(refused.status, 403);
        assert.strictEqual(refused.body.code, 'rooms.banned');
        assert.strictEqual(await textOf(id), 'before the ban');
    } finally {
        h.live.clearBans();
        await h.ctx.invalidateBans();
    }
    const ok = await api('PATCH', `/edit-rights/messages/${id}`, bob, { message: 'after the ban' });
    assert.strictEqual(ok.status, 200, ok.text);
});

t('a role changed while the edit waits for its link card holds for that edit', async () => {
    const id = (await api('POST', '/edit-rights/messages', bob, { message: 'one more' })).body.message.id;
    const room = await rooms.bySlug('edit-rights');
    const real = linkCards.forSend;
    linkCards.forSend = async (text) => { await role('viewer'); return await real(text); };
    try {
        await assert.rejects(() => rooms.editMessage(room, { ...bob, is_banned: 0 }, id, 'changed meanwhile'), (e) => e.status === 403 && e.code === 'rooms.read_only');
    } finally { linkCards.forSend = real; await role('member'); }
    assert.strictEqual(await textOf(id), 'one more');
});

t.run();
