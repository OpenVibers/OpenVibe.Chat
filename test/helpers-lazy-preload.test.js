'use strict';
const assert = require('assert');
assert.strictEqual(typeof globalThis.__ovChatTestDbReady, 'function', 'the preload defers migration to database initDb()');
console.log('helpers-lazy-preload: OK');
