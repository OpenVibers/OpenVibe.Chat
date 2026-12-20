'use strict';
/**
 * Shared scrollbars adoption (plan-chat-overhaul-1216 section 4): every Chat page loads
 * openvibe-shared's ov-scroll.js (guarded like ov-views), and the shell's own scrollers —
 * the rail, the side column, the members column and the page column — carry
 * data-ov-scroll="overlay" so they get the floating themed thumb. Native scrolling stays
 * the scroller; the message feed (.oc-ws) is a later slice.
 */
const assert = require('assert');
const shell = require('../server/web/shell');
const { renderPage } = require('../server/web/layout');

const rail = shell.rail({ servers: [] });
assert.match(rail, /<nav class="oc-rail" data-ov-scroll="overlay"/, 'rail is an overlay scroller');

const full = shell.shell({ side: '<p>side</p>', main: '<p>main</p>', page: true, members: '<p>people</p>' });
assert.match(full, /<aside class="oc-side" data-ov-scroll="overlay"/, 'side column is an overlay scroller');
assert.match(full, /<div class="oc-page" data-ov-scroll="overlay">/, 'page column is an overlay scroller');
assert.match(full, /<aside class="oc-col oc-col-members" data-ov-scroll="overlay"/, 'members column is an overlay scroller');

const html = renderPage({ title: 'T', description: 'D', path: '/', robots: 'noindex, follow', body: full, config: { web: { baseUrl: 'https://openvibe.chat' } } });
assert.match(html, /<script src="[^"]*ov-scroll\.js\?[^\"]*" defer><\/script>/, 'every Chat page loads ov-scroll.js');

// The review's live-behaviour contract, pinned in the sheet that must enforce it (ov-scroll's own
// sheet loads after this one, so these selectors out-specify its pointer-events:auto track):
// a faded track never eats clicks; only the shown states (hover/moving/dragging) take events;
// and the inserted rail never opens the flex column's gap above the first rail icon — 8px on
// desktop, 10px on a phone, including when the rail was scanned while hidden.
const css = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'web', 'chat-shell.css'), 'utf8');
assert.match(css, /\.oc-app \.ovs-track \{ pointer-events: none; \}/, 'the overlay track itself never takes pointer events');
assert.match(css, /\.oc-app \.ovs-thumb \{ pointer-events: none; \}/, 'a faded overlay thumb takes no pointer events');
assert.match(css, /\.oc-app \.ovs-overlay:hover > \.ovs-rail \.ovs-thumb,[^}]*pointer-events: auto;/, 'a shown overlay thumb (hover/moving/dragging) takes pointer events');
assert.doesNotMatch(css, /\.ovs-track[^}]*pointer-events:\s*auto/, 'no Chat rule ever hands the track pointer events — edge links always win');
assert.match(css, /\.oc-rail > \.ovs-rail \{ margin-bottom: -8px; \}/, 'the inserted rail cancels the desktop rail gap');
assert.match(css, /\.oc-app > \.oc-rail > \.ovs-rail \{ margin-bottom: -10px; \}/, 'the inserted rail cancels the phone rail gap');

console.log('ov-scroll-adoption: layout loads ov-scroll.js; rail, side, members and page scrollers opt in; faded track takes no clicks, rail gap cancelled');
