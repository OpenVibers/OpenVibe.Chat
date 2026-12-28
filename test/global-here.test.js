'use strict';
/**
 * Who is here, on Global (12-16, the owner: "you cant view who is live in the chat room like you could in old global and
 * how you can on openvibe.live chats add that to all chat rooms and servers including global and beyond and add users list
 * type shit"):
 *   - both of Global's headers carry the button; signed in, the viewer's own mark works while the real roster loads;
 *   - the page asks the chat server for the list (get-users) when the socket opens, every 30 s while in view, and when
 *     the list is opened; a users-list answer fills the button (up to three faces, "N here · K live") and the list;
 *   - the list: who is live first with the way to their stream, then everyone else here, then guests and the people who
 *     keep their name to themselves (counted, never named: getUserList);
 *   - it closes on Escape, on a click outside and on its own button, and gives focus back.
 *   node test/global-here.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const pages = fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'pages.js'), 'utf8');
const btn = '<button type="button" class="oc-here-btn" id="oc-here" aria-haspopup="dialog" aria-expanded="false" aria-controls="oc-here-pop" hidden>';
assert.strictEqual(pages.split(btn).length - 1, 1, "Chat's own public front page keeps its original people control");
const { globalToolbar } = require('../server/web/global-toolbar');
assert.match(globalToolbar({}), /id="oc-here"[^>]*aria-controls="oc-here-pop" hidden>/, 'the anonymous app waits for a real list');
const signedIn = globalToolbar({ me: { username: 'viewer', subject_id: 'usr_fixture' } });
assert.match(signedIn, /id="oc-here"[^>]*aria-controls="oc-here-pop">/, 'the signed-in app renders the control immediately');
assert.match(signedIn, /data-oc-self-subject="usr_fixture"><span class="oc-av"/, 'the header uses the shared Chat avatar');

const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.js'), 'utf8');
const here = js.slice(js.indexOf('function hereList()'), js.indexOf('function startGlobal()'));
assert.ok(here.length > 1000, 'the list is drawn by the page');
assert.ok(/section\('Live now', liveOnes\);\s*section\('Here', rest\);/.test(here), 'who is live first, then everyone else');
assert.ok(/presenceHref\(u\.presence\)/.test(here) && /'Watch ' \+/.test(here), 'the way to a live stream');
assert.ok(/last\.anonCount/.test(here) && /keeping their name to themselves/.test(here), 'guests and hidden people are counted');
assert.ok(/e\.key === 'Escape' && pop\) \{ close\(\); btn\.focus\(\); \}/.test(here), 'Escape closes and gives focus back');
assert.ok(/!pop\.contains\(e\.target\) && !btn\.contains\(e\.target\)\) close\(\)/.test(here), 'a click outside closes');
assert.ok(/btn\.hidden = false;/.test(here), 'shown once a list arrives');
const start = js.slice(js.indexOf('function startGlobal()'), js.indexOf('// ── A conversation ──'));
assert.ok(/JSON\.stringify\(\{ type: 'get-users' \}\)/.test(start), 'it asks the chat server');
assert.ok(/hereTimer = setInterval\(askUsers, 30000\)/.test(start) && /!document\.hidden/.test(start), 'every 30 s while in view');
assert.ok(/m\.type === 'users-list' && m\.users\) \{\s*here\.update\(m\.users\);/.test(start), 'the answer fills it');

const server = fs.readFileSync(path.join(__dirname, '..', 'server', 'chat', 'chat-server.js'), 'utf8');
assert.ok(/case 'get-users':\s*this\.sendTo\(ws, \{ type: 'users-list', users: await this\.getUserList\(client\.streamId, client\.user && client\.user\.subject_id\) \}\);/.test(server), "the server answers for the asker's view");

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.css'), 'utf8');
assert.match(css, /\.oc-here-btn \{[^}]*min-height: 44px;/, 'Here is a 44px touch target');
assert.match(css, /\.oc-here-row \{[^}]*min-height: 44px;/, 'rows big enough to tap');
assert.match(css, /html\[data-ov-motion=off\] \.oc-here-pop \{ animation: none; \}/);
console.log("global-here: Global's header says who is here and who is live, and opens the list");
