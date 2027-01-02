'use strict';
/**
 * Replies on Global (12-16; Codex's comparison of Live's old global chat with Chat's Global: "Replies … Missing in
 * inspected Global row actions", "other rows have no action"):
 *   - someone signed in gets Reply and Copy on every Global line, Edit on their own; announcements get the same Reply control;
 *   - Reply shows "Replying to <name>" with the line's words above the composer, sends reply_to_id with the message
 *     (the chat server keeps it and sends the parent's words: chat-server.js), and ×, or sending, ends it;
 *   - a reply shows the line it answers above its own words: from the message a new line carries (reply_to), or from the
 *     line in the feed for the first page and older pages (data-reply-to); a tap scrolls there and flashes it;
 *   - Copy puts the line's words on the clipboard.
 *   node test/global-replies.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { globalMessage } = require('../server/web/pages');

const row = globalMessage({ id: 9, timestamp: '2026-12-16T08:00:00Z', user_id: 4, username: 'bob', display_name: 'Bob', message: 'yes', role: 'user', reply_to_id: 7 });
assert.match(row, /<li class="oc-msg" data-id="9" data-user="4" data-reply-to="7">/, 'the first page says which line it answers');
assert.ok(!/data-reply-to/.test(globalMessage({ id: 10, timestamp: '2026-12-16T08:00:00Z', user_id: 4, username: 'bob', message: 'hi', role: 'user' })));

const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.js'), 'utf8');
const offer = js.slice(js.indexOf('function offerActions('), js.indexOf('function applyEdit('));
assert.ok(/cfg\.view === 'global' \|\| cfg\.view === 'room'/.test(offer) && /event \? \['reply'\]/.test(offer), 'signed-in Global and room rows, events get Reply only');
assert.ok(/mine \? \['reply', 'edit', 'copy'\] : \['reply', 'copy'\]/.test(offer), 'Reply and Copy on every line, Edit on your own');
assert.ok(/action === 'reply'\) startReply\(li, m\)/.test(js) && /action === 'copy'\) copyRow\(li\)/.test(js));
assert.ok(/replyFields\(replying\)/.test(js) && /reply_to_id: reply\.id/.test(js) && /reply_ref: reply\.ref/.test(js), 'the reply goes with the message, numeric or typed');
assert.ok(/stopReply\(\);\s*input\.value = ''/.test(js), 'sending ends it');
assert.ok(/words\.appendChild\(document\.createTextNode\('Replying to '\)\)/.test(js), 'Replying to <name>');
// the global-room-cards Chrome tests exercises the actual human quote and collapsed AI-parent redaction.
assert.ok(/function resolveReplies\(\)/.test(js) && /if \(cfg\.view === 'global' \|\| cfg\.view === 'room'\) \{ resolveReplies\(\)/.test(js), 'the first page too');
assert.ok(/p\.scrollIntoView\(\{ block: 'center'/.test(js) && /p\.classList\.add\('oc-flash'\)/.test(js), 'a tap goes to it');
assert.ok(/navigator\.clipboard\.writeText\(words\)/.test(js), 'Copy');
const server = fs.readFileSync(path.join(__dirname, '..', 'server', 'chat', 'chat-server.js'), 'utf8');
assert.ok(/const replyToId = !msg\.reply_ref && msg\.reply_to_id \? parseInt\(msg\.reply_to_id\) : null;/.test(server) && /if \(replyTo\) chatMsg\.reply_to = replyTo;/.test(server), 'the chat server keeps it and sends the parent');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.css'), 'utf8');
assert.match(css, /\.oc-reply-to \{ display: flex;/);
assert.match(css, /html\[data-ov-motion=off\] \.oc-msg\.oc-flash/);
console.log('global-replies: Reply and Copy on Global, the quote above a reply, a tap goes to what it answers');
