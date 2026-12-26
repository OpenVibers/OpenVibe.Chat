'use strict';
// Rooms retain their pulse mark. The primary Global toolbar uses one sparkle for its own overview,
// between presence and settings, with the separate ticker below the toolbar.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { insightBlock, insightTicker } = require('../server/web/insight-block');
const { globalToolbar } = require('../server/web/global-toolbar');
const { ICONS: IC } = require('../server/web/icons');
const html = insightBlock({ state: 'ready', overview: { text: 'People are planning a game night.', topics: [], people: 3, messages: 12 }, timeline: [] });
assert.match(html, /aria-label="AI overview of this room"/);
assert.ok(html.includes('M3 12h4l2.5-6 5 12 2.5-6h4'), 'the overview has its own pulse mark (12-12: never a second spark beside Vibe\'s)');
// 12-12 (the owner: "add the old scrolling text for AI chat analysis and timeline"): the overview as a line under the head.
const line = insightTicker({ state: 'ready', overview: { text: 'People are planning a game night.', topics: [{ label: 'games', count: 4 }] }, timeline: [{ at: new Date().toISOString(), title: 'Ana joined <b>' }] });
assert.match(line, /^<button type="button" class="oc-ticker" data-oc-ticker/);
assert.ok(line.includes('People are planning a game night.') && line.includes('Topics: games') && line.includes('Ana joined &lt;b&gt;'), 'what it is about, its topics and its moments, escaped');
assert.match(line, /--oc-tick-dur:\d+s/, 'a reading pace by its length');
assert.strictEqual(insightTicker({ state: 'off' }), '', 'no overview, no line');
assert.doesNotMatch(line, /data-oc-ticker hidden/, 'ordinary rooms retain their existing banner markup');
const safeGlobal = insightTicker({ state: 'quiet', timeline: [{ at: new Date().toISOString(), title: 'A recent moment' }] },
    { includeQuietTimeline: true, hiddenUntilReady: true });
assert.match(safeGlobal, /data-oc-ticker hidden/, 'the Global banner is not an interactive dead end before binding');
assert.match(safeGlobal, /Recent moments in Global/, 'quiet but useful Global history still has a progressive opener');
const quiet = { state: 'quiet', timeline: [{ title: 'Soup night' }] };
assert.equal(insightTicker(quiet), '');
assert.match(insightTicker(quiet, { includeQuietTimeline: true }), /Recent moments in Global.*Soup night/);
const pages = fs.readFileSync(path.join(__dirname, '../server/web/pages.js'), 'utf8');
// 12-16: the who-is-here button sits between the title and the insight (test/global-here.test.js).
assert.match(pages, /<div class="oc-room-title"><h2 id="oc-h">\$\{globalTitle\(\)\}<\/h2><button type="button" class="oc-icon-btn oc-find-btn"[^`]*?<\/button><button type="button" class="oc-here-btn"[^`]*?<\/button>\$\{insightHtml\}<\/div>\$\{globalTicker\}/, 'under the room\'s title');
const toolbar = globalToolbar({ me: { display_name: 'Alex', subject_id: 'fixture-user' }, insight: { state: 'off' } });
assert.match(toolbar, /id="oc-find"[\s\S]*?id="oc-here"[\s\S]*?aria-label="AI overview of this room"[\s\S]*?aria-label="Chat settings"/, 'one primary toolbar keeps search, presence, overview, and settings together');
assert.match(toolbar, /Global<span class="oc-global-title-tail"> chat<\/span>/, 'Global and its wider-screen suffix are separately renderable');
assert.equal((toolbar.match(/aria-label="AI overview of this room"/g) || []).length, 1);
assert.ok(toolbar.includes(IC.spark), 'Global uses the sparkle');
assert.ok(!toolbar.includes(IC.pulse), 'no second overview icon');
assert.match(pages, /globalToolbar\(\{ me, insight, navOpen: globalNavOpen \}\)\}\$\{globalTicker\}/, 'the ticker remains below the primary toolbar');
console.log('insight-block-icon: rooms retain the pulse, Global has one toolbar sparkle, and the ticker stays below');
