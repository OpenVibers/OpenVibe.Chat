'use strict';
/**
 * Leave, and End for the host (12-08, the config agent's walk: "Let go" only released the remote; there was no way to
 * leave or end a party). The page offers Leave to every signed-in member and End to the host only; End asks once more
 * on the button and then calls the host-only route (POST /api/chat/rooms/:slug/party/end, tested in agent-parties).
 *
 *   node test/party-exit.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'party.js'), 'utf8');
const at = src.indexOf("var exit = el('div', 'pt-exit');");
assert.ok(at > 0, 'the exit row');
const block = src.slice(src.lastIndexOf('if (!guest) {', at), src.indexOf('head.appendChild(exit);', at) + 30);
assert.ok(block.includes("el('a', 'pt-leave', 'Leave')"), 'Leave for every signed-in member');
assert.ok(/if \(self && self\.subject === owner && !data\.ended_at\) \{[\s\S]*'End party'/.test(block), 'End for the host only, and not once it has ended');
assert.ok(block.includes("'End it for everyone?'"), 'it asks once more on the button (no browser dialog)');
assert.ok(block.includes("'/api/chat/rooms/' + encodeURIComponent(slug) + '/party/end'"), 'the host-only route');
assert.ok(!/confirm\(/.test(block), 'never window.confirm');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'party.css'), 'utf8');
assert.ok(/\.pt-exit a, \.pt-exit button \{[^}]*min-height: 44px/.test(css), 'targets a thumb can hit');
// The script keeps the shell's viewer when it rebuilds the data (12-08: data.self was dropped, so End never showed).
assert.ok(/var shellSelf = data\.self \|\| null;[\s\S]{0,40}data = \{\s*self: shellSelf,/.test(src), 'the viewer survives the rebuild');
console.log('party exit: all checks passed');
