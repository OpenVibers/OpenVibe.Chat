'use strict';
const assert = require('node:assert/strict');
const db = require('../server/db/database');
const { legacyQuery, WINDOW, STALE, RECENT, OLD, shape, seedStates } = require('./helpers/channel-summary-scan');
(async () => {
    if (!globalThis.__ovChatTestDbReady && !globalThis.__ovChatTestDb) throw new Error('Use Chat test preload (isolated test database)');
    await db.initDb();
    const raw = db.getDb();
    const idx = await db.get("SELECT indexdef FROM pg_indexes WHERE tablename='chat_messages' AND indexname='idx_chat_channel_insight_new'");
    assert.match(idx?.indexdef || '', /\(channel_user_id, id\)/, 'cursor discovery has its covering channel/id index');
    await seedStates(raw);
    let comparisons = 0;
    async function compare(options) {
        const q = legacyQuery(options);
        const prior = shape(await db.all(q.sql, q.params));
        const current = shape(await db.getChannelsNeedingInsight(options));
        assert.deepEqual(current, prior, JSON.stringify(options)); comparisons++;
        return current;
    }
    const base = { threshold: 30, staleCutoffIso: STALE, sinceTs: WINDOW, limit: 500 };
    const rows = await compare(base), map = new Map(rows.map(r => [r[0], r]));
    for (const [ch, expected] of [[9001,1],[9002,30],[9004,1],[9006,320],[9007,30],[9008,30]]) assert.equal(map.get(ch)?.[2], expected, `boundary ${ch}`);
    for (const ch of [9003,9005,9009,9010]) assert.ok(!map.has(ch), `excluded ${ch}`);
    const small = new Map((await compare({ ...base, threshold: 1 })).map(r => [r[0],r]));
    assert.deepEqual(small.get(9009), [9009,9009002,2], 'latest valid id, not older/deleted high id');
    assert.ok(rows.findIndex(r=>r[0]===9007) < rows.findIndex(r=>r[0]===9008), 'tie remains channel-id ascending');
    // Vary parameters against the same hundreds of independent channel states, keeping every exact
    // new-message count, watermark and ordering. Tiny limits make changed ordering observable.
    // A full result checks every generated channel; smaller limits additionally catch a changed
    // priority ordering. Keep this test comfortably inside the suite's 60-second limit.
    const examples = [
        [0, OLD, WINDOW, 500], [1, STALE, WINDOW, 1], [5, STALE, OLD, 3],
        [15, RECENT, RECENT, 20], [30, OLD, WINDOW, 500], [30, STALE, WINDOW, 1],
        [30, STALE, OLD, 20], [30, RECENT, RECENT, 3], [50, STALE, WINDOW, 500],
        [100, OLD, OLD, 1], [100, RECENT, WINDOW, 500], [1, OLD, RECENT, 500],
        [30, null, WINDOW, 500], [30, STALE, '2099-01-01 00:00:00', 500],
    ];
    for (const [threshold, staleCutoffIso, sinceTs, limit] of examples) await compare({threshold, staleCutoffIso, sinceTs, limit});
    console.log(`channel insight: ${comparisons} old/new comparisons over 330+ generated states, exact ordered counts and watermark`);
})().catch(err => { console.error(err); process.exitCode = 1; }).finally(async () => { await db.close(); await globalThis.__ovChatTestDbClose?.(); });
