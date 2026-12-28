'use strict';

const assert = require('node:assert/strict');
const { mock } = require('node:test');
const { boot, sqliteNow, suite } = require('./helpers');

const t = suite('global-timeline-pagination');
const TOTAL = 5017;
const STEM = 'A pottery workshop moment ';
let h, db;

t('boot and seed more than 5,010 ordinary source-backed moments', async () => {
    h = await boot();
    db = require('../server/db/database');
    await db.run(`WITH saved AS (
        INSERT INTO chat_messages (username, message, is_global, message_type, timestamp)
        SELECT CASE WHEN i > 5010 THEN 'Archivist' ELSE 'Guestmaker' END,
               ? || i::text || CASE WHEN i <= 3 THEN ' indigo' ELSE '' END,
               1, 'chat', to_char('2026-12-01 09:00:00'::timestamp + (i / 3) * interval '1 second', 'YYYY-MM-DD HH24:MI:SS')
        FROM generate_series(1, ?) i ORDER BY i
        RETURNING id, message, timestamp
    ) INSERT INTO chat_timeline_events (scope, subject_id, ts, label, detail, kind, message_id)
      SELECT 'global', 0, timestamp, message, '', 'ai', id FROM saved ORDER BY id`, [STEM, TOTAL]);
    const n = await db.get("SELECT count(*) AS count FROM chat_timeline_events WHERE scope = 'global'");
    if (process.env.OV_TEST_STORE === 'pg') {
        const tcp = await db.get('SELECT inet_server_addr()::text AS addr');
        assert.match(tcp.addr, /^127\.0\.0\.1(?:\/32)?$/, 'the PostgreSQL case really uses native loopback TCP');
    }
    assert.equal(Number(n.count), TOTAL);
});

async function get(params, { browser = true, cursor, ...rest } = {}) {
    const query = new URLSearchParams({ ...(browser ? { view: 'browser' } : { paging: 'cursor' }), ...params });
    if (cursor) query.set('cursor', cursor);
    const r = await h.http('GET', '/api/chat/ai/timeline?' + query, rest);
    assert.equal(r.status, 200, r.text);
    return r;
}

async function gather(params, { browser = true, initial = '', max = 24 } = {}) {
    const events = [];
    let cursor = initial, scans = 0;
    const seenCursors = new Set();
    for (let i = 0; i < max; i++) {
        const { body } = await get(params, { browser, cursor });
        assert.ok(body.events.length <= Number(params.limit));
        if (browser && body.scanning) scans++;
        events.push(...body.events);
        if (!body.hasMore) {
            assert.equal(body.nextCursor, null);
            assert.equal(new Set(events.map(e => e.id)).size, events.length);
            return { events, scans };
        }
        assert.ok(body.nextCursor && !seenCursors.has(body.nextCursor), 'continuation advances even across empty scan pages');
        seenCursors.add(body.nextCursor);
        cursor = body.nextCursor;
    }
    assert.fail('timeline failed to make bounded progress');
}

const indices = (items) => items.map((e) => Number(e.label.slice(STEM.length).match(/^\d+/)?.[0]));
const seq = (start, end, step = 1) => Array.from({ length: Math.abs(end - start) + 1 }, (_, i) => start + i * step);

t('cold chronological page is bounded, and newest/oldest both continue beyond rank 5001', async () => {
    const cold = await get({ limit: '3', sort: 'newest' });
    assert.deepEqual(indices(cold.body.events), [TOTAL, TOTAL - 1, TOTAL - 2]);
    assert.ok(!cold.body.scanning);
    for (const sort of ['newest', 'oldest']) {
        const { events, scans } = await gather({ limit: '7', offset: '4999', sort });
        const ordered = sort === 'newest' ? seq(TOTAL, 1, -1) : seq(1, TOTAL);
        assert.deepEqual(indices(events), ordered.slice(4999));
        assert.ok(scans > 0, 'large offsets cannot do all their projection work in one request');
    }
});

