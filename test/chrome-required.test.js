'use strict';
// A Chrome check without a Chrome skips (the runner lists it ○), OV_SKIP_BROWSER=1 skips on purpose, and with
// OV_REQUIRE_BROWSER=1 a missing Chrome is a failure, not a green line that checked nothing.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const helper = path.join(__dirname, 'helpers', 'chrome-input.js');
// In the child, no Chrome is installed anywhere browser-harness looks.
const noChrome = `const fs = require('fs'); const exists = fs.existsSync;
fs.existsSync = (p) => (/google-chrome|chromium|Google Chrome/.test(String(p)) ? false : exists(p));
require(${JSON.stringify(helper)}).needChrome('probe');
console.log('probe: ran');`;
const run = (env, source = noChrome) => {
    const r = spawnSync(process.execPath, ['-e', source], { encoding: 'utf8',
        env: { ...process.env, CHROME_BIN: '', OV_SKIP_BROWSER: '', OV_REQUIRE_BROWSER: '', OV_REQUIRE_CHROME: '', ...env } });
    return { code: r.status, out: (r.stdout + r.stderr).trim() };
};

assert.deepEqual(run({}), { code: 0, out: 'probe: skipped (no Chrome; set CHROME_BIN)' });
const required = run({ OV_REQUIRE_BROWSER: '1' });
assert.equal(required.code, 1, 'a required Chrome that is missing fails');
assert.match(required.out, /^probe: no Chrome, and OV_REQUIRE_BROWSER=1/);
assert.equal(run({ OV_REQUIRE_CHROME: '1' }).code, 1, 'the browser lane\'s switch counts too, whatever the file is called');
assert.deepEqual(run({ OV_SKIP_BROWSER: '1', OV_REQUIRE_BROWSER: '1' }), { code: 0, out: 'probe: skipped (OV_SKIP_BROWSER=1)' });
// With a Chrome, the check goes on (CHROME_BIN names one: here this Node, which exists).
assert.deepEqual(run({ CHROME_BIN: process.execPath, OV_REQUIRE_BROWSER: '1' },
    `require(${JSON.stringify(helper)}).needChrome('probe'); console.log('probe: ran');`), { code: 0, out: 'probe: ran' });
console.log('chrome-required: skips without Chrome, fails without it when required, runs with it');
