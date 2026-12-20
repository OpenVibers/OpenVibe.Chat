'use strict';
// Skip to content shows above everything once focused (12-13, Codex's note #729: the logo painted over it at z-index 10).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.css'), 'utf8');
const m = /\.oc-skip:focus \{([^}]*)\}/.exec(css);
assert.ok(m, 'the focused skip link has a rule');
const z = Number((/z-index: (\d+)/.exec(m[1]) || [])[1]);
assert.ok(z >= 100000, `above the navbar and header layers (${z})`);
assert.ok(/position: fixed/.test(m[1]), 'pinned to the viewport once focused');
console.log('skip-link-on-top: the focused skip link is the top layer');
