'use strict';
// A new server's picture is optional (12-12, UI note 618: Create server said "Choose a picture first" though nothing asked
// for one): the picture script blocks a send without a file only where the form marks it required (a room's picture).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const js = read('public/web/picture-upload.js');
assert.match(js, /if \(!file\) \{ if \(root\.hasAttribute\('data-required'\)\) \{ e\.preventDefault\(\); say\('Choose a picture first\.', true\); \} return; \}/);
assert.match(read('server/web/pages.js'), /<div data-picture-upload data-required data-accept="image\/jpeg/, 'a room picture needs one');
const server = read('server/web/server-pages.js');
const newServer = server.slice(server.indexOf('action="/servers/new" data-picture-upload-form>'), server.indexOf('</form>', server.indexOf('action="/servers/new" data-picture-upload-form>')));
assert.ok(newServer.includes('<div data-picture-upload') && !newServer.includes('data-required'), 'a new server does not');
console.log('picture-optional: only a room picture requires a file; a new server goes on without one');
