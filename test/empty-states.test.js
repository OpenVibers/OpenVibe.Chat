'use strict';
/** Owner ask 81: a sidebar with nothing uses the shared kit's empty state, not a bare "No X yet" line. */
const assert = require('assert');
const shell = require('../server/web/shell');

const has = (html, s) => assert.ok(html.includes(s), `expected to find: ${s}`);

const home = shell.sideHome({ dms: [], friends: [], requests: [] });
has(home, 'class="ovk-empty"');
has(home, 'No friends yet');
has(home, 'No requests');
has(home, 'No conversations yet');
has(home, 'class="oc-side-empty"');
// UI note #168 (Codex 12-09 at 390): the empty list offers a labelled New message that opens the people picker.
has(home, 'href="/messages#oc-new"');
has(home, 'New message');

const inbox = shell.sideInbox({ inboxes: [] });
has(inbox, 'class="ovk-empty"');
has(inbox, 'No inboxes yet');
has(inbox, 'Make an inbox');
// UI note #102 (12-08): one way to make an inbox: the sidebar's own link at its top, not a second button in its empty state.
assert.strictEqual(inbox.split('Make an inbox').length - 1, 1, 'Make an inbox once in the sidebar');
assert.ok(!inbox.includes('ovk-btn'), 'no second button in the empty state');

console.log('ok - Chat sidebars draw the kit empty state');
