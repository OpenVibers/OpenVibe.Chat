'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../server/db/database');
const { createBroadcastCardProjection } = require('../server/chat/broadcast-card-projection');

const id = (prefix, seq) => prefix + '_' + String(seq).padStart(26, '0');
const head = (obj, phase = 'live', destination = { kind: 'global' }) => ({ objectId: id('med', obj), phase, destination });
const event = (key, n, revision, state = 'live', display = { title: 'A broadcast', displayName: 'Fixture' }) => ({
    ...key, eventId: id('evt', n), revision, privacyRevision: 1, state,
    lifecycle: state === 'ready' || state === 'ended' ? 'ended' : state === 'hidden' ? 'live' : state,
    display: state === 'hidden' ? null : display,
});
let a, b;
test.before(async () => {
    await db.initDb();
    a = createBroadcastCardProjection(db);
    b = createBroadcastCardProjection(db);
});
test.after(async () => { await db.close(); await globalThis.__ovChatTestDbClose?.(); });
const count = async (obj) => Number((await db.get('SELECT COUNT(*) AS n FROM broadcast_card_projections WHERE object_id = ?', [id('med', obj)])).n);

test('stable row per object, phase and immutable destination; newer facts update in place', async () => {
    const global = head(1);
    const channelA = head(1, 'live', { kind: 'channel', subject: id('usr', 11) });
    const channelB = head(1, 'live', { kind: 'channel', subject: id('usr', 12) });
    const saved = head(1, 'saved');
    const sameEnvelope = 10;  // one authoritative invalidation may apply independently per destination
    const rows = await Promise.all([a.apply(event(global, sameEnvelope, 1)), b.apply(event(channelA, sameEnvelope, 1)),
        a.apply(event(channelB, sameEnvelope, 1)), b.apply(event(saved, sameEnvelope, 3, 'ready'))]);
    assert(rows.every((r) => r.kind === 'created' && r.changed));
    assert.equal(new Set(rows.map((r) => r.id)).size, 4);
    const revised = await b.apply(event(channelA, 11, 2, 'interrupted', { title: 'Reconnecting', displayName: 'FiXtUrE' }));
    assert.deepEqual(revised, { kind: 'advanced', id: rows[1].id, revision: 2, privacyRevision: 1, state: 'interrupted', changed: true, terminalLearned: false });
    assert.deepEqual(await a.get(channelA), {
        id: rows[1].id, revision: 2, privacyRevision: 1, state: 'interrupted', display: { title: 'Reconnecting', displayName: 'FiXtUrE' },
    });
    assert.equal((await a.get(global)).state, 'live');
    assert.equal((await a.get(channelB)).revision, 1);
    assert.equal((await a.get(saved)).state, 'ready');
    assert.equal(await count(1), 4);
});

test('old exact replay, stale new event, same revision and divergent facts/receipt are all distinct', async () => {
    const key = head(2), opened = event(key, 21, 1);
    const one = await a.apply(opened);
    const newer = event(key, 22, 5, 'interrupted');
    assert.equal((await b.apply(newer)).kind, 'advanced');
    assert.deepEqual(await a.apply(opened), { kind: 'replayed', id: one.id, revision: 5, privacyRevision: 1, state: 'interrupted' });
    assert.equal((await a.apply(event(key, 23, 2))).kind, 'stale');
    assert.equal((await b.apply(event(key, 23, 2))).kind, 'replayed');
    assert.equal((await a.apply(event(key, 24, 5, 'interrupted'))).kind, 'unchanged');
    assert.deepEqual(await b.apply(event(key, 25, 5)), {
        kind: 'conflict', reason: 'revision', id: one.id, revision: 5, privacyRevision: 1, state: 'interrupted', changed: false, terminalLearned: false,
    });
    assert.deepEqual(await b.apply(event(key, 22, 6, 'interrupted')), {
        kind: 'conflict', reason: 'event', id: one.id, revision: 5, privacyRevision: 1, state: 'interrupted',
    });
    const sameDisplay = await b.apply(event(key, 26, 6, 'interrupted'));
    assert.deepEqual(sameDisplay, { kind: 'advanced', id: one.id, revision: 6, privacyRevision: 1, state: 'interrupted', changed: false, terminalLearned: false });
    assert.equal(await count(2), 1);
});

