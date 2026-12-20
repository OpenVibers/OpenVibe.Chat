'use strict';
// UI-note rechecks (12-16): the Global chat header title fits a 390 px phone (#1617; the same stylesheet is in
// Live's /chat iframe, notes #1598 and #1610): on the narrowest screens who-is-here shows one face.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.css'), 'utf8');
assert.match(css, /@media \(max-width: 420px\) \{\s*\.oc-chan-tools \.oc-here-faces \.oc-here-face \{ width: 22px; height: 22px; margin-left: -8px; \}\s*\}/);
console.log('ui-notes-fixes: narrow screens fit the Global chat title: ok');
