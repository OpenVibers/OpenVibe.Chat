'use strict';
/**
 * Media's trusted owner of a chat view ref follows what Chat holds (views plan, 12-22 review of #942):
 *   - the startup backfill reads its owners pages before it sends, so each batch reads them again under the ref's lock:
 *     a server withdrawn meanwhile is never bound again after its own clear (bind, clear, bind left the old owner
 *     bound in Media);
 *   - a change that ends or moves a binding (a server or room withdrawn, a server or channel archived, Services'
 *     archive of a room, an account erased) writes the refs in its own transaction (migration 0152) and sends them
 *     again, owner read from the database, until Media accepts them: a Media 503 no longer drops the revocation, and the
 *     next startup, which finds no public ref to backfill, still sends it.
 */
const assert = require('assert');
const http = require('http');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('views-ownership-outbox');
let h, ann, bob, media;
let mediaStatus = 200;
let publicServer = null;   // a server left public and bound by an earlier test (each person may make 5 a minute)
let failRef = null;   // a ref (kind:id) whose posts Media refuses while the others are taken
const posts = [];
const sv = () => require('../server/web/server-views');
const servers = () => require('../server/rooms/servers');
/** The owner Media holds for a ref now: the last accepted write (null when cleared, undefined when never written). */
const held = new Map();
const heldOf = (kind, id) => held.get(`${kind}:${id}`);
const outbox = async (kind, id) => Number((await h.db.get('SELECT COUNT(*) AS n FROM views_ownership_outbox WHERE kind = ? AND ref_id = ?', [kind, String(id)])).n);
const outboxAll = async () => Number((await h.db.get('SELECT COUNT(*) AS n FROM views_ownership_outbox')).n);
const fresh = async (name, who = ann) => {
    const r = await h.http('POST', '/api/chat/servers', { token: who.token, body: { name } });
    assert.strictEqual(r.status, 201, r.text);
    const server = await servers().bySlug(r.body.server.slug);
    const rooms = await h.db.all('SELECT id, channel_slug FROM rooms WHERE server_id = ? ORDER BY id', [server.id]);
    return { server, rooms, general: rooms.find((x) => x.channel_slug === 'general') };
};
const refsOf = (s) => [['server', s.server.slug], ...s.rooms.flatMap((r) => [['room', String(r.id)], ...(r.channel_slug ? [['channel', `${s.server.slug}/${r.channel_slug}`]] : [])])];
/** Bind the server's refs as Media holds them after its pages were drawn. */
const bindAll = async (s) => {
    sv().resetOwnershipCache();
    assert.strictEqual(await sv().syncOwnership(sv().ownershipRefsForServer(s.server, s.rooms, ann.subject_id)), true);
    for (const [k, id] of refsOf(s)) assert.strictEqual(heldOf(k, id), ann.subject_id, `${k}:${id} is bound to its owner`);
};
const expectCleared = (s, what) => { for (const [k, id] of refsOf(s)) assert.strictEqual(heldOf(k, id), null, `${what}: ${k}:${id} is cleared in Media`); };

t('boot', async () => {
    h = await boot();
    ann = h.addUser('oboxann', { subject: ids.newId('user') });
    bob = h.addUser('oboxbob', { subject: ids.newId('user') });
    for (const u of [ann, bob]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
    media = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            res.setHeader('Content-Type', 'application/json');
            if (req.method === 'POST' && req.url.startsWith('/internal/views/chat-ownership')) {
                let body = {};
                try { body = JSON.parse(raw); } catch { /* not JSON */ }
                if (mediaStatus !== 200 || (failRef && (body.refs || []).some((r) => `${r.kind}:${r.id}` === failRef))) { res.statusCode = mediaStatus !== 200 ? mediaStatus : 503; res.end('{"error":"down"}'); return; }
                posts.push(body);
                for (const r of body.refs || []) held.set(`${r.kind}:${r.id}`, r.owner || null);
                res.end('{"ok":true}');
                return;
            }
            res.end('{}');
        });
    });
    await new Promise((r) => media.listen(0, '127.0.0.1', r));
    require('../server/config').media.baseUrl = `http://127.0.0.1:${media.address().port}`;
});