t('sparse searches can continue past empty batches in browser and legacy contracts', async () => {
    for (const [sort, params, expected] of [
        ['newest', { q: 'INDIGO', topic: 'workshop', person: 'guestmaker', kind: 'ai' }, [3, 2, 1]],
        ['oldest', { q: 'pottery', person: 'archivist', kind: 'ai' }, seq(5011, TOTAL)],
    ]) {
        const all = await gather({ ...params, limit: '8', sort });
        assert.ok(all.scans > 0);
        assert.deepEqual(indices(all.events), expected);
    }
    const legacy = await gather({ q: 'indigo', limit: '4', sort: 'newest' }, { browser: false });
    assert.deepEqual(indices(legacy.events), [3, 2, 1]);
    assert.ok(legacy.events.every(event => 'message_id' in event && !('person' in event)));
    const empty = await gather({ q: 'a color not in this workshop', limit: '4' });
    assert.ok(empty.scans > 0);
    assert.equal(empty.events.length, 0);
});

async function replies(i, count) {
    const source = await db.get('SELECT id FROM chat_messages WHERE message = ?', [STEM + i]);
    assert.ok(source);
    await db.run(`INSERT INTO chat_messages (username, message, message_type, is_global, reply_to_id)
        SELECT 'Reply maker', 'A public workshop reply ' || n, 'chat', 1, ? FROM generate_series(1, ?) n`, [source.id, count]);
}

t('popular ranking crosses 5001 and revalidates replies and removed sources without reshuffling', async () => {
    await replies(2002, 2);
    await replies(4004, 1);
    await replies(10, 3);
    const tail = await gather({ sort: 'popular', limit: '5', offset: '4999' });
    assert.ok(tail.scans > 0);
    const all = [10, 2002, 4004, ...seq(TOTAL, 1, -1).filter(i => ![10, 2002, 4004].includes(i))];
    assert.deepEqual(indices(tail.events), all.slice(4999));

    const params = { sort: 'popular', limit: '2' };
    let next;
    let first;
    for (let i = 0; i < 24; i++) {
        const { body } = await get(params, { cursor: next });
        next = body.nextCursor;
        if (body.events.length) { first = body.events; break; }
        assert.ok(body.scanning && next);
    }
    assert.deepEqual(indices(first), [10, 2002]);
    assert.ok(next);
    await db.run('UPDATE chat_messages SET archive_removed_at = ov_now() WHERE message = ?', [STEM + '4004']);
    await replies(TOTAL - 1, 8);
    const page = await get(params, { cursor: next });
    assert.deepEqual(indices(page.body.events), [TOTAL, TOTAL - 1]);
    assert.equal(page.body.events[1].messages, 9, 'render the latest eligible reply count without changing frozen order');
    assert.equal((await h.http('GET', '/api/chat/ai/timeline?view=browser&sort=oldest&limit=2&cursor=' + next)).status, 409);
});

t('unproven summaries are quiet on anonymous first-page reads and omitted from ordinary continuation', async () => {
    await db.upsertChatAiSummary({
        scope: 'global', subject_id: 0, window: 'global', overview: 'Kiln overview',
        window_message_count: 1, people: 1, topics_json: '[{"label":"kiln","count":1}]',
        window_start: sqliteNow(-60000), window_end: sqliteNow(),
    });
    // These old unproven summaries cannot back the overlay.
    const stale = await get({ limit: '2' });
    assert.equal(stale.headers.get('cache-control'), 'no-store');
    assert.equal(stale.body.overview.text, '');
    assert.deepEqual(stale.body.overview.topics, []);
    assert.equal(stale.body.events.length, 2);
    assert.equal((await get({ limit: '2' }, { cursor: stale.body.nextCursor })).body.overview, undefined);
    assert.deepEqual((await get({ limit: '2', overview: '1' }, { cursor: stale.body.nextCursor })).body.overview.topics, []);
});

