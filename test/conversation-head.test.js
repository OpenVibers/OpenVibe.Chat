'use strict';
// A conversation's header opens your chats the way Vibe's opens your sessions (12-12, the owner on the menu's Chat:
// "make chat match better to this", Vibe's header): the network's sidebar glyph, "All chats", in a room, a channel
// and a direct conversation alike; a settings page keeps its back arrow.
const assert = require('assert');
const { ICONS } = require('../server/web/icons');
const ui = require('../server/web/ui');
const shell = require('../server/web/shell');
assert.ok(ICONS.sidebar && /<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"\/><path d="M9.5 4.5v15"\/>/.test(ICONS.sidebar), 'the network\'s sidebar glyph');
assert.ok(shell.toList.includes(ICONS.sidebar) && shell.toList.includes('aria-label="All chats"'), 'a room or channel: the list button wears it');
const dm = ui.head({ title: 'Bob', back: { href: '/messages', label: 'All chats', list: true } });
assert.ok(dm.includes('class="oc-icon-btn oc-back oc-back-list" href="/messages" aria-label="All chats"') && dm.includes(ICONS.sidebar), 'a conversation: the same');
const sub = ui.head({ title: 'Room settings', back: { href: '/r/x', label: 'Back to the room' } });
assert.ok(sub.includes(ICONS.back) && !sub.includes(ICONS.sidebar), 'a page under a room keeps its back arrow');
const pages = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'web', 'pages.js'), 'utf8');
assert.match(pages, /back: \{ href: '\/messages', label: 'All chats', list: true \}/);
console.log('conversation head: All chats wears the sidebar glyph, as Vibe\'s sessions do');
