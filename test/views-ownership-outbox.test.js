'use strict';
/**
 * Media's trusted owner of a chat view ref follows what Chat holds (views plan, 12-22 review of #942):
 *   - the startup backfill reads its owners pages before it sends, so each batch reads them again under the ref's lock:
 *     a server withdrawn meanwhile is never bound again after its own clear (bind, clear, bind left the old owner
 *     bound in Media);
 *   - a change that ends or moves a binding (a server or room withdrawn, a server or channel archived, Services'
 *     archive of a room, an account erased) writes the refs in its own transaction (migration 0164) and sends them
 *     again, owner read from the database, until Media accepts them: a Media 503 no longer drops the revocation, and the
 *     next startup, which finds no public ref to backfill, still sends it;
 *   - a queued change leaves the outbox only on Media's acknowledgment of its own send: a clear Chat once saw accepted
 *     is not trusted after a bind whose reply was lost (12-27 review of #942);
 *   - a channel slug an archived channel had and a new one took is owned as the active row says, in any row order, and
 *     on the page path too: a late render of the archived channel never clears the new one's binding;
 *   - a send with no answer may still be applied by Media after a later change's acknowledged send, at any time: every
 *     send carries a version taken before its owners are read, so the later clear carries the higher one and Media
 *     (which writes a ref only over a lower version) refuses the late bind; a Media whose answer does not say it keeps
 *     the newest version acknowledges nothing, and Media's reader switch is not turned on while any row is queued, a
 *     change committed after the last pass included (12-27 review of #942, point 2).
 *
 *   - today's Media writes every send as it arrives and turns its reader switch on as soon as an activation arrives,
 *     whatever Chat then makes of its plain answer: Chat asks first (a send naming no ref) and sends such a Media
 *     clears only, never an owner and never the activation, and a pass over the queue sends every page of it, not
 *     only the first 200 rows again and again (12-27 review of #942, points 1-3).
 *
 * The stub Media below is the one the companion change (OpenVibe.Media) must be: a send with a version is applied per
 * ref only over a lower stored version (a clear keeps its version), and its answer says versioned: true, also to a send
 * naming no ref; a send without one is applied as today's Media applies every write, in arrival order. `legacy` makes
 * it today's Media.
 */
