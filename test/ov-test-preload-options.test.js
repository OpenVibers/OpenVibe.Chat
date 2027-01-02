'use strict';
// The test runner options can be read by a harness without starting the whole suite.
// Its child processes must receive the same lazy PGlite preload as npm test.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const runner = require('openvibe-shared/test-runner');
const source = fs.readFileSync(path.join(__dirname, 'run.js'), 'utf8');
function load(asMain) {
    const module = { exports: {} };
    const calls = [];
    const req = name => name === 'openvibe-shared/test-runner' ? { main: opts => calls.push(opts) } : require(name);
    req.main = asMain ? module : {};
    vm.runInNewContext(source.replace(/^#![^\n]*\n/, ''), { require: req, module, __dirname }, { filename: 'test/run.js' });
    return { options: module.exports.options, calls };
}
(async () => {
    const imported = load(false);
    assert.equal(imported.calls.length, 0, 'reading options never starts a suite');
    assert.ok(imported.options, 'the external test harness can read the runner options');
    const expected = ['--import', pathToFileURL(path.join(__dirname, 'helpers', 'pg-preload.mjs')).href];
    assert.deepEqual(Array.from(imported.options.nodeArgs), expected, 'every child receives the Chat preload');
    const direct = load(true);
    assert.equal(direct.calls.length, 1, 'npm test starts a suite once');
    assert.deepEqual(Array.from(direct.calls[0].nodeArgs), expected, 'both entry points use the same preload');

    // Real Shared test-runner subprocesses, no Chat server or database opened.
    // The import must install the lazy in-memory test database factory ahead of each file.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-preload-options-'));
    try {
        const check = `const assert = require('node:assert/strict');
assert.equal(typeof globalThis.__ovChatTestDbReady, 'function');
assert.equal(globalThis.__ovChatTestDb, undefined);
console.log('preload present, database unopened');`;
        fs.writeFileSync(path.join(dir, 'one.test.js'), check);
        fs.writeFileSync(path.join(dir, 'two.test.js'), check);
        const result = await runner.run({ ...imported.options, dir, cwd: path.join(__dirname, '..'),
            argv: ['--strict'], env: { OV_TEST_STORE: 'pglite', OV_TEST_CACHE_DIR: '' } });
        assert.equal(result.passed, 2, 'both isolated child files see the lazy preload');
        assert.equal(result.failed, 0);
        assert.equal(result.skipped, 0);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    console.log('ov-test-preload-options: exported options and both child imports match npm test');
})().catch(e => { console.error(e); process.exitCode = 1; });
