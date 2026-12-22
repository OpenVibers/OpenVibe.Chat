'use strict';
// Plan 139: a guest's chat name is a label for one room and one UTC day (guest-labels.js), behind CHAT_GUEST_LABELS
// (off unless set). Off, every frame and row is as before; on, no public frame or row carries the anon id, the label
// is the same for live lines and history, it links nothing across rooms or days, and a moderator's /ban takes it.
const assert = require('assert');
delete process.env.CHAT_GUEST_LABELS;
process.env.CHAT_GUEST_LABEL_KEY = 'k'.repeat(40);
const labels = require('../server/chat/guest-labels');
const { publicFrameJson, publicRows } = require('../server/chat/public-rows');
const chatServer = require('../server/chat/chat-server');

const line = (over = {}) => ({
    type: 'chat', id: 7, username: 'anon4242', user_id: null, anon_id: 'anon4242', role: 'anon', message: 'hi',
    stream_id: 31, channel_user_id: 5, is_global: false, timestamp: '2026-12-22T10:00:00.000Z', ...over,
});

// Off (the default): nothing changes.
assert.strictEqual(labels.enabled(), false, 'off unless CHAT_GUEST_LABELS=1');
const off = JSON.parse(publicFrameJson(line()));
assert.strictEqual(off.username, 'anon4242');
assert.strictEqual(off.anon_id, 'anon4242');
assert.strictEqual(publicRows([line()])[0].anon_id, 'anon4242');

process.env.CHAT_GUEST_LABELS = '1';

// A live line: the label, no anon id, and the saved/input frame untouched.
const input = line();
const wire = publicFrameJson(input);
const live = JSON.parse(wire);
assert.ok(labels.isLabel(live.username), `a guest label, got ${live.username}`);
assert.strictEqual(live.anon_id, undefined, 'no anon id on the wire');
assert.ok(!wire.includes('4242'), 'the anon number is nowhere in the frame');
assert.strictEqual(input.anon_id, 'anon4242', 'the frame object is not changed');

// History reads the same label for the same guest, room and day (Chat's own timestamp format).
const [row] = publicRows([line({ timestamp: '2026-12-22 23:59:59', reply_to: { id: 3, username: 'anon99', user_id: null, message: 'x' } })]);
assert.strictEqual(row.username, live.username, 'history and live agree');
assert.strictEqual(row.anon_id, undefined);
assert.strictEqual(row.reply_to.username, 'Guest', 'an old anon name in a reply preview reads as a plain guest');

// Nothing links across rooms or days; another key gives another label.
const other = JSON.parse(publicFrameJson(line({ channel_user_id: 6, stream_id: 40 }))).username;
const global = JSON.parse(publicFrameJson(line({ channel_user_id: null, stream_id: null, is_global: true }))).username;
const tomorrow = JSON.parse(publicFrameJson(line({ timestamp: '2026-12-23T00:00:01.000Z' }))).username;
assert.notStrictEqual(other, live.username, 'another room, another label');
assert.notStrictEqual(global, live.username, 'Global, another label');
assert.notStrictEqual(tomorrow, live.username, 'another day, another label');
process.env.CHAT_GUEST_LABEL_KEY = 'z'.repeat(40);
assert.notStrictEqual(JSON.parse(publicFrameJson(line())).username, live.username, 'keyed: the label cannot be worked out without the key');
process.env.CHAT_GUEST_LABEL_KEY = 'k'.repeat(40);

// People with an account and relayed names are untouched.
const member = JSON.parse(publicFrameJson(line({ user_id: 9, username: 'alice', anon_id: null })));
assert.strictEqual(member.username, 'alice');
const relayed = publicRows([{ username: 'anon12', source_platform: 'twitch', user_id: null }])[0];
assert.strictEqual(relayed.username, 'anon12', 'a relayed name that looks like an anon id stays');

// A moderator's /ban finds the guest by the label it shows in that room today, and only there.
const guest = { user: null, anonId: 'anon4242', streamId: 31, channelUserId: 5, ip: '203.0.113.9' };
chatServer.clients.set({}, guest);
const today = labels.nameOf(guest);
assert.ok(labels.isLabel(today));
assert.strictEqual(chatServer.findClientByAnonId(today, 31), guest);
assert.strictEqual(chatServer.findClientByAnonId(today.toLowerCase(), 31), guest, 'typed in any case');
assert.strictEqual(chatServer.findClientByAnonId(today, 32), null, 'not in another room');
assert.strictEqual(chatServer.findClientByAnonId('anon4242', 31), guest, 'the anon id still works for moderators');
delete process.env.CHAT_GUEST_LABELS;
assert.strictEqual(labels.nameOf(guest), 'anon4242', 'off: the guest goes by its anon id as before');
assert.strictEqual(chatServer.findClientByAnonId(today, 31), null, 'off: a label names nobody');
chatServer.clients.clear();

console.log('guest labels: OK');
