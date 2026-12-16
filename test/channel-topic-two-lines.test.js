'use strict';
// On a phone the channel's line under its name takes two lines rather than losing its end (12-16, Codex's UI note #1292:
// the official server's #general read "Say hello. Everyone on OpenVibe is…" at 390 px). The phone rule must be as
// specific as the head's one-line rule, or that rule wins (the 12-12 fix for note #651 never applied).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat-shell.css'), 'utf8');
const oneLine = css.indexOf('.oc-chan-head > .oc-chan-topic { grid-column: 2; grid-row: 2;');
const phone = css.indexOf('@media (max-width: 760px) { .oc-chan-head > .oc-chan-topic, .oc-chan-topic { white-space: normal;');
assert.ok(oneLine > 0, 'the head keeps its one-line rule');
assert.ok(phone > oneLine, 'the phone rule comes after it, as specific');
assert.ok(/-webkit-line-clamp: 2/.test(css.slice(phone, phone + 300)), 'two lines');
console.log('channel-topic-two-lines: the line under a channel name wraps to two lines on a phone');