test('a hide strips display data, stale replay cannot restore it, and ended stays terminal through hide', async () => {
    const key = head(3), opened = event(key, 31, 1), ended = event(key, 32, 4, 'ended');
    await a.apply(opened);
    await a.apply(ended);
    const hidden = await a.apply(event(key, 33, 5, 'hidden'));
    assert.equal(hidden.state, 'hidden');
    assert.deepEqual(await a.get(key), { id: hidden.id, revision: 5, privacyRevision: 1, state: 'hidden', display: null });
    assert.equal((await a.apply(opened)).state, 'hidden');
    assert.equal((await a.apply(event(key, 34, 3))).kind, 'stale');
    assert.equal((await b.apply(event(key, 35, 6))).reason, 'terminal');
    assert.equal((await b.apply({ ...event(key, 36, 6, 'ended'), privacyRevision: 2 })).state, 'ended');
    assert.equal((await a.get(key)).id, hidden.id);
    const receipts = await db.all('SELECT event_id, input_hash FROM broadcast_card_receipts WHERE projection_id = ?', [hidden.id]);
    assert(receipts.every((r) => /^[a-f0-9]{64}$/.test(r.input_hash)));
});

test('colliding independent retries yield one row and one receipt per event under reordered revisions', async () => {
    const key = head(4);
    const same = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).apply(event(key, 41, 1))));
    assert.equal(same.filter((x) => x.kind === 'created').length, 1);
    assert.equal(same.filter((x) => x.kind === 'replayed').length, 9);
    const next = await Promise.all([5, 2, 8, 6, 4, 7, 3].map((revision, i) =>
        (i % 2 ? a : b).apply(event(key, 41 + revision, revision))));
    assert.equal(new Set([...same, ...next].map((x) => x.id)).size, 1);
    assert.equal((await a.get(key)).revision, 8);
    assert.equal(await count(4), 1);
    assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM broadcast_card_receipts WHERE projection_id = ?', [same[0].id])).n), 8);
});

test('a failed receipt rolls back the attempted insert and an attempted update', async () => {
    const key = head(5);
    const failing = createBroadcastCardProjection({
        tx: db.tx, get: db.get,
        run: async () => { throw new Error('synthetic receipt failure'); },
    });
    await assert.rejects(failing.apply(event(key, 51, 1)), /synthetic receipt failure/);
    assert.equal(await a.get(key), null);
    const first = await a.apply(event(key, 51, 1));
    await assert.rejects(failing.apply(event(key, 52, 2, 'hidden')), /synthetic receipt failure/);
    assert.equal((await a.get(key)).revision, 1);
    assert.equal((await a.get(key)).state, 'live');
    const retry = await a.apply(event(key, 52, 2, 'hidden'));
    assert.equal(retry.id, first.id);
    assert.equal(retry.state, 'hidden');
});

test('bad identities, revisions, fields, unpinned URLs and hidden display do not create a row', async () => {
    const key = head(6), good = event(key, 61, 1);
    for (const bad of [
        { objectId: 'stream:42' }, { destination: { kind: 'channel', subject: '@sample' } },
        { destination: { kind: 'global', subject: id('usr', 11) } }, { revision: 0 }, { revision: Number.MAX_SAFE_INTEGER + 1 },
        { eventId: 'part:2' }, { phase: 'saved', state: 'interrupted' }, { state: 'hidden' },
        { privacyRevision: 0 }, { lifecycle: 'unknown' }, { lifecycle: 'ended', state: 'live' },
        { display: { ...good.display, thumbnailObjectId: 'https://invalid.example/frame' } },
        { display: { ...good.display, url: 'https://invalid.example/watch' } }, { destination: { kind: 'global', url: 'https://invalid.example' } },
    ]) await assert.rejects(a.apply({ ...good, ...bad }), TypeError);
    assert.equal(await count(6), 0);
});