t('a server withdrawn while the startup backfill waited is never bound again after its clear', async () => {
    const s = await fresh('Backfill Race');
    await bindAll(s);
    sv().resetOwnershipCache();
    // The backfill has read the public server and its owner (its last read is the standalone rooms'); the owner withdraws
    // the server before the batch is sent. The clear reaches Media first, so the batch must not carry the old owner.
    const db = require('../server/db/database');
    const read = db.all;
    let withdrawn = null;
    db.all = async (sql, params) => {
        const rows = await read.call(db, sql, params);
        if (!withdrawn && /FROM rooms WHERE server_id IS NULL AND visibility = 'public'/.test(sql)) {
            withdrawn = (async () => { await servers().update(await servers().bySlug(s.server.slug), { id: ann.id, subject_id: ann.subject_id, username: ann.username }, { visibility: 'private' }); })();
            await withdrawn;
        }
        return rows;
    };
    let out;
    try { out = await sv().backfillOwnership({ resetCursor: true }); } finally { db.all = read; }
    assert.ok(withdrawn, 'the withdrawal ran between the backfill\'s reads and its send');
    assert.strictEqual(out.ok, true);
    expectCleared(s, 'after the backfill');
    const mine = posts.flatMap((p) => p.refs || []).filter((r) => r.kind === 'server' && r.id === s.server.slug).map((r) => r.owner || null);
    assert.ok(!mine.slice(mine.indexOf(null)).includes(ann.subject_id), `no bind after the clear: ${JSON.stringify(mine)}`);
    assert.strictEqual(await outboxAll(), 0, 'what Media accepted is out of the queue');
});

t('a withdrawal Media refused is queued with the change and sent again until Media takes it', async () => {
    const s = await fresh('Withdraw Down');
    await bindAll(s);
    mediaStatus = 503;
    await servers().update(await servers().bySlug(s.server.slug), { id: ann.id, subject_id: ann.subject_id, username: ann.username }, { visibility: 'private' });
    assert.strictEqual(heldOf('server', s.server.slug), ann.subject_id, 'Media (down) still holds the owner');
    for (const [k, id] of refsOf(s)) assert.ok(await outbox(k, id) >= 1, `${k}:${id} is queued with the withdrawal`);
    assert.strictEqual(await sv().flushOwnershipOutbox({ timeoutMs: 1000 }), false, 'a pass against a Media that is still down reports it and keeps the rows');
    assert.ok(await outbox('server', s.server.slug) >= 1);
    // The next startup: the server is private, so the backfill finds nothing of it to send. The queue does.
    mediaStatus = 200;
    sv().resetOwnershipCache();
    await sv().backfillOwnership({ resetCursor: true });
    assert.strictEqual(await sv().flushOwnershipOutbox(), true);
    expectCleared(s, 'once Media is back');
    assert.strictEqual(await outbox('server', s.server.slug), 0);
    assert.strictEqual(await outboxAll(), 0);
});

t('a change that lands while a pass runs keeps its own row, and the retry sends the owner as it is then', async () => {
    const s = await fresh('Outbox Race');
    publicServer = s;
    await bindAll(s);
    mediaStatus = 503;
    await servers().update(await servers().bySlug(s.server.slug), { id: ann.id, subject_id: ann.subject_id, username: ann.username }, { visibility: 'private' });
    // Published again before Media is back: the retry binds the owner, it does not replay the old clear.
    await servers().update(await servers().bySlug(s.server.slug), { id: ann.id, subject_id: ann.subject_id, username: ann.username }, { visibility: 'public' });
    mediaStatus = 200;
    sv().resetOwnershipCache();
    assert.strictEqual(await sv().flushOwnershipOutbox(), true);
    for (const [k, id] of refsOf(s)) assert.strictEqual(heldOf(k, id), ann.subject_id, `${k}:${id} is bound again`);
    assert.strictEqual(await outboxAll(), 0);
});

t('an archived server and an archived channel queue their revocations while Media is down', async () => {
    const s = await fresh('Archive Down');
    const owner = { id: ann.id, subject_id: ann.subject_id, username: ann.username };
    const chan = await servers().createChannel(await servers().bySlug(s.server.slug), owner, { name: 'Side', kind: 'text' });
    const all = { server: s.server, rooms: await h.db.all('SELECT id, channel_slug FROM rooms WHERE server_id = ? ORDER BY id', [s.server.id]) };
    await bindAll(all);
    mediaStatus = 503;
    await servers().deleteChannel(await servers().bySlug(s.server.slug), owner, chan);
    assert.ok(await outbox('room', chan.id) >= 1 && await outbox('channel', `${s.server.slug}/${chan.channel_slug}`) >= 1, 'the channel archive queued its room and channel refs');
    await servers().archive(await servers().bySlug(s.server.slug), owner);
    for (const [k, id] of refsOf(all)) assert.ok(await outbox(k, id) >= 1, `${k}:${id} is queued with the server's archive`);
    assert.strictEqual(heldOf('server', s.server.slug), ann.subject_id, 'Media (down) still holds the owner');
    mediaStatus = 200;
    sv().resetOwnershipCache();
    assert.strictEqual(await sv().flushOwnershipOutbox(), true);
    expectCleared(all, 'after the archives');
    assert.strictEqual(await outboxAll(), 0);
});

