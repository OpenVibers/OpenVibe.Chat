'use strict';
// Synthetic PGlite only; run with the Chat test preload, never against a service database:
// OV_TEST_STORE=pglite node --import ./test/helpers/pg-preload.mjs scripts/archive-union-benchmark.js
const assert = require('node:assert/strict');
const db = require('../server/db/database');
const { createChatArchive } = require('../server/archive/archive');
const { archivePageQuery } = require('../server/archive/page-query');
const { legacyPageQuery, seedArchive } = require('../test/helpers/archive-union');

async function main() {
    if (!globalThis.__ovChatTestDbReady || (process.env.OV_TEST_STORE || 'pglite') !== 'pglite') throw new Error('Use the isolated PGlite test preload');
    await db.initDb();
    const rows = 300000;
    await seedArchive(db, rows);
    console.log(`Synthetic rows: chat=${rows}, room=${Math.max(90, rows / 100)}, relay=${Math.max(90, rows / 100)}`);
    async function measure(label, builder, opts) {
        let query;
        const archive = createChatArchive(db, { pageQuery: (...args) => (query = builder(...args)) });
        const page = await archive.messages(opts);
        const plan = await db.all(`EXPLAIN (ANALYZE, BUFFERS) ${query.sql}`, query.params);
        console.log(`\n=== ${label} ===\n${plan.map(r => r['QUERY PLAN']).join('\n')}`);
        return page;
    }
    const opts = { order: 'desc', limit: 50 };
    assert.deepEqual(await measure('combined, original', legacyPageQuery, opts), await measure('combined, indexed bounded merge', archivePageQuery, opts));
    const day = { ...opts, scope: 'channel', channel: 'fixture1', after: '2027-01-08', before: '2027-01-08' };
    assert.deepEqual(await measure('channel day, original', legacyPageQuery, day), await measure('channel day, indexed bounded merge', archivePageQuery, day));
    console.log('\nExact page and cursor equality for both benchmark queries.');
}
main().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => { await db.close(); await globalThis.__ovChatTestDbClose?.(); });
