'use strict';
// Synthetic PGlite only; run with the Chat test preload, never against a service database:
// OV_TEST_STORE=pglite node --import ./test/helpers/pg-preload.mjs scripts/archive-context-benchmark.js
// A line's page (/logs/m/:ref, GET /api/archive/messages/:id): EXPLAIN (ANALYZE, BUFFERS) of every statement that reads
// the lines before and after it, as read before (one ov_ts sort) and as read now (readArchiveNeighbours), and the same
// answer from both. PLANS=1 prints the plans, not only their times.
const assert = require('node:assert/strict');
const db = require('../server/db/database');
const { createChatArchive } = require('../server/archive/archive');
const { readArchiveNeighbours } = require('../server/archive/page-query');
const { legacyReadNeighbours, seedArchive } = require('../test/helpers/archive-union');

async function main() {
    if (!globalThis.__ovChatTestDbReady || (process.env.OV_TEST_STORE || 'pglite') !== 'pglite') throw new Error('Use the isolated PGlite test preload');
    await db.initDb();
    const rows = Number(process.env.ROWS) || 300000;
    await seedArchive(db, rows);
    // A channel that streams rarely: 15 lines before everything else, 15 after (two streams a month apart).
    await db.run("INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (10006, 'fixture6', 'Fixture 6', ?)", ['usr_' + 'F'.repeat(26)]);
    await db.run('INSERT INTO ctx_streams (id, user_id, channel_id, archive_public) VALUES (10011, 10006, 10006, 1), (10012, 10006, 10006, 1)');
    await db.run(`INSERT INTO chat_messages (id, stream_id, channel_user_id, user_id, subject_id, username, message, message_type, is_global, is_deleted, is_filtered, timestamp)
        SELECT 3000000 + g, CASE WHEN g <= 15 THEN 10011 ELSE 10012 END, 10006, 10006, ?, 'fixture6', 'rare words', 'chat', 0, 0, 0,
            to_char(CASE WHEN g <= 15 THEN timestamp '2026-12-25 12:00:00' ELSE timestamp '2027-02-01 12:00:00' END + g * interval '1 minute', 'YYYY-MM-DD HH24:MI:SS')
        FROM generate_series(1, 30) g`, ['usr_' + 'F'.repeat(26)]);
    await db.run('ANALYZE chat_messages');
    // migrations/0158: dropped for WITHOUT_NEW_INDEXES=1, else built again here to time it.
    for (const [name, sql] of [['idx_chat_archive_global_order', 'ON chat_messages (archive_sort_ts(timestamp), id) WHERE is_global = 1']]) {
        await db.run(`DROP INDEX IF EXISTS ${name}`);
        if (process.env.WITHOUT_NEW_INDEXES) { console.log(`${name}: dropped`); continue; }
        const t0 = Date.now();
        await db.run(`CREATE INDEX CONCURRENTLY ${name} ${sql}`);
        console.log(`${name}: built CONCURRENTLY in ${Date.now() - t0} ms`);
    }
    console.log(`Synthetic rows: chat=${rows + 30} (Global 1 in 11; channel fixture1 most of the rest; fixture2-5 small; fixture6 30 lines a month apart)`);
    async function measure(label, read, ref) {
        const statements = [];
        const recorder = { all: (sql, params) => { statements.push({ sql, params }); return db.all(sql, params); } };
        const archive = createChatArchive(db, { contextMemoMs: 0, readNeighbours: (d, b, at) => read(recorder, b, at) });
        const found = await archive.message(ref, { context: 10 });
        let total = 0;
        for (const q of statements) {
            const plan = (await db.all(`EXPLAIN (ANALYZE, BUFFERS) ${q.sql}`, q.params)).map((r) => r['QUERY PLAN']);
            const ms = Number(/Execution Time: ([\d.]+)/.exec(plan.at(-1))[1]);
            total += ms;
            const top = plan.filter((l) => /^\s*(->\s+)?(Limit|Sort|Index Scan|Index Only Scan|Bitmap Index Scan|Bitmap Heap Scan|Seq Scan) /.test(l) && !/ on (archive|hidden|ctx_)/.test(l)).slice(0, 6);
            console.log(`  ${label}: ${ms.toFixed(3)} ms  ${q.sql.trim().slice(0, 60).replace(/\s+/g, ' ')}…`);
            if (process.env.PLANS) console.log(top.map((l) => `      ${l.trim().slice(0, 170)}`).join('\n'));
        }
        console.log(`  ${label}: ${statements.length} statements, ${total.toFixed(3)} ms in all`);
        return found;
    }
    // A Global line, a line of the busy channel (fixture1), and the first lines of a quiet channel (fixture4).
    const pick = async (where) => `c${(await db.get(`SELECT id FROM chat_messages WHERE ${where} ORDER BY id LIMIT 1 OFFSET 20`)).id}`;
    const targets = {
        global: await pick(`is_global = 1 AND id > ${1000000 + Math.floor(rows / 2)}`),
        'busy channel': await pick(`is_global = 0 AND channel_user_id = 10001 AND id > ${1000000 + Math.floor(rows / 2)}`),
        'quiet channel, near its start': await pick('is_global = 0 AND channel_user_id = 10004 AND is_deleted = 0'),
        'rare channel, first line of its second stream': 'c3000016',
    };
    for (const [name, ref] of Object.entries(targets)) {
        console.log(`\n=== ${name} ${ref}, context 10 ===`);
        const old = await measure('original', legacyReadNeighbours, ref);
        const now = await measure('indexed', readArchiveNeighbours, ref);
        assert.deepEqual(now, old);
        assert.ok(old.before.length + old.after.length > 0);
    }
    console.log('\nThe same lines in the same order for every target.');
}
main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(async () => { await db.close(); await globalThis.__ovChatTestDbClose?.(); });