t('the before-only Live client finds sparse, older and long searches without an opaque cursor', async () => {
    // Live classic and its iframe fallback use q/before/limit, not the browser's cursor.
    const long = 'Planning our Saturday pottery workshop with a complete guide to mixing safe blue glazes';
    await db.run(`WITH saved AS (
        INSERT INTO chat_messages (username, message, is_global, message_type, timestamp)
        VALUES ('Potter', ?, 1, 'chat', '2026-12-01 12:00:00'),
               ('Potter', 'Cobalt picnic latest', 1, 'chat', '2026-12-01 12:01:00'),
               ('Potter', 'Cobalt picnic first', 1, 'chat', '2026-12-01 08:00:00'),
               ('Potter', 'Glaze question', 1, 'chat', '2026-12-01 12:02:00')
        RETURNING id, message, timestamp
    ) INSERT INTO chat_timeline_events (scope, subject_id, ts, label, detail, kind, message_id)
      SELECT 'global', 0, timestamp, message, '', 'ai', id FROM saved`, [long]);
    const open = async (q, more = {}) => {
        const r = await h.http('GET', '/api/chat/ai/timeline?' + new URLSearchParams({ q, limit: '1', ...more }));
        assert.equal(r.status, 200, r.text);
        assert.ok(r.body.events.every(event => 'message_id' in event && !('person' in event)));
        return r.body;
    };
    const before = event => Date.parse(event.ts.replace(' ', 'T') + 'Z');
    const latest = await open('Cobalt picnic');
    assert.deepEqual(latest.events.map(e => e.label), ['Cobalt picnic latest']);
    assert.equal(latest.hasMore, true);
    const older = await open('Cobalt picnic', { before: before(latest.events[0]) });
    assert.deepEqual(older.events.map(e => e.label), ['Cobalt picnic first']);
    assert.equal(older.hasMore, false);
    assert.equal(older.nextCursor, undefined, 'the before-only response never requires a cursor');
    assert.deepEqual(await open('Cobalt picnic', { before: before(older.events[0]) }), { events: [], hasMore: false });

    const cold = await open('INDIGO', { limit: '3', before: Date.parse('2026-12-01T11:00:00Z') });
    assert.deepEqual(indices(cold.events), [3, 2, 1]);
    assert.equal(cold.hasMore, false);
    assert.deepEqual(await open('indigo', { since: Date.parse('2026-12-01T10:00:00Z') }), { events: [], hasMore: false });
    assert.deepEqual((await open(long)).events.map(e => e.label), [long], 'an ordinary pasted phrase keeps the old 60-character search prefix');

    // A retained timeline event may have a stale label. Search/display the same current public source.
    await db.run("UPDATE chat_messages SET message = 'Émail glaze update' WHERE message = 'Glaze question'");
    assert.deepEqual(await open('Glaze question'), { events: [], hasMore: false });
    assert.deepEqual((await open('éMAIL GLAZE')).events.map(e => e.label), ['Émail glaze update']);
});

t('installed Live can page through a search when the opt-in deadline would cancel it', async () => {
    let elapsed = 0;
    const clock = mock.method(performance, 'now', () => elapsed);
    const all = db.all;
    const scan = mock.method(db, 'all', (sql, ...args) => {
        if (sql.startsWith('SELECT e.id, e.ts FROM chat_timeline_events')) elapsed += 5000;
        return all(sql, ...args);
    });
    try {
        // Classic and iframe fallback both send these parameters and use the last ts for More.
        const url = '/api/chat/ai/timeline?q=indigo&limit=1';
        const first = await h.http('GET', url);
        assert.equal(first.status, 200, first.text);
        assert.deepEqual(indices(first.body.events), [3]);
        assert.equal(first.body.hasMore, true);
        const before = Date.parse(first.body.events[0].ts.replace(' ', 'T') + 'Z');
        const more = await h.http('GET', url + '&before=' + before);
        assert.equal(more.status, 200, more.text);
        assert.deepEqual(indices(more.body.events), [2]);
        assert.equal(more.body.hasMore, false);

        const unavailable = await h.http('GET', url + '&timeout=retry');
        assert.equal(unavailable.status, 503, unavailable.text);
        assert.equal(unavailable.headers.get('cache-control'), 'no-store');
        assert.equal(unavailable.body.events, undefined);
    } finally {
        scan.mock.restore();
        clock.mock.restore();
    }
});

t('only a retry-capable client installs the SQL deadline', async () => {
    const get = db.get;
    db.get = async (sql, ...args) => {
        if (sql.startsWith("SELECT set_config('statement_timeout'")) {
            throw Object.assign(new Error('fixture cancelled statement'), { code: '57014' });
        }
        return get(sql, ...args);
    };
    try {
        const url = '/api/chat/ai/timeline?q=indigo';
        const installed = await h.http('GET', url);
        assert.equal(installed.status, 200, installed.text);
        assert.deepEqual(indices(installed.body.events), [3, 2, 1]);
        const unavailable = await h.http('GET', url + '&timeout=retry');
        assert.equal(unavailable.status, 503, unavailable.text);
        assert.equal(unavailable.body.events, undefined);
    } finally { db.get = get; }
});

t.run(async () => { if (h) await h.close(); });
