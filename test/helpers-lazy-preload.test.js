const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
'use strict';
const assert = require('assert');
const isPg = process.env.OV_TEST_STORE === 'pg';
if (!isPg) assert.strictEqual(typeof globalThis.__ovChatTestDbReady, 'function', 'the PGlite preload defers migration to database initDb()');
const chatDb = require('../server/db/database');
assert.throws(() => chatDb.getDb(), /not open/, 'getDb before initDb must not bypass readiness');
(async () => {
    if (isPg) {
        const [a, b] = await Promise.all([chatDb.initDb(), chatDb.initDb()]);
        assert.strictEqual(a, b, 'concurrent callers share one initialization barrier');
        assert.strictEqual(chatDb.getDb(), a);
        await a.query('SELECT 1 AS ok');
        console.log('helpers-lazy-preload: OK (pg)');
        return;
    }
    let readyCalls = 0;
    const original = globalThis.__ovChatTestDbReady;
    globalThis.__ovChatTestDbReady = async () => { readyCalls += 1; if (readyCalls === 1) throw new Error('transient migration failure'); return original(); };
    await assert.rejects(() => chatDb.initDb(), /transient migration failure/);
    assert.strictEqual(readyCalls, 1);
    assert.throws(() => chatDb.getDb(), /not open/, 'failed migration does not publish a handle');
    const [first, second] = await Promise.all([chatDb.initDb(), chatDb.initDb()]);
    assert.strictEqual(first, second, 'concurrent callers wait for the same initDb barrier');
    assert.strictEqual(readyCalls, 2, 'migration runs once across concurrent callers and retries after failure');
    assert.strictEqual(chatDb.getDb(), first);
    await first.query('SELECT 1 AS ok');
    const cacheRoot = process.env.OV_CHAT_PGLITE_CACHE || path.join(os.tmpdir(), 'openvibe-chat-pglite-template');
    assert.ok(fs.readdirSync(cacheRoot).some((entry) => fs.existsSync(path.join(cacheRoot, entry, 'PG_VERSION'))), 'migrated PGlite template directory is cached for reuse');
    console.log('helpers-lazy-preload: OK');
})().catch((err) => { console.error(err); process.exitCode = 1; });
