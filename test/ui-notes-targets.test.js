'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.css'), 'utf8');
assert.match(css, /\.oc-ev-go \{[^}]*color: #0b0d10;[^}]*background: var\(--ev\);/);
console.log('Chat event action text: dark ink contrast on live, VOD, deploy and Rundown fills');
