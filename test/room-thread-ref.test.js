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

// existing-main-upgrade-and-both-orders: the migration runner refuses a file numbered below one already applied, so
// a database migrated with every file numbered below this one must take it, and it must agree with #967's channel migration
// (servers.js: the same column and unique index) whichever of the two is merged, and so numbered, first.
t('existing-main-upgrade-and-both-orders: a database at main upgrades, and either order with the channel migration works', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const { createDb } = require('openvibe-sdk/db');
    const quiet = { log() {}, info() {}, warn() {}, error() {} };
    const MIGRATIONS = path.join(__dirname, '..', 'migrations');
    const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
    const ours = files.find((f) => /^\d{4,}_room_thread_refs\.sql$/.test(f));
    assert.ok(ours, 'the room thread reference migration exists');
    const idOf = (f) => f.split('_')[0];
    const numbers = files.map(idOf);
    assert.deepStrictEqual(numbers.filter((n, i) => numbers.indexOf(n) !== i), [], 'no two migrations share a number (the runner refuses to boot)');
    // The database at main is every file numbered below ours; a migration someone adds later is not main's.
    const mainFiles = files.filter((f) => idOf(f) < idOf(ours));
    const last = idOf(mainFiles[mainFiles.length - 1]);
    assert.ok(idOf(ours) > last, `${ours} is numbered after main's last migration ${mainFiles[mainFiles.length - 1]}`);
    const width = idOf(ours).length;
    const num = (n) => String(n).padStart(width, '0');
    // #967's channel migration as written (server/rooms/servers.js mints the channel ids).
    const CHANNEL_SQL = '-- phase: expand\nALTER TABLE rooms ADD COLUMN IF NOT EXISTS thread_id text COLLATE "C";\nCREATE UNIQUE INDEX IF NOT EXISTS idx_rooms_thread_id ON rooms (thread_id) WHERE thread_id IS NOT NULL;\n';
    const OURS_SQL = fs.readFileSync(path.join(MIGRATIONS, ours), 'utf8');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-room-thread-ref-'));
    const dirOf = (name, extra) => {
        const dir = path.join(tmp, name);
        fs.mkdirSync(dir);
        for (const f of mainFiles) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(dir, f));
        for (const [f, sql] of Object.entries(extra)) fs.writeFileSync(path.join(dir, f), sql);
        return dir;
    };
    const mainDir = dirOf('main', {});
    const orders = {
        upgrade: MIGRATIONS,
        roomsFirst: dirOf('rooms-first', { [ours]: OURS_SQL, [`${num(Number(idOf(ours)) + 1)}_room_thread_id.sql`]: CHANNEL_SQL }),
        channelsFirst: dirOf('channels-first', { [`${num(Number(last) + 1)}_room_thread_id.sql`]: CHANNEL_SQL, [`${num(Number(last) + 2)}_room_thread_refs.sql`]: OURS_SQL }),
    };
    const seeded = path.join(tmp, 'db-main');
    let d = createDb({ pglite: seeded, service: 'chat-thread-ref-upgrade', log: quiet });
    try {
        // A database the current main release migrated, with rooms its writers made (no thread_id column yet).
        await d.migrate({ dir: mainDir, log: quiet });
        assert.strictEqual(await d.maybe("SELECT 1 AS found FROM information_schema.columns WHERE table_name = 'rooms' AND column_name = 'thread_id'"), null, 'main has no rooms.thread_id yet');
        const server = await d.one("INSERT INTO chat_servers (slug, name, owner_id) VALUES ('thread-upgrade', 'Thread Upgrade', 1) RETURNING id");
        await d.query("INSERT INTO rooms (slug, name, kind, visibility, owner_id) VALUES ('legacy-community', 'Legacy', 'community', 'public', 1), ('legacy-agent', 'Agent', 'agent_stream', 'public', 1)");
        await d.query("INSERT INTO rooms (slug, name, kind, visibility, owner_id, server_id) VALUES ('legacy-channel', 'Channel', 'community', 'public', 1, $1)", [server.id]);
    } finally { await d.close(); }

    try {
        for (const [name, dir] of Object.entries(orders)) {
            const copy = path.join(tmp, `db-${name}`);
            fs.cpSync(seeded, copy, { recursive: true });
            d = createDb({ pglite: copy, service: `chat-thread-ref-${name}`, log: quiet });
            try {
                const ran = await d.migrate({ dir, log: quiet });
                assert.deepStrictEqual(ran.held, [], `${name}: nothing is held`);
                const rows = Object.fromEntries((await d.many("SELECT slug, thread_id FROM rooms WHERE slug LIKE 'legacy-%'")).map((r) => [r.slug, r.thread_id]));
                assert.match(rows['legacy-community'], REF, `${name}: an existing room gets its reference`);
                assert.match(rows['legacy-agent'], REF, `${name}: an existing stream room gets its reference`);
                assert.notStrictEqual(rows['legacy-community'], rows['legacy-agent'], `${name}: references differ`);
                assert.strictEqual(rows['legacy-channel'], null, `${name}: server channels are left to servers.js`);
                const idx = await d.many("SELECT indexdef FROM pg_indexes WHERE tablename = 'rooms' AND indexname = 'idx_rooms_thread_id'");
                assert.strictEqual(idx.length, 1, `${name}: one unique index`);
                assert.match(idx[0].indexdef, /UNIQUE/);
                assert.deepStrictEqual((await d.migrate({ dir, log: quiet })).applied, [], `${name}: a second boot applies nothing`);
            } finally { await d.close(); }
        }
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
