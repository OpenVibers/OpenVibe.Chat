'use strict';
// Synthetic PGlite only. Use Chat's test preload; never a service database:
// OV_TEST_STORE=pglite node --import ./test/helpers/pg-preload.mjs scripts/channel-insight-benchmark.js
const assert = require('node:assert/strict');
const db = require('../server/db/database');
const { legacyQuery, WINDOW, STALE, shape, seedBenchmark } = require('../test/helpers/channel-summary-scan');
(async () => {
    if (!globalThis.__ovChatTestDbReady || (process.env.OV_TEST_STORE || 'pglite') !== 'pglite') throw new Error('Use the isolated PGlite test preload');
    await db.initDb();
    const raw = db.getDb();
    const n = 300000;
    await seedBenchmark(raw, n);
    const actual = await db.get('SELECT COUNT(*) AS n FROM chat_messages');
    assert.equal(Number(actual.n), n);
    const options = { sinceTs: WINDOW, staleCutoffIso: STALE, threshold: 30, limit: 10 };
    // Same filled fixture; the before pass has the old schema, then the precise new expand index.
    // This scratch database belongs only to this test process.
    await raw.query('DROP INDEX idx_chat_channel_insight_new');
    await raw.query('ANALYZE chat_messages'); await raw.query('ANALYZE chat_ai_summaries');
    const before = legacyQuery(options);
    const old = await db.all(before.sql, before.params);
    const oldPlan = (await db.all('EXPLAIN (ANALYZE, BUFFERS) ' + before.sql, before.params)).map(r => r['QUERY PLAN']).join('\n');
    await raw.query(`CREATE INDEX idx_chat_channel_insight_new ON chat_messages (channel_user_id, id)
        WHERE channel_user_id IS NOT NULL AND is_global = 0 AND is_deleted = 0`);
    await raw.query('ANALYZE chat_messages'); await raw.query('ANALYZE chat_ai_summaries');
    const after = db.channelInsightQuery(options);
    const current = await db.getChannelsNeedingInsight(options);
    const newPlan = (await db.all('EXPLAIN (ANALYZE, BUFFERS) ' + after.sql, after.params)).map(r => r['QUERY PLAN']).join('\n');
    assert.deepEqual(shape(current), shape(old));
    assert.match(newPlan, /Index Scan using idx_chat_channel_insight_new/, 'the bounded cursor probe walks the new index in id order');
    assert.doesNotMatch(newPlan, /Seq Scan on chat_messages|Bitmap Index Scan on idx_chat_timestamp/, 'no full message/window scan in this fixture');
    console.log(`Synthetic ${n} chat messages across 100 channels (97 cursor rows); exact ${current.length} candidates in the same order.`);
    console.log('\n=== Before: old aggregate, original indexes ===\n' + oldPlan);
    console.log('\n=== After: bounded cursor discovery, expand index ===\n' + newPlan);
    console.log('\nExact old/new max_id and new_msgs equality.');
})().catch(err => { console.error(err); process.exitCode = 1; }).finally(async () => { await db.close(); await globalThis.__ovChatTestDbClose?.(); });
