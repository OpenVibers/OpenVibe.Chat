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
// 12-16 (the owner: "broke/blank icons" beside the cards): the row has the kind's mark and says who it is from, like a
// person's first line; and the live picture is the stream's first frame (the live frame named in the line is long gone).
// 12-26 (reply to anything): the row names itself as an event a reply may answer, by its id, title and address.
assert.match(live, /<li class="oc-msg oc-ev-row oc-ev-row--live" data-id="1" data-event-ref="chat:1" data-event-title="Alex is live" data-live-card-at="0" data-live-card-refresh data-event-url="https:\/\/openvibe\.live\/@alex"><span class="oc-ev-mark" aria-hidden="true"><svg/);
assert.match(live, /<span class="oc-ev-from">OpenVibe<span class="oc-ev-dot">\.<\/span><span class="oc-ev-tld">Live<\/span><\/span> <time class="oc-time"/);
assert.match(live, /<a class="oc-ev oc-ev--live" href="https:\/\/openvibe\.live\/@alex" target="_blank" rel="noopener"><span class="oc-ev-pic"><img src="https:\/\/openvibe\.live\/api\/thumbnails\/first-3384\.jpg"/);
assert.ok(live.includes('<span class="oc-ev-live">LIVE</span>') && live.includes('Alex is live') && live.includes('<span class="oc-ev-sub">yo</span>') && live.includes('>Watch<'));
assert.ok(!live.includes('Share the stream'), 'not the raw line');

const vod = eventOf({ ...base, metadata: { kind: 'vod_link', url: 'https://openvibe.live/vod/7036', vod_id: 7036, title: 'yo', duration: 4068, thumbnail_url: 'https://openvibe.media/t/vod-7036.jpg' } });
assert.deepStrictEqual({ kind: vod.kind, badge: vod.badge, title: vod.title, sub: vod.sub }, { kind: 'vod', badge: '1h 07m', title: 'yo', sub: 'Alex saved a broadcast' });

const commits = Array.from({ length: 7 }, (_, i) => ({ subject: `Change ${i + 1} (#${100 + i})` }));
const dep = cardHtml(eventOf({ ...base, metadata: { kind: 'deploy', commits } }));
assert.ok(dep.includes('7 updates shipped') && dep.includes('<li>Change 1</li>') && !dep.includes('(#100)') && dep.includes('and 4 more') && dep.includes('href="https://openvibe.network/updates"'));

const rd = eventOf({ ...base, username: 'THE RUNDOWN', message: '📰 Alex: “Alex Decodes the Amazon Job Role Maze” at https://openvibe.live/rundown/e/3384' });
assert.deepStrictEqual({ kind: rd.kind, title: rd.title, sub: rd.sub, url: rd.url }, { kind: 'rundown', title: 'Alex Decodes the Amazon Job Role Maze', sub: "From Alex's stream", url: 'https://openvibe.live/rundown/e/3384' });

// 12-16 (the owner: "it just says 'openvibe.live is live' incorrectly"): the line is posted by OpenVibe.Live; the card names
// the streamer, from the metadata's name or from the line itself, never the poster.
const posted = { ...base, user_id: null, username: 'OpenVibe.Live', display_name: 'OpenVibe.Live' };
assert.strictEqual(eventOf({ ...posted, message: '🔴 Alex is live. Share the stream: https://openvibe.live/@alex', metadata: { kind: 'live_link', url: 'https://openvibe.live/@alex' } }).title, 'Alex is live');
assert.strictEqual(eventOf({ ...posted, message: '🔴 x', metadata: { kind: 'live_link', url: 'https://openvibe.live/@sam', name: 'Sam', title: 'cooking' } }).title, 'Sam is live', 'the metadata\'s name first');
assert.strictEqual(eventOf({ ...posted, message: '🔴 x', metadata: { kind: 'live_link', url: 'https://openvibe.live/@sam', name: 'Sam', title: 'cooking' } }).sub, 'cooking', 'and its title');
assert.strictEqual(eventOf({ ...posted, message: '📼 finditfixit saved a broadcast: “x” (11m) at https://openvibe.live/vod/9', metadata: { kind: 'vod_link', url: 'https://openvibe.live/vod/9', title: 'x' } }).sub, 'finditfixit saved a broadcast');
// An update's title loses its code and paths, never cut mid-word.
assert.deepStrictEqual(eventOf({ ...posted, metadata: { kind: 'deploy', commits: [{ subject: 'Streams keep their first frame for the feed (/api/thumbnails/first-<id>.jpg) (#1409)' }] } }).items, ['Streams keep their first frame for the feed']);
// 12-16 (the owner: "tags like STAFF should come after the users name"): in the grouped room a role badge keeps its place after
// the name (the markup has it there; without an order the CSS put it first).
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.css'), 'utf8');
assert.match(css, /\.oc-msg\.is-first > :is\(\.oc-badge, \.ov-badge\) \{ order: 1; \}/, 'STAFF after the name');
const offsite = eventOf({ ...base, metadata: { kind: 'live_link', url: 'https://openvibe.live/@alex', thumb: 'https://evil.example/x.jpg' } });
assert.strictEqual(offsite.thumb, null, 'a picture from off the network is not drawn');
assert.strictEqual(eventOf({ ...base, metadata: { kind: 'live_link', url: 'javascript:alert(1)' } }), null, 'no https link, no card');
assert.strictEqual(eventOf({ ...base, message_type: 'chat', message: '📰 a: “b” at https://x.example' }), null, 'a chat line stays a line');
assert.ok(!cardHtml(eventOf({ ...base, metadata: { kind: 'vod_link', url: 'https://openvibe.live/vod/1', title: '<img src=x onerror=alert(1)>' } })).includes('<img src=x'), 'titles stay text');

const pages = fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'pages.js'), 'utf8');
assert.ok(/\(m\.message_type \|\| 'chat'\) === 'chat' \|\| m\.message_type === 'channel-sound' \|\| eventCards\.eventOf\(m\)\) && !\(m\.user_id/.test(pages), 'the first page keeps the announcements and channel sound lines');
const client = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.js'), 'utf8');
assert.ok(/function globalItem\(m, room\) \{\s*var ev = eventOf\(m\);\s*if \(ev\) \{/.test(client), 'the live feed draws them too');
const grouping = require('../server/web/global-room-feed');
if (grouping.mark) {
    const grouped = grouping.renderRows([
        { ...base, id: 2, is_global: false, message_type: 'chat', message: 'Talking in the room', stream_id: 42, channel_user_id: 7, stream_channel: 'alex' },
        { ...base, id: 3, is_global: true, metadata: { kind: 'live_link', url: 'https://openvibe.live/@alex' } },
        { ...base, id: 4, is_global: false, stream_id: 42, channel_user_id: 7, stream_channel: 'alex',
            message_type: 'channel-sound', sound: { command: 'sustina' } },
    ], globalMessage);
    assert.match(grouped, /data-id="2"[\s\S]*<\/ol><\/li>\n<li class="oc-msg oc-ev-row[^"]*" data-id="3"/,
        'the real SSR renderer keeps the announcement card outside the room run');
    assert.match(grouped, /data-id="4"[^>]*data-room-announcement[\s\S]*channel-sound-pill/, 'the visible sound announcement stays a room event');
}
/* Realtime and recovered announcements, including sound, are exercised in global-room-cards-chrome.test.js. */
console.log("global-cards: Global's announcements are cards: live, a saved broadcast, updates shipped, a Rundown story");
