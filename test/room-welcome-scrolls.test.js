'use strict';
// A room's welcome on a phone (12-09, UI note #386: on /r/food the shell clipped the welcome, so Sign in with OpenVibe
// lost 21 px of 43 under the app bar and Join this room 9 px, with no page scroll to reach them). Below 760 px the
// welcome takes the column's room and scrolls inside it.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat-shell.css'), 'utf8');
const phone = css.slice(css.indexOf('@media (max-width: 760px)'));
assert.match(phone, /\.oc-app > \.oc-col-main > \.oc-ws \{ flex: 1 1 auto; min-height: 0; overflow-y: auto;/, 'the welcome scrolls inside the column on a phone');
console.log('room-welcome-scrolls: a room\'s welcome scrolls inside its column on a phone: passed');
