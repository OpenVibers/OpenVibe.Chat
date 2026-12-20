'use strict';
// The Server menu belongs to the server's header (12-12, the owner's shot of # general: "conflicting buttons"; Codex
// reproduced it in Live's embedded Chat: the header was static, so the menu was placed against the page and its three
// dots landed on the channel's AI overview button). The header that holds the menu is its containing block, with room
// on its right edge; the shell draws the menu as the header's own child.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat-shell.css'), 'utf8');
assert.match(css, /\.oc-side-head:has\(> \.oc-side-more\) \{ position: relative; padding-right: 46px; \}/, 'the header holds the menu');
assert.match(css, /\.oc-side-more \{ position: absolute; right: 0; top: -2px; \}/);
assert.ok(!/\.oc-side-more \{ position: absolute; right: 8px; top: 8px; \}/.test(css), 'no longer placed against the page');
const shell = fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'shell.js'), 'utf8');
assert.match(shell, /<header class="oc-side-head">[\s\S]*?<details class="oc-more oc-side-more">[\s\S]*?<\/header>/, 'the menu is the header\'s own child');
console.log('server menu in its header: placed by the header, beside the server name, in every layout');
