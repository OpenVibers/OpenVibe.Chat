'use strict';
/**
 * Where a Global line was said, and from which platform (12-16, the owner on Global: "i cant see what channel/stream/global
 * people are chatting in", "chat badges when it comes from a different site or platform"):
 *   - a line said in someone's stream chat carries a chip: a screen glyph and the channel, linking to it, titled as a
 *     place ("Said in alex's stream chat"), not the old grey "@alex" that read as a mention;
 *   - a line Live relayed from another platform ("[Twitch] someone") shows the platform's logo and the person's name;
 *   - a plain Global line has neither, and nothing from the message's text becomes markup;
 *   - the live feed (public/web/chat.js) draws the same chip and logo for lines that arrive after the page.
 *   node test/global-where.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { ids } = require('openvibe-contracts');
const { globalMessage } = require('../server/web/pages');

const base = { id: 7, timestamp: '2026-12-16T08:00:00Z', message: 'hello', role: 'user' };
const channelSubject = ids.newId('user');
const channelLink = 'href="https://openvibe.live/u/' + channelSubject + '"';
const inStream = globalMessage({ ...base, user_id: 3, username: 'maticus', display_name: 'Maticus', stream_channel: 'alex', stream_channel_subject: channelSubject });
assert.ok(inStream.includes(channelLink));
assert.match(inStream.replace(' ' + channelLink, ''), /<a class="oc-where" title="Said in alex(?:&#39;|')s stream"><span class="oc-where-ic" aria-hidden="true"><svg[^>]*>.*<\/svg><\/span><b class="oc-where-n">alex<\/b><\/a>/, 'a chip with the glyph and the channel');
// 12-16 (the owner: "not using my display name formatting/capitalization", "it should show title from the stream it came from
// like it used to", "and should look nicer"): the channel as its owner writes it, the stream's title, a red pulse when live.
const titled = globalMessage({ ...base, id: 11, user_id: 3, username: 'maticus', stream_channel: 'alex', stream_channel_subject: channelSubject, stream_channel_name: 'Alex', source_stream_title: 'Cooking with the cat', source_is_live: 1 });
assert.ok(titled.includes(channelLink));
assert.match(titled.replace(' ' + channelLink, ''), /<a class="oc-where is-live" title="Said in Alex(?:&#39;|')s stream: Cooking with the cat \(live now\)"><span class="oc-where-ic" aria-hidden="true"><i class="oc-where-dot"><\/i><\/span><b class="oc-where-n">Alex<\/b><span class="oc-where-t">Cooking with the cat<\/span><\/a>/);
const legacy = globalMessage({ ...base, stream_channel: 'alex' });
assert.match(legacy, /<b class="oc-where-n">alex<\/b>/);
assert.doesNotMatch(legacy, /<a class="oc-where"[^>]*href=/, 'unlinked history never navigates by its old handle');
assert.ok(!/>@alex</.test(inStream), 'not the old "@alex" that read as a mention');

const relayed = globalMessage({ ...base, id: 8, username: '[Twitch] pettytrajectoryba8z', display_name: '[Twitch] pettytrajectoryba8z', stream_channel: 'alex' });
assert.match(relayed, /<span class="oc-plat" style="--pc:#[0-9a-f]{6}" title="From Twitch"><svg[^>]*role="img"[^>]*aria-label="From Twitch"/i, "Twitch's logo in its colour");
assert.ok(relayed.includes('pettytrajectoryba8z') && !relayed.includes('[Twitch]'), 'the name without the bracket');
const kick = globalMessage({ ...base, id: 9, username: '[Kick] someone', display_name: '[Kick] someone' });
assert.match(kick, /title="From Kick"/);

const plain = globalMessage({ ...base, id: 10, user_id: 4, username: 'bob', display_name: 'Bob', message: '<img src=x onerror=alert(1)> [Twitch] not a name' });
assert.ok(!/oc-where|oc-plat/.test(plain), 'a plain Global line has neither');
assert.ok(!/<img src=x/.test(plain), 'the text stays text');

const client = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.js'), 'utf8');
const item = client.slice(client.indexOf('function globalItem(m, room)'), client.indexOf('function removeIds('));
assert.ok(/if \(!room && \(m\.stream_channel \|\| m\.source_channel\)\) \{[^}]*whereChip\(m\)/.test(item), 'the live feed draws the chip too');
assert.ok(/if \(plat\) who\.insertBefore\(platformBadge\(plat\.slug\), who\.firstChild\);/.test(item), 'and the logo');
assert.ok(/s\.src = '\/shared\/brands\.js'/.test(client), 'the logos load from Shared the first time one is needed');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.css'), 'utf8');
assert.match(css, /\.oc-where \{ display: inline-flex;[^}]*border-radius: 999px;/);
assert.match(css, /\.oc-plat \{ display: inline-grid;/);
console.log('global-where: a chip for the stream a line was said in, the platform it came from as its logo');
