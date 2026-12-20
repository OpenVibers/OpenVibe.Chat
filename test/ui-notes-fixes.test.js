'use strict';
// UI note #1617: reserve the whole Global title at 360 px in Live's /chat iframe while 390 px shows the full mobile pile.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat-shell.css'), 'utf8');
assert.match(css, /@media \(max-width: 375px\) \{\s*\.oc-global-toolbar \.oc-here-btn \.oc-here-faces \.oc-here-face \{ width: 22px; height: 22px; \}\s*\}/);
console.log('ui-notes-fixes: narrow screens fit the Global chat title: ok');
