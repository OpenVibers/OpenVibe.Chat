'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../server/db/database');
const { createChatArchive } = require('../server/archive/archive');
const { archivePageQuery } = require('../server/archive/page-query');
const { legacyPageQuery, seedArchive } = require('./helpers/archive-union');

let current, before;
test.before(async () => {
    await db.initDb();
    await seedArchive(db, 420, { legacy: true });
    current = createChatArchive(db);
    before = createChatArchive(db, { pageQuery: legacyPageQuery });
});
test.after(async () => { await db.close(); await globalThis.__ovChatTestDbClose?.(); });

test('only absolute timestamp keys are indexed, with exact legacy normalization and microsecond ties', async () => {
    const rows = await db.all(`SELECT ts, archive_sort_ts(ts) IS NOT NULL AS indexed,
        archive_sort_ts(ts) IS NOT DISTINCT FROM ov_ts(ts) AS agrees
        FROM (VALUES ('2026-12-26 00:05:00'), ('2026-12-26T00:05:00.000001Z'), ('2026-12-26T01:05:00+01:00'),
        ('2026-12-26T00:05:00.999999Z'), ('2026-12-26T00:05:00-08'), ('2026-12-26T00:05:00+1559'),
        ('2026/12/26 00:05:00'), ('2026-12-26'), ('now'), ('garbage'), (NULL)) AS v(ts)`);
    assert.ok(rows.slice(0, 6).every(r => r.indexed && r.agrees));
    assert.ok(rows.slice(6).every(r => !r.indexed));
    const tied = await current.messages({ after: '2026-12-26T00:05:00Z', before: '2026-12-26T00:05:00.000001Z', limit: 100 });
    assert.deepEqual(tied, await before.messages({ after: '2026-12-26T00:05:00Z', before: '2026-12-26T00:05:00.000001Z', limit: 100 }));
    assert.ok(new Set(tied.messages.map(m => m.source)).size > 1);
});

test('each partition applies the full guard and page bound before the merge', () => {
    const branches = [{ cols: "SELECT 'x' AS ref, ts, id AS numeric_id, 'chat' AS source", from: 'fixture', parts: ['visible = ?'], params: [1], tsExpr: 'ts', idExpr: 'id', srcLit: "'chat'" }];
    const built = archivePageQuery(branches, { after: null, before: null, cursor: null, dir: 'DESC', limit: 2 });
    assert.match(built.sql, /visible = \? AND archive_sort_ts\(ts\) IS NOT NULL ORDER BY archive_sort_ts\(ts\) DESC, id DESC LIMIT \?/);
    assert.match(built.sql, /visible = \? AND archive_sort_ts\(ts\) IS NULL ORDER BY ov_ts\(ts\) DESC, id DESC LIMIT \?/);
    assert.deepEqual(built.params, [1, 3, 1, 3, 3]);
});

test('deterministic random listing/search filters and cursors match the unbounded reference', async () => {
    let state = 1160;
    const random = n => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return (state >>> 8) % n; };
    const choose = xs => xs[random(xs.length)];
    const range = [undefined, '2026-12-26', '2026-12-26T00:05:00Z', '2026-12-26T00:20:00Z', '2026-12-26T00:59:00Z'];
    for (let i = 0; i < 260; i++) {
        const scope = choose([undefined, 'global', 'channel', 'room', 'relay']);
        const opts = { scope, order: choose(['asc', 'desc']), limit: choose([1, 2, 3, 7, 25, 50]),
            person: choose([undefined, undefined, 'fixture1', 'fixture3', 'fixture-relay-1']), after: choose(range), before: choose(range) };
        if (scope === 'channel') opts.channel = `fixture${1 + random(5)}`; // each channel has two streams
        if (scope === 'room' && random(2)) opts.roomId = 10001 + random(5);
        if (scope === 'relay' && random(2)) opts.platform = choose(['kick', 'youtube']);
        if (scope === 'relay' && opts.platform && random(2)) opts.relayChannel = `fixture-channel-${random(5)}`;
        const q = choose([null, null, 'alpha', 'red violet', 'beta']);
        const read = (a, o) => q ? a.search({ ...o, q }) : a.messages(o);
        const got = await read(current, opts), want = await read(before, opts);
        assert.deepEqual(got, want, `case ${i}: ${JSON.stringify(opts)} q=${q}`);
        if (want.nextCursor && i % 3 === 0) assert.deepEqual(await read(current, { ...opts, cursor: want.nextCursor }), await read(before, { ...opts, cursor: want.nextCursor }), `cursor case ${i}`);
    }
});
