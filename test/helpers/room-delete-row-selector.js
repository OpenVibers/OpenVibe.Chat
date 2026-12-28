'use strict';

// Read only the production row-selection expression. The submit and network
// paths of deleteRow are deliberately not called by this fixture.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

function selector() {
    const source = fs.readFileSync(path.join(__dirname, '../../public/web/chat.js'), 'utf8');
    const match = /function deleteRow\(li, m\)\s*\{\s*var f = li && li\.querySelector\('([^']+)'\);/.exec(source);
    assert.ok(match, 'read the actual deleteRow form selector');
    return match[1];
}

// Only invented forms and labels. Every button is non-submitting and the
// browser fixture additionally forbids form actions; no message or route is used.
const ROWS = '<ul>' +
    '<li id="room-row"><form id="room-form" class="oc-del" method="post" action="/fixture/room"><input type="hidden" name="csrf" value="fixture-room"><button id="room-control" type="button">Room form</button></form></li>' +
    '<li id="wrapped-row"><span class="oc-del"><form id="wrapped-form" method="post" action="/fixture/wrapped"><input type="hidden" name="csrf" value="fixture-wrapped"><button id="wrapped-control" type="button">Wrapped form</button></form></span></li>' +
    '<li id="absent-row"><span class="oc-del">No form</span><form id="unrelated-form" method="post" action="/fixture/unrelated"><button type="button">Other form</button></form></li>' +
    '</ul>';

const EXPECTED = {
    'room-row': ['room-form', 'post', '/fixture/room', 'fixture-room'],
    'wrapped-row': ['wrapped-form', 'post', '/fixture/wrapped', 'fixture-wrapped'],
    'absent-row': null,
};

module.exports = { selector, ROWS, EXPECTED };
