'use strict';
// Vibe's ideas on a phone (UI note #270, 12-08): a row you swipe where each idea is as wide as its words, so two whole
// ideas and the edge of the next show at 390 px (one chip took 78 % and the second was cut mid-word). Every idea stays in
// the row: a page is never shortened by hiding what it holds.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'vibe.css'), 'utf8');
const phone = css.slice(css.indexOf('@media (max-width: 520px) {'));
assert.match(phone, /\.vb-suggest \{ display: flex;[^}]*overflow-x: auto;/, 'a row you swipe');
assert.match(phone, /\.vb-suggest li \{ flex: 0 0 auto; max-width: 78%;/, 'each idea as wide as its words');
assert.match(phone, /\.vb-suggest \.vb-chip \{ white-space: nowrap; \}/, 'one line each');
assert.ok(!/\.vb-suggest li[^{]*\{[^}]*display: none/.test(css), 'no idea hidden');
console.log('vibe chips: each idea as wide as its words in the phone row');
