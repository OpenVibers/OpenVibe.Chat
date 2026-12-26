'use strict';
/**
 * The archive SSE tail's dedupe memory (server/archive/api.js, CHAT_STREAM_SEEN_MAX, 1000 in
 * this boot): past the cap nothing already delivered replays, and eviction goes by key order,
 * not by the order rows entered the set (a seed arrives newest-first), so a row archived late
 * behind the seed cursor after an eviction still reconciles.
 */
const assert = require('assert');
const { suite } = require('./helpers');
const { DAY, SA, bootArchiveApi, streamKit } = require('./archive-api-fixture');

const t = suite('archive-api-stream-seen');
let h;

t('boot', async () => {
    ({ h } = await bootArchiveApi());
});

t('messages/stream: past the seen cap nothing replays, and key-ordered eviction keeps a bounded late window', async () => {
    const { db2, bulk, connect, until, drain, refs, texts, inRange } = streamKit(h, 'streamseen');

    // Seen-cap bound: past the cap (1000 in this boot; 10000 in production) the dedupe memory
    // evicts, but the walk must never resurrect already-delivered rows (watermark holds the line).
    const ds = await connect('scope=global');
    assert.ok(await until(ds, (x) => x.frames.some((f) => f.event === 'messages' && f.data.messages.length)), 'deluge seed arrives');
    await bulk(21000, 1050, '2026-10-26T12:30:00.000Z', 'deluge');
    assert.ok(await until(ds, (x) => refs(x).filter((r) => inRange(r, 21000, 22050)).length === 1050, 180000), `the whole deluge arrives (saw ${refs(ds).filter((r) => inRange(r, 21000, 22050)).length}/1050)`);
    await drain(ds, 3500);
    const allRefs = refs(ds);
    assert.strictEqual(new Set(allRefs).size, allRefs.length, 'past the seen cap, nothing replays');
    ds.ac.abort();
    await ds.reader.cancel().catch(() => {});

    // Key-ordered eviction preserves a bounded late window: seed a room with 50 rows across
    // 12:00..12:49, then archive 1050 late rows at 12:05 (below the seed cursor, above the floor).
    // Eviction drops the lowest keys (not the newest-first seed insertion order), so a later
    // 12:30 row behind the seed cursor still reconciles.
    await db2.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id, channel_slug) VALUES (9206, 'evict-room', 'Evict Room', 'community', 'public', 9101, NULL, NULL)");
    const roomBulk = async (from, count, tsOf, prefix) => {
        for (let base = from; base < from + count; base += 500) {
            const n = Math.min(500, from + count - base);
            const rows = [], params = [];
            for (let i = 0; i < n; i++) {
                const id = base + i;
                rows.push('(?,?,?,?,?,?,?)');
                params.push(id, 9206, 9101, SA, `${prefix}${id}`, tsOf(id), 0);
            }
            await db2.run(`INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES ${rows.join(',')}`, params);
        }
    };
    const seedBase = Date.parse(`${DAY}T12:00:00.000Z`);
    await roomBulk(30000, 50, (id) => new Date(seedBase + (id - 30000) * 60000).toISOString(), 'evictseed');
    const es = await connect('scope=room&roomSlug=evict-room');
    assert.ok(await until(es, (x) => x.frames.some((f) => f.event === 'messages' && f.data.messages.length >= 50)), 'evict room seed arrives');
    const lateTs = `${DAY}T12:05:00.000Z`;
    await roomBulk(40000, 1050, () => lateTs, 'evictlate');
    assert.ok(await until(es, (x) => texts(x).filter((t) => t.startsWith('evictlate')).length === 1050, 120000), `the late rows drain past the cap (saw ${texts(es).filter((t) => t.startsWith('evictlate')).length}/1050)`);
    await drain(es, 2500);
    const evictAllRefs = refs(es);
    assert.strictEqual(new Set(evictAllRefs).size, evictAllRefs.length, 'evicted delivered rows never replay');
    await db2.run('INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (?, 9206, 9101, ?, ?, ?, 0)', [42000, SA, 'evict-window-late line', `${DAY}T12:30:00.000Z`]);
    assert.ok(await until(es, (x) => x.frames.some((f) => f.event === 'messages' && f.data.late === true && f.data.messages.some((m) => m.text === 'evict-window-late line')), 120000), 'a late row behind the seed cursor reconciles after cap eviction');
    es.ac.abort();
    await es.reader.cancel().catch(() => {});
});

t.run();
