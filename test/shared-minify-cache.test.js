'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const cacheHome = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-minify-cache-'));
const previousHome = process.env.XDG_CACHE_HOME;
process.env.XDG_CACHE_HOME = cacheHome;
const minify = require('openvibe-shared/minify');
const realMinifyFile = minify.minifyFile;
require('../server/web/shared-minify-cache');

(async () => {
    try {
        const source = Buffer.from('function add(first, second) { return first + second; }\nmodule.exports = add(1, 2);\n');
        const name = 'cache-probe.js';
        const [output, expected] = await Promise.all([minify.minifyFile(name, source), realMinifyFile(name, source)]);
        assert.deepStrictEqual(output, expected, 'the cached path keeps the real minifier output');
        assert.ok(output.length < source.length, 'the cached path serves minified bytes');
        const versions = fs.readdirSync(path.join(cacheHome, 'openvibe-shared-minify'));
        assert.strictEqual(versions.length, 1, 'the cache is versioned');
        const entries = fs.readdirSync(path.join(cacheHome, 'openvibe-shared-minify', versions[0]));
        assert.strictEqual(entries.length, 1, 'the minified body is written to the cache');
    } finally {
        fs.rmSync(cacheHome, { recursive: true, force: true });
        if (previousHome === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = previousHome;
    }
    console.log('shared-minify-cache: real minified bytes are cached by content hash');
})().catch((err) => { console.error(err); process.exit(1); });
