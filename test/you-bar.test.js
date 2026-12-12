'use strict';
// The you-bar at the foot of the side column (12-12, Codex's phone walk, UI note 575: the list scrolled under it with a
// row cut off and no separation): it spans the column and casts a soft edge, and the list's end keeps room above it.
// Its sound link is a speaker and says where it goes (it wore the warning triangle and said "Mute").
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat-shell.css'), 'utf8');
assert.match(css, /\.oc-you \{ position: sticky; bottom: 0; z-index: 2;[^}]*margin: auto -8px 0;[^}]*box-shadow: 0 -14px 20px -16px/);
assert.match(css, /\.oc-side > :has\(\+ \.oc-you\) \{ margin-bottom: 8px; \}/);
const shell = require('../server/web/shell');
const bar = shell.youBar ? shell.youBar({ name: 'Alex' }) : fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'shell.js'), 'utf8');
assert.match(bar, /href="\/settings#oc-sound" aria-label="Sound settings" title="Sound"/);
assert.doesNotMatch(bar, /aria-label="Mute"/);
const { ICONS } = require('../server/web/icons');
assert.ok(ICONS.sound && /<svg/.test(ICONS.sound), 'a speaker icon');
console.log('you-bar: spans the column with an edge; the sound link is a speaker');
