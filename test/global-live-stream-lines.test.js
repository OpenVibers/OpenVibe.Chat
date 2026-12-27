'use strict';
/**
 * Lines said in a stream's chat appear in Global as they happen (12-16, Maticus on Global: "little buddy sits in Global
 * and reads the chats aloud when they happen so i hear when people chat but... no chat appears / have to reload chat
 * to see new chats").
 *
 * The server forwards a stream's line to every pure Global socket (forwardToGlobal / forwardToGlobalByChannel) as the
 * same frame the stream's room got, still is_global: false, plus where it was said (stream_channel, source_*). The
 * page (public/web/chat.js) drew only frames with is_global, so every stream line, the ones Live relays from
 * RobotStreamer, Twitch and Kick included, was dropped until a reload brought it from history.
 *
 * Here the frames are the real ones a Global socket receives through internal ingress, and the filter is the page's
 * own forGlobal().
 *   node test/global-live-stream-lines.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, suite } = require('./helpers');

const client = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.js'), 'utf8');
const src = client.slice(client.indexOf('    function forGlobal(m) {'), client.indexOf('    function connect() {'));
assert.ok(src.includes('function forGlobal(m)'), 'the page names its Global filter');
// The slice also draws the box's identity (#1169): a page drawn for nobody in particular, with no box.
const forGlobal = new Function('cfg', 'form', 'input', `${src}\nreturn forGlobal;`)({}, null, null);
const oldGate = (m) => m.type === 'chat' && !!m.is_global;
// Ingress keys are idempotent beyond one run (a retry answers the saved line and broadcasts nothing): unique per run.
const RUN = `${process.pid}-${Date.now()}`;

const t = suite('global live stream lines');
let h, streamer, viewer, streamId, channelId, globalRoom;
const post = (body) => h.http('POST', '/internal/chat/messages', { body, token: h.serviceToken(['chat.message.send']) });

t('boot: a streamer live, and a Global socket', async () => {
    h = await boot();
    streamer = h.addUser('relay-streamer', { role: 'streamer' });
    viewer = h.addUser('relay-viewer');
    channelId = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channelId);
    await h.ctx.sync();
    globalRoom = await h.ws();
    globalRoom.sendJson({ type: 'join' });
    await globalRoom.next((m) => m.type === 'auth');
});

t('a line relayed from RobotStreamer into a stream is drawn in Global as it arrives', async () => {
    const message = 'relayed while Global watches';
    const r = await post({ key: `relay:rs:${RUN}`, stream_id: streamId, username: '[RobotStreamer] buddy', message, source_platform: 'rs', mirror: true });
    assert.strictEqual(r.status, 200, r.text);
    const frame = await globalRoom.next((m) => m.type === 'chat' && m.message === message);
    assert.strictEqual(frame.is_global, false, 'the forwarded frame is still the stream room\'s');
    assert.ok(frame.stream_channel, 'and says where it was said');
    assert.strictEqual(Number(frame.source_stream_id), Number(streamId), 'Global can identify the actual session');
    assert.strictEqual(Number(frame.channel_user_id), Number(streamer.id), 'the channel owner is stable');
    assert.strictEqual(frame.stream_channel_subject, streamer.subject_id, 'the live chip links to the same owner as history');
    assert.strictEqual(oldGate(frame), false, 'the old filter dropped it (the bug)');
    assert.strictEqual(forGlobal(frame), true, 'the page draws it');
});

t('a person\'s line in a stream\'s chat is drawn too', async () => {
    const message = 'said in the stream';
    const r = await post({ key: `relay:person:${RUN}`, stream_id: streamId, user_id: viewer.id, username: viewer.username, message, mirror: true });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(forGlobal(await globalRoom.next((m) => m.type === 'chat' && m.message === message)), true);
});

t('an offline channel also forwards its immutable location', async () => {
    const message = 'said in the offline channel';
    await h.chatServer.forwardToGlobalByChannel(streamer.id, { type: 'chat', is_global: false, message });
    const frame = await globalRoom.next((m) => m.type === 'chat' && m.message === message);
    assert.strictEqual(Number(frame.channel_user_id), Number(streamer.id));
    assert.strictEqual(frame.stream_channel_subject, streamer.subject_id);
    assert.strictEqual(forGlobal(frame), true);
});

t('a plain Global line still is; other frames are not chat lines', async () => {
    const message = 'plain global line';
    const r = await post({ key: `relay:global:${RUN}`, user_id: viewer.id, username: viewer.username, message });
    assert.strictEqual(r.status, 200, r.text);
    const frame = await globalRoom.next((m) => m.type === 'chat' && m.message === message);
    assert.strictEqual(frame.is_global, true);
    assert.strictEqual(forGlobal(frame), true);
    assert.strictEqual(forGlobal({ type: 'chat_translation', stream_channel: 'x', id: 1 }), false);
    assert.strictEqual(forGlobal({ type: 'users-list', users: {} }), false);
    assert.strictEqual(forGlobal(null), false);
});

t('the socket handler uses it', async () => {
    assert.match(client, /function receive\(m\) \{\s+if \(forGlobal\(m\)\) \{[\s\S]*?append\(renderGlobal\(m\), m.id\)/, 'the socket receiver filters before rendering');
    globalRoom.close();
});
