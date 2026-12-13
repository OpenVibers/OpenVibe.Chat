'use strict';
// The channel header's line under the name wraps to two lines on a phone (UI note #651, 12-12: "28 people this we…").
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat-shell.css'), 'utf8');
assert.match(css, /@media \(max-width: 760px\) \{ \.oc-chan-topic \{ white-space: normal; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2;/);
console.log('topic-wraps: the header line keeps its end on a phone (two lines)');
