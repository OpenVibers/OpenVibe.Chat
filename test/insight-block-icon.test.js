'use strict';
// The room's AI overview in a header (server/web/insight-block.js): its own mark (a list), not the sparkle that opens
// Vibe beside it, and the page puts it among the header's tools rather than on a row of its own.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { insightBlock, insightTicker } = require('../server/web/insight-block');
const html = insightBlock({ state: 'ready', overview: { text: 'People are planning a game night.', topics: [], people: 3, messages: 12 }, timeline: [] });
assert.match(html, /aria-label="AI overview of this room"/);
assert.ok(html.includes('M3 12h4l2.5-6 5 12 2.5-6h4'), 'the overview has its own pulse mark (12-12: never a second spark beside Vibe\'s)');
// 12-12 (the owner: "add the old scrolling text for AI chat analysis and timeline"): the overview as a line under the head.
const line = insightTicker({ state: 'ready', overview: { text: 'People are planning a game night.', topics: [{ label: 'games', count: 4 }] }, timeline: [{ at: new Date().toISOString(), title: 'Ana joined <b>' }] });
assert.match(line, /^<button type="button" class="oc-ticker" data-oc-ticker/);
assert.ok(line.includes('People are planning a game night.') && line.includes('Topics: games') && line.includes('Ana joined &lt;b&gt;'), 'what it is about, its topics and its moments, escaped');
assert.match(line, /--oc-tick-dur:\d+s/, 'a reading pace by its length');
assert.strictEqual(insightTicker({ state: 'off' }), '', 'no overview, no line');
const pages = fs.readFileSync(path.join(__dirname, '../server/web/pages.js'), 'utf8');
// 12-16: the who-is-here button sits between the title and the insight (test/global-here.test.js).
assert.match(pages, /<div class="oc-room-title"><h2 id="oc-h">Global chat<\/h2><button type="button" class="oc-icon-btn oc-find-btn"[^`]*?<\/button><button type="button" class="oc-here-btn"[^`]*?<\/button>\$\{insightHtml\}<\/div>\$\{insight \? insightTicker\(insight\) : ''\}/, 'under the room\'s title');
assert.match(pages, /<span class="oc-chan-tools"><span class="oc-live" id="oc-live" hidden>● live<\/span><button type="button" class="oc-icon-btn oc-find-btn"[^`]*?<\/button><button type="button" class="oc-here-btn"[^`]*?<\/button>\$\{insightHtml\}/, 'Global chat puts it among the tools');
console.log('insight-block-icon: the overview has its own mark, sits among the header tools, and scrolls as a line under the head');