t('Services\' archive of a room clears its binding, and a Media that is down gets it later', async () => {
    const r = await h.http('POST', '/api/chat/rooms', { token: bob.token, body: { name: 'Control Lobby' } });
    assert.strictEqual(r.status, 201, r.text);
    const room = r.body.room;
    sv().resetOwnershipCache();
    assert.strictEqual(await sv().syncOwnership([{ kind: 'room', id: String(room.id), owner: bob.subject_id }]), true);
    assert.strictEqual(heldOf('room', room.id), bob.subject_id);
    const token = h.serviceToken(['chat.resource.control'], { sub: 'svc:services' });
    const archive = (key) => h.http('POST', '/api/v1/resources/control', { token, body: {
        action: 'archive', owned: { kind: 'chat.room', id: room.slug }, owner: { type: 'user', id: bob.subject_id },
        on_behalf_of: { type: 'user', id: bob.subject_id }, idempotency_key: key,
    } });
    mediaStatus = 503;
    const done = await archive(`idem_room_outbox_${Date.now()}`);
    assert.deepStrictEqual([done.status, done.body.state, done.body.result], [200, 'done', { archived: true, changed: true }], done.text);
    assert.ok(await outbox('room', room.id) >= 1, 'the archive queued the room\'s revocation');
    assert.strictEqual(heldOf('room', room.id), bob.subject_id);
    mediaStatus = 200;
    sv().resetOwnershipCache();
    assert.strictEqual(await sv().flushOwnershipOutbox(), true);
    assert.strictEqual(heldOf('room', room.id), null, 'Media no longer holds the archived room\'s owner');
});

t('an erased account\'s servers and rooms are queued in the erasure itself', async () => {
    const accountData = require('../server/chat/account-data');
    const mine = await h.http('POST', '/api/chat/rooms', { token: bob.token, body: { name: 'Erased Room' } });
    assert.strictEqual(mine.status, 201, mine.text);
    const room = mine.body.room;
    sv().resetOwnershipCache();
    assert.strictEqual(await sv().syncOwnership([{ kind: 'room', id: String(room.id), owner: bob.subject_id }]), true);
    mediaStatus = 503;
    await accountData.erase(h.db.getDb(), [bob.subject_id]);
    assert.strictEqual(await h.db.get('SELECT id FROM rooms WHERE id = ?', [room.id]), undefined, 'the room went with its owner');
    assert.ok(await outbox('room', room.id) >= 1, 'the erasure queued the room\'s revocation in its transaction');
    assert.strictEqual(heldOf('room', room.id), bob.subject_id);
    mediaStatus = 200;
    sv().resetOwnershipCache();
    assert.strictEqual(await sv().flushOwnershipOutbox(), true, 'a ref that is gone is sent as nobody\'s');
    assert.strictEqual(heldOf('room', room.id), null);
    assert.strictEqual(await outboxAll(), 0);
});

t('Media\'s reader switch is not turned on while a revocation is still queued', async () => {
    const s = await fresh('Switch Waits');
    await bindAll(s);
    // The server is archived while Media refuses the archived channel's ref only: the pass over the public refs is
    // complete, but one revocation is still unsent.
    failRef = `server:${s.server.slug}`;
    await servers().archive(await servers().bySlug(s.server.slug), { id: ann.id, subject_id: ann.subject_id, username: ann.username });
    assert.ok(await outbox('server', s.server.slug) >= 1);
    sv().resetOwnershipCache();
    const waiting = await sv().backfillOwnership({ resetCursor: true });
    assert.strictEqual(waiting.ok, true, 'the public refs went through');
    assert.strictEqual(waiting.capped, false);
    assert.strictEqual(waiting.activated, false, 'the reader switch waits for the queued revocation');
    failRef = null;
    sv().resetOwnershipCache();
    const done = await sv().backfillOwnership({ resetCursor: true });
    assert.strictEqual(done.activated, true, 'with the queue empty it turns the switch on');
    assert.strictEqual(await outboxAll(), 0);
    expectCleared(s, 'before the switch');
});

t('a failed owner read sends nothing and keeps the rows; refs Media would never take are dropped', async () => {
    const s = publicServer;
    await bindAll(s);
    await h.db.run("INSERT INTO views_ownership_outbox (kind, ref_id) VALUES ('server', ?), ('dm', 'never'), ('room', 'x')", [s.server.slug]);
    const db = require('../server/db/database');
    const read = db.all;
    const before = posts.length;
    db.all = async (sql, params) => { if (/FROM chat_servers WHERE slug IN/.test(sql)) throw new Error('database down'); return read.call(db, sql, params); };
    try { assert.strictEqual(await sv().flushOwnershipOutbox(), false); } finally { db.all = read; }
    assert.strictEqual(posts.length, before, 'a failed read is not "no owner": nothing was sent');
    assert.strictEqual(heldOf('server', s.server.slug), ann.subject_id);
    assert.ok(await outbox('server', s.server.slug) >= 1, 'the row stays');
    assert.strictEqual(await sv().flushOwnershipOutbox(), true);
    assert.strictEqual(await outboxAll(), 0, 'the unsendable refs are gone too');
    assert.strictEqual(heldOf('server', s.server.slug), ann.subject_id, 'the server is still public: its owner stays');
});

t.run(async () => { if (media) await new Promise((r) => media.close(r)); if (h && h.close) await h.close(); });
