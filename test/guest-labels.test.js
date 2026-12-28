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

// Review of 1224d5f: every frame a guest's command sends shows the label of the room it was sent in, the same one
// nameOf, history and /ban use; a call shows a label too; /timeout and /unban never take a label for an account.
const WebSocket = require('ws');
const db = require('../server/db/database');
const ctx = require('../server/live-context');
const soundboard = require('../server/chat/soundboard-service');
const audioQueue = require('../server/chat/audio-queue');
const references = require('../server/chat/references');
const { CallServer } = require('../server/calls/call-server');

const sock = () => ({ readyState: WebSocket.OPEN, bufferedAmount: 0, got: [], send(m) { this.got.push(m); } });
const frames = (ws) => ws.got.map((m) => JSON.parse(m));

(async () => {
    process.env.CHAT_GUEST_LABELS = '1';
    const saved = [];
    db.getChannelSoundByCommand = async () => ({ url: __filename, emote_code: '', mime: 'audio/mpeg', duration_seconds: 1 });
    db.saveChatMessage = async (row) => { saved.push(row); return { lastInsertRowid: 90 + saved.length }; };
    ctx.getStreamById = async (id) => ({ id, user_id: 5, username: 'owner' });
    ctx.isIpBanned = () => false;
    ctx.isStreamListed = async () => true;   // no database here: a listed stream, as most are (migration 0130)
    // The queue admits each sound first (enqueue answers { queued, id, room }); it is announced and keyed only then.
    audioQueue.enqueue = async () => ({ queued: true, id: 1, room: 'stream:31' });
    audioQueue.setKey = async () => {};
    audioQueue.pump = async () => {};
    chatServer._getChannelChatSettings = async () => ({});
    soundboard.isConfigured = () => true;
    soundboard.parseSoundboardMessage = () => ({ soundId: '1', pitch: 1, speed: 1, pitchShift: 0 });
    soundboard.getSoundboardAudio = async () => ({ soundId: '1', title: 'Boom', sourceUrl: 'https://example.test/1' });

    const guestWs = sock(), roomWs = sock(), globalWs = sock();
    const guest2 = { user: null, anonId: 'anon4242', streamId: 31, channelUserId: 5, ip: '203.0.113.9' };
    chatServer.clients.set(guestWs, guest2);
    chatServer.clients.set(roomWs, { user: null, anonId: 'anon7', streamId: 31, channelUserId: 5, ip: '203.0.113.10' });
    chatServer.clients.set(globalWs, { user: null, anonId: 'anon8', streamId: null, channelUserId: null, ip: '203.0.113.11' });
    const shown = labels.nameOf(guest2);

    // 1. !gotti reaches the room and Global with the label, and the anon number is nowhere on the wire.
    await chatServer.handleBangCommand(guestWs, guest2, '!gotti');
    const gotti = [...roomWs.got, ...globalWs.got].filter((m) => JSON.parse(m).type === 'gotti');
    assert.strictEqual(gotti.length, 2, 'the room and Global each get the !gotti');
    for (const wire of gotti) {
        assert.ok(!wire.includes('anon4242'), `no anon id in a !gotti frame: ${wire}`);
        assert.strictEqual(JSON.parse(wire).username, shown, 'a !gotti shows the label the guest has in that room');
    }

    // 2. A channel sound and a soundboard clip: live, saved and read back, the label is the one nameOf gives.
    const history = (row) => publicRows([{ ...row, timestamp: new Date().toISOString() }])[0].username;
    roomWs.got = []; globalWs.got = [];
    await chatServer.triggerChannelSound(guestWs, guest2, { id: 31, user_id: 5 }, 'honk', []);
    const sound = frames(roomWs).find((f) => f.message_type === 'channel-sound');
    assert.ok(sound, 'the room gets the channel sound');
    assert.strictEqual(sound.channel_user_id, 5, 'the sound frame names its channel room');
    assert.strictEqual(sound.username, shown, 'a live channel sound shows the label nameOf and /ban use');
    assert.strictEqual(sound.anon_id, undefined);
    assert.strictEqual(frames(globalWs).find((f) => f.message_type === 'channel-sound').username, shown, 'Global shows the same label');
    assert.strictEqual(history(saved.find((r) => r.message_type === 'channel-sound')), shown, 'history reads the same label');

    roomWs.got = [];
    await chatServer.processSoundboard(guestWs, guest2, '!sb 1');
    const clip = frames(roomWs).find((f) => f.message_type === 'soundboard');
    assert.ok(clip, 'the room gets the soundboard clip');
    assert.strictEqual(clip.username, shown, 'a live soundboard clip shows the same label');
    const clipRow = saved.find((r) => r.message_type === 'soundboard');
    assert.strictEqual(clipRow.channel_user_id, 5, 'the saved soundboard line names its channel room');
    assert.strictEqual(history(clipRow), shown, 'a soundboard line reads the same label after a reload');
    assert.strictEqual(chatServer.findClientByAnonId(sound.username, 31), guest2, '/ban with the label a sound showed finds the guest');

    // 4. /timeout and /unban: a guest label never names an account that took the same name.
    const effects = [];
    ctx.effects.ban = async (row) => { effects.push(row); };
    chatServer.canModerate = async () => true;
    chatServer.logChatModeration = async () => {};
    references.one = async (name) => ({ id: 77, username: name, subject_id: 'squatter' });
    const modWs = sock(), mod = { user: { id: 1, role: 'admin' }, streamId: 31, channelUserId: 5 };
    await chatServer._handleModAction(modWs, mod, 'timeout', `${shown} 60`);
    await chatServer._handleModAction(modWs, mod, 'unban', shown);
    assert.deepStrictEqual(effects.filter((e) => e.user_id === 77), [], 'no account is timed out or unbanned by a guest label');
    assert.ok(frames(modWs).every((f) => /No verified target/.test(f.message)), 'the moderator hears nobody was found');
    await chatServer._handleModAction(modWs, mod, 'timeout', 'alice 60');
    assert.strictEqual(effects.filter((e) => e.user_id === 77).length, 1, 'an account name still times out its account');
    chatServer.clients.clear();

    // 3. A call shows a guest by a label for that call, never its anon id or anything that links it to chat.
    const peer = (channelId) => CallServer.prototype._buildParticipantInfo.call({}, 'p1', { user: null, anonId: 'anon4242', channelId, ip: '203.0.113.9' });
    const inCall = peer('public');
    assert.strictEqual(inCall.anonId, null, 'no anon id to the participants');
    assert.ok(labels.isLabel(inCall.displayName), `a guest label in the call, got ${inCall.displayName}`);
    assert.ok(!JSON.stringify(inCall).includes('anon4242'));
    assert.notStrictEqual(peer('other').displayName, inCall.displayName, 'another call, another label');
    assert.notStrictEqual(inCall.displayName, shown, 'the call label is not the chat label');
    delete process.env.CHAT_GUEST_LABELS;
    assert.strictEqual(peer('public').anonId, 'anon4242', 'off: calls are as before');
    assert.strictEqual(peer('public').displayName, 'anon4242');

    console.log('guest labels: OK');
    process.exit(0); // the chat server module keeps a timer: without this the run waits until it is killed
})().catch((err) => { console.error(err); process.exit(1); });