test('concurrent ACL revocation can redact at the same Media revision and only a newer ACL can restore', async () => {
    const key = head(7), withAcl = (v, privacyRevision) => ({ ...v, privacyRevision });
    const publicHead = await a.apply(withAcl(event(key, 71, 7), 4));
    const hidden = await b.apply(withAcl(event(key, 72, 7, 'hidden'), 5));
    assert.deepEqual(hidden, { kind: 'advanced', id: publicHead.id, revision: 7, privacyRevision: 5,
        state: 'hidden', changed: true, terminalLearned: false });
    assert.equal((await a.apply(withAcl(event(key, 73, 8), 4))).kind, 'stale');
    const early = withAcl(event(key, 74, 8), 5);
    assert.equal((await b.apply(early)).reason, 'privacy');
    assert.deepEqual(await a.get(key), { id: publicHead.id, revision: 7, privacyRevision: 5, state: 'hidden', display: null });
    assert.equal((await b.apply(withAcl(event(key, 75, 7), 6))).kind, 'advanced');
    assert.equal((await a.apply(early)).reason, 'privacy', 'an early conflict remains immutable after reauthorization');
    assert.equal((await a.apply({ ...early, privacyRevision: 7 })).reason, 'event');
    const still = await b.get(key);
    assert.equal(still.id, publicHead.id); assert.equal(still.state, 'live'); assert.equal(still.privacyRevision, 6);
});

test('a hidden projection can learn old End without reopening, and an older ACL cannot re-hide a newer grant', async () => {
    const key = head(8);
    const hidden = await a.apply({ ...event(key, 81, 5, 'hidden'), privacyRevision: 2 });
    const delayed = await b.apply(event(key, 82, 3, 'ended'));
    assert.deepEqual(delayed, { kind: 'stale', id: hidden.id, revision: 5, privacyRevision: 2, state: 'hidden',
        changed: false, terminalLearned: true });
    assert.equal((await a.apply({ ...event(key, 83, 6), privacyRevision: 3 })).reason, 'terminal');
    assert.equal((await a.apply({ ...event(key, 84, 7, 'ended'), privacyRevision: 3 })).reason, 'privacy',
        'privacy generation observed during a rejected live cannot be reused to restore');
    assert.equal((await b.apply({ ...event(key, 85, 7, 'ended'), privacyRevision: 4 })).state, 'ended');
    assert.equal((await a.apply({ ...event(key, 86, 8, 'hidden'), privacyRevision: 2, lifecycle: 'ended' })).kind, 'stale');
    assert.equal((await b.get(key)).state, 'ended');
    assert.equal((await b.get(key)).id, hidden.id);
});

test('authoritative End can arrive under the latest live display and hides it until a verified fresh grant', async () => {
    const key = head(9);
    const active = await a.apply({ ...event(key, 91, 13), privacyRevision: 2 });
    const end = await b.apply(event(key, 92, 12, 'ended'));
    assert.deepEqual(end, { kind: 'stale', id: active.id, revision: 13, privacyRevision: 2, state: 'hidden',
        changed: true, terminalLearned: true });
    assert.equal((await a.get(key)).display, null);
    assert.equal((await a.apply({ ...event(key, 93, 14, 'ended'), privacyRevision: 2 })).reason, 'privacy');
    assert.equal((await a.apply({ ...event(key, 94, 14, 'ended'), privacyRevision: 3 })).state, 'ended');
    // The first available fact may be hidden, but its independent source lifecycle is already terminal.
    const other = head(10);
    await a.apply({ ...event(other, 101, 4, 'hidden'), lifecycle: 'ended' });
    assert.equal((await b.apply({ ...event(other, 102, 5), privacyRevision: 2 })).reason, 'terminal');
});

test('two ingest parts keep one LIVE projection and produce one SAVED only after canonical End', async () => {
    const live = head(901), saved = head(901, 'saved');
    const opening = event(live, 901, 1);
    const first = await a.apply(opening);
    const interrupted = event(live, 902, 2, 'interrupted');
    assert.equal((await b.apply(interrupted)).id, first.id);
    assert.equal(await a.get(saved), null);
    const resumed = event(live, 903, 3);
    await Promise.all([a.apply(resumed), b.apply(resumed), b.apply(opening)]);
    assert.equal((await a.get(live)).id, first.id);
    assert.equal((await a.get(live)).state, 'live');
    assert.equal(await a.get(saved), null);
    assert.equal(await count(901), 1);

    assert.equal((await b.apply(event(live, 904, 4, 'ended'))).id, first.id);
    const ready = event(saved, 905, 4, 'ready');
    const deliveries = await Promise.all([a.apply(ready), b.apply(ready)]);
    assert.deepEqual(deliveries.map((r) => r.kind).sort(), ['created', 'replayed']);
    assert.equal(deliveries[0].id, deliveries[1].id);
    assert.equal((await b.apply(resumed)).state, 'ended');
    assert.equal((await a.get(live)).id, first.id);
    assert.equal(await count(901), 2);
});
