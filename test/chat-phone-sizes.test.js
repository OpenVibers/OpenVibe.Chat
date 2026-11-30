'use strict';
// openvibe.chat on a phone (11-30 GUI audit at 390 px): a badge's words are 12 px at least (STAFF was .7em of 16 px,
// 11.2 px), and an icon button's glyph fills its place (20 px in a 40-44 px button drew 34 %; 60 % of the button now).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', 'public', 'web', p), 'utf8');
assert.match(read('chat.css'), /\.oc-badge \{ display: inline-block; font-size: max\(12px, \.7em\);/, 'a badge never under 12 px');
assert.match(read('chat.css'), /\.oc-icon-btn > \.oc-i \{ width: 60%; height: 60%; \}/, 'and on the pages chat.css draws');
assert.match(read('chat-shell.css'), /\.oc-icon-btn \.oc-i \{ width: 60%; height: 60%; \}/, 'an icon button glyph at 60 % of the button');
console.log('chat on a phone: badges 12 px, icon buttons filled');
