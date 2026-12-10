'use strict';
// A room's head keeps its buttons inside the column, and Find or start a conversation is a finger's target (12-09,
// Codex's 360 px walk: UI note #387, AI overview of this room ran 8 px past the screen's edge, 36 of its 44 px
// reachable; UI note #388, Find or start a conversation measured 276 x 40).
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const shell = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat-shell.css'), 'utf8');
const chat = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.css'), 'utf8');
// The margins the padding answers: if they change, the padding must too.
assert.match(chat, /\.oc-room-head > \.oc-icon-btn \{ margin-left: -8px; \}/, 'the back button\'s -8 px');
assert.match(chat, /\.oc-room-tools \{[^}]*margin-right: -8px;/, 'the tools\' -8 px');
assert.match(shell, /\.oc-col-main > \.oc-room-head \{ padding-inline: 8px; \}/, 'the head in a column gives them their 8 px');
assert.match(shell, /@media \(pointer: coarse\) \{ \.oc-side-find \{ min-height: 44px; \} \}/, 'Find or start a conversation is 44 px on a touch screen');
console.log('room-head-inside: a room\'s head stays inside its column; the side find is 44 px: passed');
