'use strict';
/**
 * Global's announcements as cards (12-16, the owner on Global: "make sure that it has the nice customized widgets and
 * other rich html content like seen in openvibe.live chats", "its missing a lot of the cooler stuff the original
 * openvibe.live global chat had"), from the rows Live really posts (production, 12-16):
 *   - live_link: the stream's picture, LIVE, "<name> is live", Watch, the whole card one link;
 *   - vod_link: the picture, its length, the title, "<name> saved a broadcast";
 *   - deploy: "N updates shipped", the first three without their PR numbers, "and N more", See what shipped;
 *   - a Rundown line ("📰 Name: “Headline” at https://…"): the headline and Read;
 *   - a picture from off the network is not drawn, a link that is not https makes no card, a chat line stays a line;
 *   - the first page keeps the announcements (it showed chat lines only), and the live feed draws the same cards.
 *   node test/global-cards.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { eventOf, cardHtml } = require('../server/web/event-cards');
const { globalMessage } = require('../server/web/pages');

const base = { id: 1, timestamp: '2026-12-16T08:00:00Z', message_type: 'system', username: 'alex', display_name: 'Alex' };
const live = globalMessage({ ...base, message: '🔴 Alex is live. Share the stream: https://openvibe.live/@alex', source_stream_title: 'yo',
    metadata: JSON.stringify({ kind: 'live_link', url: 'https://openvibe.live/@alex', thumb: 'https://openvibe.live/api/thumbnails/stream-3384-1.jpg' }) });
assert.match(live, /<li class="oc-msg oc-ev-row" data-id="1">/);
assert.match(live, /<a class="oc-ev oc-ev--live" href="https:\/\/openvibe\.live\/@alex" target="_blank" rel="noopener"><span class="oc-ev-pic"><img src="https:\/\/openvibe\.live\/api\/thumbnails\/stream-3384-1\.jpg"/);
assert.ok(live.includes('<span class="oc-ev-live">LIVE</span>') && live.includes('Alex is live') && live.includes('<span class="oc-ev-sub">yo</span>') && live.includes('>Watch<'));
assert.ok(!live.includes('Share the stream'), 'not the raw line');

const vod = eventOf({ ...base, metadata: { kind: 'vod_link', url: 'https://openvibe.live/vod/7036', vod_id: 7036, title: 'yo', duration: 4068, thumbnail_url: 'https://openvibe.media/t/vod-7036.jpg' } });
assert.deepStrictEqual({ kind: vod.kind, badge: vod.badge, title: vod.title, sub: vod.sub }, { kind: 'vod', badge: '1h 07m', title: 'yo', sub: 'Alex saved a broadcast' });

const commits = Array.from({ length: 7 }, (_, i) => ({ subject: `Change ${i + 1} (#${100 + i})` }));
const dep = cardHtml(eventOf({ ...base, metadata: { kind: 'deploy', commits } }));
assert.ok(dep.includes('7 updates shipped') && dep.includes('<li>Change 1</li>') && !dep.includes('(#100)') && dep.includes('and 4 more') && dep.includes('href="https://openvibe.network/updates"'));

const rd = eventOf({ ...base, username: 'THE RUNDOWN', message: '📰 Alex: “Alex Decodes the Amazon Job Role Maze” at https://openvibe.live/rundown/e/3384' });
assert.deepStrictEqual({ kind: rd.kind, title: rd.title, sub: rd.sub, url: rd.url }, { kind: 'rundown', title: 'Alex Decodes the Amazon Job Role Maze', sub: "From Alex's stream", url: 'https://openvibe.live/rundown/e/3384' });

const offsite = eventOf({ ...base, metadata: { kind: 'live_link', url: 'https://openvibe.live/@alex', thumb: 'https://evil.example/x.jpg' } });
assert.strictEqual(offsite.thumb, null, 'a picture from off the network is not drawn');
assert.strictEqual(eventOf({ ...base, metadata: { kind: 'live_link', url: 'javascript:alert(1)' } }), null, 'no https link, no card');
assert.strictEqual(eventOf({ ...base, message_type: 'chat', message: '📰 a: “b” at https://x.example' }), null, 'a chat line stays a line');
assert.ok(!cardHtml(eventOf({ ...base, metadata: { kind: 'vod_link', url: 'https://openvibe.live/vod/1', title: '<img src=x onerror=alert(1)>' } })).includes('<img src=x'), 'titles stay text');

const pages = fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'pages.js'), 'utf8');
assert.ok(/\(m\.message_type \|\| 'chat'\) === 'chat' \|\| eventCards\.eventOf\(m\)\) && !\(m\.user_id/.test(pages), 'the first page keeps the announcements');
const client = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.js'), 'utf8');
assert.ok(/function globalItem\(m\) \{\s*var ev = eventOf\(m\);\s*if \(ev\) \{/.test(client), 'the live feed draws them too');
assert.ok(/=== 'chat' \|\| eventOf\(m\)\) && !m\.is_deleted\) append\(globalItem\(m\), m\.id\)/.test(client), 'and after a reconnect');
console.log("global-cards: Global's announcements are cards: live, a saved broadcast, updates shipped, a Rundown story");
