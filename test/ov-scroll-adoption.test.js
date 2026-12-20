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

console.log('ov-scroll-adoption: layout loads ov-scroll.js; rail, side, members and page scrollers opt in');
