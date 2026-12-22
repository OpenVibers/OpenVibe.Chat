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

t('Live create/reconnect and authorized readers get the stored stream-room thread; private stays hidden', async () => {
    const crypto = require('node:crypto');
    const agentRoom = require('../server/chat/agent-room');
    const view = require('../server/chat/agent-room-view');
    const id = ids.newId('agent_stream');
    const slug = String(agentRoom.roomIdOf(id)).toLowerCase();
    const token = h.serviceToken(['chat.live_bridge.write']);
    const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
    const secret = 'abcdefghijklmnopqrstuv';
    let live = 'public';
    view._setAccessCheck(async (_id, key) => (live === 'public' ? 'public' : live === 'unlisted' && key === secret ? 'unlisted' : null));
    const post = (body) => h.http('POST', '/internal/chat/agent-room', { token, body });
    try {
        const pub = await post({ agent_stream_id: id, owner_subject: ann.subject_id, name: 'Public Stream Thread', visibility: 'public' });
        assert.strictEqual(pub.status, 200, pub.text);
        const row = await h.db.get('SELECT * FROM rooms WHERE slug = ?', [slug]);
        assert.ok(row && REF.test(row.thread_id), 'the stream room has a stored thread id');
        assert.strictEqual(pub.body.thread.id, row.thread_id, 'Live create receives the stored thread reference');
        assert.strictEqual(pub.body.thread.kind, 'stream-room');
        assert.deepStrictEqual(pub.body.thread.owner, { service: 'chat', type: 'room', id: slug });
        const read = await h.http('GET', `/api/chat/agent-rooms/${id}`);
        assert.strictEqual(read.status, 200, read.text);
        assert.deepStrictEqual(read.body.thread, pub.body.thread, 'an authorized public reader gets the stored reference');
        live = 'unlisted';
        const unlisted = await post({ agent_stream_id: id, owner_subject: ann.subject_id, name: 'Public Stream Thread', visibility: 'unlisted', link_secret_hash: hash(secret) });
        assert.strictEqual(unlisted.status, 200, unlisted.text);
        assert.deepStrictEqual(unlisted.body.thread, pub.body.thread, 'Live reconnect keeps and returns the same stored reference');
        assert.strictEqual((await h.http('GET', `/api/chat/agent-rooms/${id}`)).status, 404);
        const gated = await h.http('GET', `/api/chat/agent-rooms/${id}?k=${secret}`);
        assert.strictEqual(gated.status, 200, gated.text);
        assert.deepStrictEqual(gated.body.thread, pub.body.thread, 'an authorized unlisted reader gets the stored reference');
        live = 'private';
        assert.strictEqual((await h.http('GET', `/api/chat/agent-rooms/${id}`)).status, 404);
        assert.strictEqual((await h.http('GET', `/api/chat/agent-rooms/${id}?k=${secret}`)).status, 404);
        const priv = await post({ agent_stream_id: id, owner_subject: ann.subject_id, name: 'Public Stream Thread', visibility: 'private' });
        assert.strictEqual(priv.status, 200, priv.text);
        assert.strictEqual(priv.body.thread, null, 'a private room keeps its thread reference hidden');
    } finally { view._setAccessCheck(null); }
});

t('new Vibe rooms mint a reference and legacy or renamed rows heal once without replacing valid IDs', async () => {
    const vibe = require('../server/rooms/vibe');
    const rooms = require('../server/rooms/rooms');
    const created = await vibe.createRoom(ann, 'Vibe Thread Room');
    assert.match(created.thread_id, REF, 'a new Vibe room mints a thread id');
    const shape = await rooms.publicRoom(created);
    assert.strictEqual(shape.thread.id, created.thread_id);
    assert.strictEqual(shape.thread.kind, 'room');
    const legacy = await h.db.run("INSERT INTO rooms (slug, name, kind, visibility, owner_id, owner_subject, assistant) VALUES (?, ?, 'community', 'private', ?, ?, 1)",
        ['v-legacy-thread', 'Legacy Vibe', ann.id, ann.subject_id]);
    const legacyId = Number(legacy.lastInsertRowid);
    assert.strictEqual((await h.db.get('SELECT thread_id FROM rooms WHERE id = ?', [legacyId])).thread_id, null, 'legacy writer left it null');
    const renamed = await vibe.rename(await h.db.get('SELECT * FROM rooms WHERE id = ?', [legacyId]), ann, 'Renamed Legacy Vibe');
    assert.match(renamed.thread.id, REF, 'a legacy Vibe room receives a reference on rename');
    assert.strictEqual((await h.db.get('SELECT thread_id FROM rooms WHERE id = ?', [legacyId])).thread_id, renamed.thread.id, 'the healed reference is persisted');
    const before = (await h.db.get('SELECT thread_id FROM rooms WHERE id = ?', [created.id])).thread_id;
    const renamedExisting = await vibe.rename(await h.db.get('SELECT * FROM rooms WHERE id = ?', [created.id]), ann, 'Renamed Vibe Thread');
    assert.strictEqual(renamedExisting.thread.id, before, 'a valid reference is kept through rename');
    assert.strictEqual((await h.db.get('SELECT thread_id FROM rooms WHERE id = ?', [created.id])).thread_id, before);
});
