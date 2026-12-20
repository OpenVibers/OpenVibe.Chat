'use strict';
// Rooms and stream rooms are threads too (plan-connected-content-1219 piece 1): every Chat room created outside
// a server mints a shared thread reference (thr_ + 26 Crockford chars), exposed as `thread` on the room shape;
// stream rooms use kind 'stream-room'. Server channels are shaped by servers.js (#967).
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('room-thread-ref');
let h, ann, bob;
const api = (method, path, u, body) => h.http(method, `/api/chat/rooms${path}`, { token: u && u.token, body });
const REF = /^thr_[0-9A-HJKMNP-TV-Z]{26}$/;

t('boot', async () => {
    h = await boot();
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    for (const u of [ann, bob]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
});

t('a community room carries its shared thread reference, stored and stable', async () => {
    const created = await api('POST', '/', ann, { name: 'Threaded Room' });
    assert.strictEqual(created.status, 201, created.text);
    const room = created.body.room;
    assert.ok(room.thread, 'a room has a thread reference');
    assert.match(room.thread.id, REF);
    assert.strictEqual(room.thread.kind, 'room');
    assert.deepStrictEqual(room.thread.owner, { service: 'chat', type: 'room', id: room.slug });
    assert.deepStrictEqual(room.thread.views, ['channel']);
    const stored = await h.db.get('SELECT thread_id FROM rooms WHERE id = ?', [room.id]);
    assert.strictEqual(stored.thread_id, room.thread.id, 'the id is stored once');
    const got = await api('GET', `/${room.slug}`, bob);
    assert.strictEqual(got.status, 200, got.text);
    assert.deepStrictEqual(got.body.room.thread, room.thread, 'the same reference on every read');
});

t('two rooms have different thread references and a party room mints one too', async () => {
    const a = await api('POST', '/', ann, { name: 'Thread Room One' });
    const b = await api('POST', '/', bob, { name: 'Thread Room Two' });
    assert.strictEqual(a.status, 201, a.text);
    assert.strictEqual(b.status, 201, b.text);
    assert.match(a.body.room.thread.id, REF);
    assert.match(b.body.room.thread.id, REF);
    assert.notStrictEqual(a.body.room.thread.id, b.body.room.thread.id);
    const party = await require('../server/rooms/rooms').create(ann, { name: 'Party Thread Room', kind: 'party', party: true });
    assert.match(party.thread.id, REF);
    assert.strictEqual(party.thread.kind, 'room');
});

t('a stream room (agent_stream) carries a stream-room thread reference', async () => {
    await require('../server/chat/agent-room').ensureRoom('agent-thread-room', { owner: ann, name: 'Stream Room', visibility: 'public' });
    const row = await h.db.get('SELECT * FROM rooms WHERE slug = ?', ['agent-thread-room']);
    assert.ok(row && REF.test(row.thread_id), 'the stream room minted a thread id');
    const room = await require('../server/rooms/rooms').publicRoom(row);
    assert.strictEqual(room.thread.id, row.thread_id);
    assert.strictEqual(room.thread.kind, 'stream-room');
    assert.deepStrictEqual(room.thread.owner, { service: 'chat', type: 'room', id: row.slug });
    assert.deepStrictEqual(room.thread.views, ['channel']);
});
