'use strict';
// Placeholders in the page's muted text, never the browser's grey (12-09, UI note #441: #757575 read 4.21:1 on the guest's
// Ask Actor field under a light theme).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.css'), 'utf8');
assert.match(css, /\ninput::placeholder, textarea::placeholder \{ color: var\(--oc-muted\); opacity: 1; \}/);
console.log('placeholder-contrast: placeholders use the muted text colour: passed');
