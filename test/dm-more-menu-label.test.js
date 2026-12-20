'use strict';
// A conversation's More menu keeps its words on a phone (12-13, Codex's note #710): the view toggle moved into the menu
// as a row, but a phone rule for the old standalone icon button (#oc-view-toggle: 44 px wide) still reached it, and
// "Show as a chat room" read "Sh…". The rules now take the standalone button only.
//   node test/dm-more-menu-label.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.css'), 'utf8');
const pages = fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'pages.js'), 'utf8');
assert.ok(/class="ovk-pop-item" role="menuitem" id="oc-view-toggle"/.test(pages), 'the toggle is a row of the More menu');
const rules = css.split('}').filter((r) => r.includes('#oc-view-toggle'));
assert.ok(rules.length >= 2, 'the toggle rules are there');
const unscoped = rules.filter((r) => !/#oc-view-toggle:not\(\.ovk-pop-item\)/.test(r)).map((r) => r.trim().slice(0, 90));
assert.deepStrictEqual(unscoped, [], 'every #oc-view-toggle rule spares the menu row');
console.log('dm-more-menu-label: the More menu row keeps its words on a phone');
