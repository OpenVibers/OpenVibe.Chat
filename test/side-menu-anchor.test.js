'use strict';
// The server menu belongs to the side column (12-12, the owner's shot of Live's /chat: "conflicting buttons"; Codex traced
// it: .oc-side-more is absolute top/right and the side head was static, so in the embedded page it was placed against
// the BODY and sat on the channel header's AI overview button). The head is its anchor, with room beside the name.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public/web/chat-shell.css'), 'utf8');
assert.match(css, /\.oc-side-more \{ position: absolute; right: 8px; top: 8px; \}/);
assert.match(css, /\.oc-side-head \{ position: relative;/, 'the menu is placed against its own head');
assert.match(css, /\.oc-side-head:has\(> \.oc-side-more\) \{ padding-right: 52px; \}/, 'the name never runs under it');
const shell = fs.readFileSync(path.join(__dirname, '..', 'server/web/shell.js'), 'utf8');
const head = shell.slice(shell.indexOf('<header class="oc-side-head">'), shell.indexOf('</header>', shell.indexOf('<header class="oc-side-head">')));
assert.match(head, /class="oc-more oc-side-more"/, 'the menu is inside the head');
console.log('side menu: anchored to the side head, never on the channel header');
