'use strict';
// A workspace room's call to action stays in sight on a phone (12-09, UI note #432, Codex's recheck: on /r/food Sign in
// with OpenVibe showed 19 px of 43 on entry and Join this room 30 px, the rest under the column's edge until a swipe).
// Below 760 px, Sign in, Join or the box sticks to the bottom of the scrolling column, as it is docked in other rooms.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat-shell.css'), 'utf8');
const phone = css.slice(css.indexOf('@media (max-width: 760px)'));
const rule = phone.match(/\.oc-app > \.oc-col-main > \.oc-ws > \.oc-ws-main > :is\(\.oc-signin, \.oc-compose, form\) \{([^}]*)\}/);
assert.ok(rule, 'a phone rule for the workspace room\'s Sign in, Join and box');
assert.match(rule[1], /position: sticky; bottom: 0;/, 'it sticks to the column\'s bottom edge');
assert.match(rule[1], /background: /, 'with a background, so the messages pass under it');
console.log('room-action-in-sight: a workspace room\'s Sign in, Join or box stays in sight on a phone: passed');