const assert = require('assert');
const http = require('http');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('views-ownership-outbox');
let h, ann, bob, cy, dee, media;
let mediaStatus = 200;
let publicServer = null;   // a server left public and bound by an earlier test (each person may make 5 a minute)
let failRef = null;   // a ref (kind:id) whose posts Media refuses while the others are taken
let loseReply = false;   // Media applies the post, then the connection drops before its answer
let stall = null;   // a function: Media takes the post, tells it, and applies it only when the test says (stalled)
let legacy = false;   // today's Media: applies every write as it arrives and does not say it keeps the newest version
let readsActive = false;   // Media's reader switch: today's Media turns it on as soon as an activation arrives
let holdAll = false;   // Media takes every send of refs and answers none until the test releases it (slow or down)
const heldSends = [];
const stalled = [];
const stalledBodies = [];
const posts = [];
const probes = [];   // Chat's questions whether Media keeps versions (a send naming no ref)
const sv = () => require('../server/web/server-views');
const servers = () => require('../server/rooms/servers');
/** The owner Media holds for a ref now: the last accepted write (null when cleared, undefined when never written). */
const held = new Map();
const versions = new Map();   // the version Media stored with each ref's owner
const heldOf = (kind, id) => held.get(`${kind}:${id}`);
/** Media applies a post: per ref only over a lower version when it carries one (legacy: every ref, as it comes). */
const apply = (body) => {
    const v = Number.isSafeInteger(body.version) ? body.version : null;
    for (const r of body.refs || []) {
        const key = `${r.kind}:${r.id}`;
        if (!legacy && v != null && versions.has(key) && versions.get(key) >= v) continue;
        held.set(key, r.owner || null);
        if (!legacy && v != null) versions.set(key, v);
    }
};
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
    cy = h.addUser('oboxcy', { subject: ids.newId('user') });
    dee = h.addUser('oboxdee', { subject: ids.newId('user') });   // each person may make 5 servers a minute
    for (const u of [ann, bob, cy, dee]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
    media = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            res.setHeader('Content-Type', 'application/json');
            if (req.method === 'POST' && req.url.startsWith('/internal/views/chat-ownership')) {
                let body = {};
                try { body = JSON.parse(raw); } catch { /* not JSON */ }
                if (mediaStatus !== 200 || (failRef && (body.refs || []).some((r) => `${r.kind}:${r.id}` === failRef))) { res.statusCode = mediaStatus !== 200 ? mediaStatus : 503; res.end('{"error":"down"}'); return; }
                if (body.probe === true && !(body.refs || []).length && !body.activate) { probes.push(body); res.end(legacy ? '{"ok":true,"updated":0}' : '{"ok":true,"versioned":true}'); return; }
                if (holdAll && (body.refs || []).length) {
                    heldSends.push(() => { posts.push(body); apply(body); if (!res.writableEnded && !req.socket.destroyed) res.end('{"ok":true,"versioned":true}'); });
                    return;
                }
                if (stall) {
                    const told = stall;
                    stall = null;
                    stalledBodies.push(body);
                    stalled.push(() => { apply(body); req.socket.destroy(); });
                    told();
                    return;
                }
                posts.push(body);
                apply(body);
                if (body.activate === true) readsActive = true;
                if (loseReply) { req.socket.destroy(); return; }
                res.end(legacy ? '{"ok":true}' : '{"ok":true,"versioned":true}');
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
            withdrawn = (async () => { await servers().update(await servers().bySlug(s.server.slug), { id: ann.id, subject_id: ann.subject_id, username: ann.username }, { visibility: 'private' }); await sv().flushOwnershipOutbox(); })();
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
    await sv().flushOwnershipOutbox();   // the update does not wait for Media: its drain runs on its own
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
    await sv().flushOwnershipOutbox();   // the update does not wait for Media: its drain runs on its own
    // Published again before Media is back: the retry binds the owner, it does not replay the old clear.
    await servers().update(await servers().bySlug(s.server.slug), { id: ann.id, subject_id: ann.subject_id, username: ann.username }, { visibility: 'public' });
    await sv().flushOwnershipOutbox();   // the update does not wait for Media: its drain runs on its own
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

t('a clear seen accepted is not trusted after a bind whose reply was lost: the withdrawal waits for Media\'s answer', async () => {
    const s = await fresh('Lost Reply', cy);
    const actor = { id: cy.id, subject_id: cy.subject_id, username: cy.username };
    sv().resetOwnershipCache();
    assert.strictEqual(await sv().syncOwnership(sv().ownershipRefsForServer(s.server, s.rooms, cy.subject_id)), true);
    // From here the cache is what the changes leave: no reset between the steps.
    await servers().update(await servers().bySlug(s.server.slug), actor, { visibility: 'private' });
    await sv().flushOwnershipOutbox();   // the update does not wait for Media: its drain runs on its own
    expectCleared(s, 'after the first withdrawal');
    assert.strictEqual(await outboxAll(), 0);
    // Published again: Media binds the owner, but its answer never comes back.
    loseReply = true;
    try { await servers().update(await servers().bySlug(s.server.slug), actor, { visibility: 'public' }); await sv().flushOwnershipOutbox(); } finally { loseReply = false; }
    assert.strictEqual(heldOf('server', s.server.slug), cy.subject_id, 'Media took the bind');
    assert.ok(await outbox('server', s.server.slug) >= 1, 'with no answer the publish stays queued');
    // Withdrawn again with Media answering: the clear must be sent, not skipped on the cached earlier clear.
    const before = posts.length;
    await servers().update(await servers().bySlug(s.server.slug), actor, { visibility: 'private' });
    await sv().flushOwnershipOutbox();   // the update does not wait for Media: its drain runs on its own
    expectCleared(s, 'after the second withdrawal');
    assert.ok(posts.length > before, 'the queued refs were sent to Media');
    // The clear carries a higher version than the bind whose answer was lost: nothing of that bind can land over it.
    assert.strictEqual(await outboxAll(), 0, 'the publish\'s row and the withdrawal\'s left on Media\'s answer');
});

t('a bind Media applies after a later withdrawal was acknowledged is refused: the clear carries the higher version', async () => {
    const s = await fresh('Late Bind', cy);
    const actor = { id: cy.id, subject_id: cy.subject_id, username: cy.username };
    sv().resetOwnershipCache();
    // A page binds the owner; Media takes the request but is slow, and Chat stops waiting (its timeout) while Media still
    // has it. The abort comes when Media holds the post, so the order does not hang on a timer.
    let abort = null;
    const fetchImpl = (url, o) => {
        const ac = new AbortController();
        abort = () => ac.abort(new DOMException('The operation timed out.', 'TimeoutError'));
        return fetch(url, { ...o, signal: ac.signal });
    };
    stall = () => abort();
    stalledBodies.length = 0;
    assert.strictEqual(await sv().syncOwnership(sv().ownershipRefsForServer(s.server, s.rooms, cy.subject_id), { fetchImpl }), false, 'Chat saw no answer');
    assert.strictEqual(stalled.length, 1, 'Media still has the bind');
    assert.strictEqual(heldOf('server', s.server.slug), undefined, 'and has not applied it yet');
    // The owner withdraws the server; Media acknowledges the clear, and nothing is left in the queue.
    const before = posts.length;
    await servers().update(await servers().bySlug(s.server.slug), actor, { visibility: 'private' });
    await sv().flushOwnershipOutbox();   // the update does not wait for Media: its drain runs on its own
    expectCleared(s, 'after the withdrawal');
    assert.strictEqual(await outboxAll(), 0, 'the acknowledged clear ended the withdrawal\'s rows');
    const clear = posts.slice(before).find((p) => (p.refs || []).some((r) => r.kind === 'server' && r.id === s.server.slug));
    const late = stalledBodies[0];
    assert.ok(Number.isSafeInteger(late.version) && late.version > 0, `the bind carries a version: ${late.version}`);
    assert.ok(clear && Number.isSafeInteger(clear.version) && clear.version > late.version, `the clear carries a higher one: ${clear && clear.version} > ${late.version}`);
    // Then Media's slow handler resumes, long after any hold, with the queue empty: the old owner stays out.
    stalled.shift()();
    expectCleared(s, 'after the late bind came in');
    assert.strictEqual(await outboxAll(), 0);
});

t('a Media that does not say it keeps the newest version acknowledges nothing: the clear stays queued, the switch off', async () => {
    const s = await fresh('Old Media', dee);
    const actor = { id: dee.id, subject_id: dee.subject_id, username: dee.username };
    legacy = true;
    try {
        sv().resetOwnershipCache();
        assert.strictEqual(await sv().syncOwnership(sv().ownershipRefsForServer(s.server, s.rooms, dee.subject_id)), false, 'a plain ok is no acceptance');
        await servers().update(await servers().bySlug(s.server.slug), actor, { visibility: 'private' });
        await sv().flushOwnershipOutbox();   // the update does not wait for Media: its drain runs on its own
        expectCleared(s, 'today\'s Media applied the clear');
        for (const [k, id] of refsOf(s)) assert.ok(await outbox(k, id) >= 1, `${k}:${id} stays queued: a late bind could still land over it`);
        assert.strictEqual(await sv().flushOwnershipOutbox(), false, 'every pass sends it again');
        const before = posts.length;
        sv().resetOwnershipCache();
        const out = await sv().backfillOwnership({ resetCursor: true });
        assert.strictEqual(out.activated, false, 'the reader switch stays off');
        assert.ok(!posts.slice(before).some((p) => p.activate === true), 'no activation was sent');
    } finally { legacy = false; }
    sv().resetOwnershipCache();
    assert.strictEqual(await sv().flushOwnershipOutbox(), true, 'a Media that keeps the newest version takes it');
    expectCleared(s, 'once Media keeps versions');
    assert.strictEqual(await outboxAll(), 0);
});

t('the reader switch is not turned on when a change commits after the backfill\'s last pass over the queue', async () => {
    const s = await fresh('Switch Race', dee);
    sv().resetOwnershipCache();
    assert.strictEqual(await sv().syncOwnership(sv().ownershipRefsForServer(s.server, s.rooms, dee.subject_id)), true);
    const db = require('../server/db/database');
    const read = db.all;
    let committed = false;
    // The queue's last page comes back empty, and at that moment the owner withdraws the server (its own flush not yet
    // run): the row is in the table when the backfill would turn the switch on.
    db.all = async (sql, params) => {
        const rows = await read.call(db, sql, params);
        if (!committed && /FROM views_ownership_outbox WHERE id > \?/.test(sql) && !rows.length) {
            committed = true;
            await h.db.run("UPDATE chat_servers SET visibility = 'private' WHERE id = ?", [s.server.id]);
            await sv().queueOwnership(sv().ownershipRefsForServer(s.server, s.rooms, null));
        }
        return rows;
    };
    let out;
    const before = posts.length;
    try { out = await sv().backfillOwnership({ resetCursor: true }); } finally { db.all = read; }
    assert.ok(committed, 'the change committed after the pass over the queue');
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.activated, false, 'a queued revocation holds the switch');
    assert.ok(!posts.slice(before).some((p) => p.activate === true), 'no activation was sent');
    assert.strictEqual(heldOf('server', s.server.slug), dee.subject_id, 'Media still holds the owner until the row is sent');
    sv().resetOwnershipCache();
    const done = await sv().backfillOwnership({ resetCursor: true });
    assert.strictEqual(done.activated, true, 'the next pass sends it, then turns the switch on');
    expectCleared(s, 'before the switch');
    assert.strictEqual(await outboxAll(), 0);
});

t('a late render of an archived channel never clears the binding of the new channel that took its slug', async () => {
    const s = await fresh('Late Render', cy);
    const actor = { id: cy.id, subject_id: cy.subject_id, username: cy.username };
    const old = await servers().createChannel(await servers().bySlug(s.server.slug), actor, { name: 'Side', kind: 'text' });
    await servers().deleteChannel(await servers().bySlug(s.server.slug), actor, old);
    const now = await servers().createChannel(await servers().bySlug(s.server.slug), actor, { name: 'Side', kind: 'text' });
    assert.strictEqual(now.channel_slug, old.channel_slug, 'the new channel took the archived one\'s slug');
    const channel = `${s.server.slug}/${now.channel_slug}`;
    // The new channel's page bound it.
    sv().resetOwnershipCache();
    assert.strictEqual(await sv().syncOwnership([{ kind: 'server', id: s.server.slug, owner: cy.subject_id },
        { kind: 'room', id: String(now.id), owner: cy.subject_id }, { kind: 'channel', id: channel, owner: cy.subject_id }]), true);
    assert.strictEqual(heldOf('channel', channel), cy.subject_id);
    // A render of the archived channel that loaded its row before the archive binds now (server-pages.js).
    sv().resetOwnershipCache();
    const late = sv().bindOwnershipSoon([{ kind: 'server', id: s.server.slug, owner: cy.subject_id },
        { kind: 'room', id: String(old.id), owner: cy.subject_id }, { kind: 'channel', id: channel, owner: cy.subject_id }],
    () => sv().currentServerRefs(s.server.id, old.id));
    assert.ok(late, 'the late render sent its refs');
    assert.strictEqual(await late, true);
    assert.strictEqual(heldOf('room', old.id), null, 'the archived room is nobody\'s');
    assert.strictEqual(heldOf('channel', channel), cy.subject_id, 'the replacement channel keeps its owner');
    assert.strictEqual(heldOf('server', s.server.slug), cy.subject_id);
    assert.strictEqual(await outboxAll(), 0);
});

t('a slug an archived channel had and a new channel took is owned as the active row says, whatever the row order', async () => {
    const s = await fresh('Slug Reuse', cy);
    const actor = { id: cy.id, subject_id: cy.subject_id, username: cy.username };
    const old = await servers().createChannel(await servers().bySlug(s.server.slug), actor, { name: 'Side', kind: 'text' });
    await servers().deleteChannel(await servers().bySlug(s.server.slug), actor, old);
    const now = await servers().createChannel(await servers().bySlug(s.server.slug), actor, { name: 'Side', kind: 'text' });
    assert.strictEqual(now.channel_slug, old.channel_slug, 'the new channel took the archived one\'s slug');
    const ref = { kind: 'channel', id: `${s.server.slug}/${now.channel_slug}`, owner: null };
    const db = require('../server/db/database');
    const read = db.all;
    for (const order of ['as stored', 'reversed']) {
        db.all = async (sql, params) => {
            const rows = await read.call(db, sql, params);
            return order === 'reversed' && /r\.channel_slug = \?/.test(sql) ? rows.slice().reverse() : rows;
        };
        try {
            assert.deepStrictEqual(await sv().currentOwners([ref]), [{ ...ref, owner: cy.subject_id }], `the active channel's owner (${order})`);
            // The queue and the backfill read owners the same way: the replacement channel keeps its binding.
            sv().resetOwnershipCache();
            assert.strictEqual(await sv().syncOwnership([{ ...ref, owner: cy.subject_id }]), true);
            await sv().queueOwnership([ref]);
            assert.strictEqual(await sv().flushOwnershipOutbox(), true);
            assert.strictEqual(heldOf('channel', ref.id), cy.subject_id, `Media keeps the replacement channel's owner (${order})`);
        } finally { db.all = read; }
    }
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

t('today\'s Media is never sent an owner, so a bind it takes late can never land over a later clear', async () => {
    const s = await fresh('Never Late', bob);
    const actor = { id: bob.id, subject_id: bob.subject_id, username: bob.username };
    legacy = true;
    // A page binds the owner; were it sent, Media would take it and apply it only after Chat stopped waiting.
    let abort = null;
    const fetchImpl = (url, o) => {
        const ac = new AbortController();
        abort = () => ac.abort(new DOMException('The operation timed out.', 'TimeoutError'));
        return fetch(url, { ...o, signal: ac.signal });
    };
    stall = () => abort();
    stalledBodies.length = 0;
    const before = posts.length;
    const asked = probes.length;
    try {
        sv().resetOwnershipCache();
        assert.strictEqual(await sv().syncOwnership(sv().ownershipRefsForServer(s.server, s.rooms, bob.subject_id), { fetchImpl }), false, 'nothing was bound');
        stall = null;   // (only a send of refs would have been held)
        assert.ok(probes.length > asked, 'Chat asked Media whether it keeps versions');
        await servers().update(await servers().bySlug(s.server.slug), actor, { visibility: 'private' });
        await sv().flushOwnershipOutbox();   // the update does not wait for Media: its drain runs on its own
        // Media's slow handler resumes after the withdrawal, if it was ever given a bind.
        while (stalled.length) stalled.shift()();
        const sent = [...posts.slice(before), ...stalledBodies].flatMap((p) => p.refs || []);
        assert.deepStrictEqual(sent.filter((r) => r.owner), [], 'no send to today\'s Media named an owner');
        expectCleared(s, 'after the withdrawal and anything that came late');
    } finally { stall = null; legacy = false; }
    sv().resetOwnershipCache();
    assert.strictEqual(await sv().flushOwnershipOutbox(), true);
    assert.strictEqual(await outboxAll(), 0);
});

t('a transfer queued while Media is today\'s is sent as a clear: the former owner is never left bound', async () => {
    const s = await fresh('Moved Old', dee);
    sv().resetOwnershipCache();
    assert.strictEqual(await sv().syncOwnership(sv().ownershipRefsForServer(s.server, s.rooms, dee.subject_id)), true);
    for (const [k, id] of refsOf(s)) assert.strictEqual(heldOf(k, id), dee.subject_id, `${k}:${id} is bound to its owner`);
    legacy = true;
    const before = posts.length;
    try {
        // The owner is now someone else (as a transfer leaves it) and the change queues the server's refs.
        await h.db.run('UPDATE chat_servers SET owner_subject = ? WHERE id = ?', [bob.subject_id, s.server.id]);
        await sv().queueOwnership(sv().ownershipRefsForServer(s.server, s.rooms, null));
        assert.strictEqual(await sv().flushOwnershipOutbox(), false, 'today\'s Media acknowledges nothing');
        expectCleared(s, 'the former owner is out');
        assert.deepStrictEqual(posts.slice(before).flatMap((p) => p.refs || []).filter((r) => r.owner), [], 'the new owner is not written to it either');
        assert.ok(await outbox('server', s.server.slug) >= 1, 'the bind of the new owner is still owed');
    } finally { legacy = false; }
    sv().resetOwnershipCache();
    assert.strictEqual(await sv().flushOwnershipOutbox(), true);
    for (const [k, id] of refsOf(s)) assert.strictEqual(heldOf(k, id), bob.subject_id, `${k}:${id} is the new owner's once Media keeps versions`);
    assert.strictEqual(await outboxAll(), 0);
});

t('with today\'s Media every pass sends every queued revocation, not the first 200 rows again and again', async () => {
    const refs = Array.from({ length: 201 }, (_, i) => ({ kind: 'room', id: String(990001 + i), owner: null }));
    for (const r of refs) held.set(`room:${r.id}`, bob.subject_id);   // bound once, for rooms that are gone now
    await sv().queueOwnership(refs);
    legacy = true;
    try {
        for (let pass = 1; pass <= 3; pass++) {
            for (const r of refs) held.set(`room:${r.id}`, bob.subject_id);
            const before = posts.length;
            assert.strictEqual(await sv().flushOwnershipOutbox(), false, `pass ${pass}: nothing acknowledged`);
            const sent = new Set(posts.slice(before).flatMap((p) => p.refs || []).map((r) => r.id));
            assert.strictEqual(sent.size, 201, `pass ${pass} sent all 201 refs`);
            assert.ok(sent.has('990201'), `pass ${pass} sent the 201st`);
            for (const r of refs) assert.strictEqual(heldOf('room', r.id), null, `pass ${pass}: room ${r.id} is nobody's`);
            assert.strictEqual(await outboxAll(), 201, 'the rows stay for a Media that keeps versions');
        }
    } finally { legacy = false; }
    assert.strictEqual(await sv().flushOwnershipOutbox(), true, 'versioned answers drain both pages');
    assert.strictEqual(await outboxAll(), 0);
    const before = posts.length;
    assert.strictEqual(await sv().flushOwnershipOutbox(), true);
    assert.strictEqual(posts.length, before, 'an empty queue sends nothing');
});

t('an empty backfill never sends today\'s Media the activation; a Media that keeps versions gets it', async () => {
    const db = require('../server/db/database');
    const read = db.all;
    // No public server or room to backfill, nothing queued: the pass is complete at once.
    db.all = async (sql, params) => (/FROM chat_servers WHERE visibility = 'public'|FROM rooms WHERE server_id IS NULL AND visibility = 'public'/.test(sql) ? [] : read.call(db, sql, params));
    try {
        assert.strictEqual(await outboxAll(), 0);
        readsActive = false;
        legacy = true;
        const before = posts.length;
        const asked = probes.length;
        let out;
        try { out = await sv().backfillOwnership({ resetCursor: true }); } finally { legacy = false; }
        assert.deepStrictEqual([out.ok, out.capped, out.refs, out.activated], [true, false, 0, false], JSON.stringify(out));
        assert.ok(probes.length > asked, 'Chat asked first');
        assert.ok(!posts.slice(before).some((p) => p.activate === true), 'no activation was sent');
        assert.strictEqual(readsActive, false, 'today\'s Media\'s reader switch stays off');
        const done = await sv().backfillOwnership({ resetCursor: true });
        assert.strictEqual(done.activated, true);
        assert.strictEqual(readsActive, true, 'a Media that keeps versions turns it on');
    } finally { db.all = read; }
});

t('a room or server made private shuts its sockets out at once, while the send to Media is still on its way', async () => {
    // 12-28 review of #942, point 1: the change committed, then waited for Media before its four callers refreshed
    // the room's sockets, and a guest already following the room got a member's new line meanwhile. The guest must
    // be out of the room (room_left) while the drain to Media is still pending, through each caller.
    const owner = h.addUser('oboxeve', { subject: ids.newId('user') });
    const guest = h.addUser('oboxfay', { subject: ids.newId('user') });
    for (const u of [owner, guest]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
    const form = (path, fields) => fetch(`${h.base}${path}`, { method: 'POST', redirect: 'manual', body: new URLSearchParams(fields).toString(),
        headers: { cookie: `ov_token=${owner.token}`, 'content-type': 'application/x-www-form-urlencoded' } });
    const room = async (name) => {
        const r = await h.http('POST', '/api/chat/rooms', { token: owner.token, body: { name, visibility: 'public' } });
        assert.strictEqual(r.status, 201, r.text);
        return r.body.room.slug;
    };
    const server = async (name) => (await fresh(name, owner)).server;
    const channelOf = async (srv) => (await h.db.get("SELECT slug FROM rooms WHERE server_id = ? AND channel_slug = 'general'", [srv.id])).slug;
    const cases = [
        ['PATCH /api/chat/rooms/:slug', async () => { const slug = await room('Patch Hidden'); return { slug, go: () => h.http('PATCH', `/api/chat/rooms/${slug}`, { token: owner.token, body: { visibility: 'private' } }) }; }],
        ['POST /r/:slug/settings', async () => { const slug = await room('Form Hidden'); return { slug, go: () => form(`/r/${slug}/settings`, { visibility: 'private' }) }; }],
        ['PATCH /api/chat/servers/:slug', async () => { const srv = await server('Patch Server Hidden'); return { slug: await channelOf(srv), go: () => h.http('PATCH', `/api/chat/servers/${srv.slug}`, { token: owner.token, body: { visibility: 'private' } }) }; }],
        ['POST /s/:slug/settings', async () => { const srv = await server('Form Server Hidden'); return { slug: await channelOf(srv), go: () => form(`/s/${srv.slug}/settings`, { visibility: 'private' }) }; }],
    ];
    const flush = sv().flushOwnershipOutbox;
    let draining = 0;   // passes to Media not yet settled
    sv().flushOwnershipOutbox = (opts) => { const p = flush(opts); draining++; p.finally(() => { draining--; }); return p; };
    try {
        for (const [caller, make] of cases) {
            const { slug, go } = await make();
            const ownerWs = await h.ws({ token: owner.token }); ownerWs.sendJson({ type: 'join_room', room: slug });
            await ownerWs.next((m) => m.type === 'room_joined');
            const guestWs = await h.ws({ token: guest.token }); guestWs.sendJson({ type: 'join_room', room: slug });
            await guestWs.next((m) => m.type === 'room_joined');
            holdAll = true;
            const changed = go();
            await guestWs.next((m) => m.type === 'room_left');
            assert.ok(draining > 0, `${caller}: the guest is out before Media answered`);
            const r = await changed;
            assert.ok([200, 303].includes(r.status), `${caller}: ${r.status}`);
            assert.ok(draining > 0, `${caller}: the change answered without waiting for Media`);
            // A member's new line reaches the member and not the guest who was following the room.
            const words = `private after ${caller}`;
            ownerWs.sendJson({ type: 'room_message', message: words });
            await ownerWs.next((m) => m.type === 'room_message' && m.message.message === words);
            await guestWs._barrier();
            assert.ok(!guestWs.all.some((m) => m.type === 'room_message' && m.message && m.message.message === words), `${caller}: the guest never gets the private line`);
            holdAll = false;
            while (heldSends.length) heldSends.shift()();
            sv().resetOwnershipCache();
            assert.strictEqual(await flush(), true, `${caller}: the queued withdrawal still reaches Media`);
            assert.strictEqual(await outboxAll(), 0);
            ownerWs.close(); guestWs.close();
        }
    } finally { sv().flushOwnershipOutbox = flush; holdAll = false; while (heldSends.length) heldSends.shift()(); }
});

t.run(async () => { if (media) await new Promise((r) => media.close(r)); if (h && h.close) await h.close(); });
