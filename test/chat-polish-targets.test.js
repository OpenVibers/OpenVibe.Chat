'use strict';
// M4-1220-A Chat polish (live audit 12-20, signed-out shell at 390px): the ticker, here-button,
// find button, icon buttons and primary buttons sat under the 44px touch standard, and the
// Global where-chip text measured 11.84px (under the 12px floor).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.css'), 'utf8');
const shell = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat-shell.css'), 'utf8');

function rule(src, sel) {
    const m = new RegExp(`${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^{]*\\{([^}]*)\\}`).exec(src);
    assert.ok(m, `${sel} rule exists`);
    return m[1];
}

assert.match(rule(css, '.oc-ticker'), /min-height:\s*44px/, 'ticker is a 44px touch target');
assert.match(rule(css, '.oc-here-btn'), /min-height:\s*44px/, 'here button is a 44px touch target');
assert.match(css, /\.oc-button \{ min-height: 44px;/, 'primary buttons are 44px targets');
assert.match(rule(css, '.oc-find .oc-send'), /width:\s*44px; height:\s*44px/, 'find submit is 44x44');
assert.match(rule(css, '.oc-where'), /font-size:\s*max\(\.75rem,\s*\.74em\)/, 'where-chip text never under 12px');
assert.match(rule(css, '.oc-where'), /min-height:\s*36px/, 'where chip carries a denser-than-before touch height');
assert.match(css, /^\.oc-icon-btn \{[^}]*width:\s*44px; height:\s*44px/m, 'public page icon buttons are 44x44 without the shell stylesheet');
assert.match(rule(shell, '.oc-icon-btn'), /width:\s*44px; height:\s*44px/, 'icon buttons are 44x44 at every width');
// The notes beside the rules say what the rules do: no "40 px on a computer" left once every width is 44 px.
const shellJs = fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'shell.js'), 'utf8');
for (const [name, src] of [['chat.css', css], ['chat-shell.css', shell], ['shell.js', shellJs]]) {
    assert.doesNotMatch(src, /40 ?px on a computer/, name + ' does not describe the old 40 px icon button');
}
assert.match(shell, /One icon button size: 44 px at every width/, 'chat-shell.css names the size it draws');
assert.match(shellJs, /One icon button: 44 px at every width/, "shell.js's iconBtn names the size it draws");

console.log('chat-polish-targets: ticker/here/buttons/icon-buttons at 44px, where-chip text at least 12px');
