'use strict';
// Plan 139, the next slice of guest labels (guest-labels.js, CHAT_GUEST_LABELS, off unless set): what a guest's chat
// line sends on beyond the room carries the label it shows in that room, never its anon number.
//   - Live's chat-message effect: no anon_id, the label as the name;
//   - the PowerChat overlay (another service): the chatter id is the label;
//   - TTS: the speaker key (the tts-audio frame's sender_key, the per-chatter voice) is `anon:<label>`, the same key a
//     guest's page builds from its own auth frame to skip its own line;
//   - Live's presence snapshot keeps the anon id for moderation and adds the label people see.
// Off, all of it is as before.
//   node test/guest-labels-relays.test.js
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');
const t = suite('guest labels beyond the room');
let h, stream;
const sent = [], spoken = [];

async function guestSays(ip, text) {
    const guest = await h.ws({ ip, stream });
    guest.sendJson({ type: 'join', streamId: stream, anonId: null });
    const auth = await guest.next((m) => m.type === 'auth');
    guest.sendJson({ type: 'chat', message: text });
    await guest.next((m) => m.type === 'chat' && m.message === text);
    await h.settle(guest);
    const body = sent.find((b) => b.message === text);
    const tts = spoken.find((a) => a[2] === text);
    assert.ok(body, 'the line went to Live');
    assert.ok(tts, 'the line was spoken');
    return { guest, auth, body, speakerKey: tts[5] };
}

t('boot', async () => {
    delete process.env.CHAT_GUEST_LABELS;
    process.env.CHAT_GUEST_LABEL_KEY = 'r'.repeat(40);
    h = await boot();
    const owner = h.addUser('relayowner', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(owner.id));
    const channel = h.addChannel(owner.id);
    stream = h.addStream(owner.id, channel);
    await h.ctx.sync();
    h.chatServer.DEFAULT_RATE_LIMIT_MS = 0;
    h.ctx.effects.chatMessage = async (b) => { sent.push(b); return {}; };
    h.chatServer.synthesizeAndBroadcastTTS = async (...args) => { spoken.push(args); };
});

t('off: Live, PowerChat and TTS get the anon id as before', async () => {
    const { guest, auth, body, speakerKey } = await guestSays('198.51.100.71', 'labels off');
    assert.match(auth.username, /^anon\d+$/);
    assert.strictEqual(body.anon_id, auth.username);
    assert.strictEqual(body.username, auth.username);
    assert.ok(body.powerchat, 'a channel chat goes to the PowerChat relay');
    assert.strictEqual(body.powerchat_chat.externalChatterId, `a${auth.username}`);
    assert.strictEqual(speakerKey, `anon:${auth.username}`);
    const snap = await require('../server/chat/presence').snapshot(h.chatServer);
    const me = snap.anons.find((a) => a.anon_id === auth.username);
    assert.ok(me && !('label' in me), 'no label in the presence snapshot while labels are off');
    guest.close();
});

t('on: the label goes to Live, PowerChat and TTS, the anon number nowhere', async () => {
    process.env.CHAT_GUEST_LABELS = '1';
    const labels = require('../server/chat/guest-labels');
    const { guest, auth, body, speakerKey } = await guestSays('198.51.100.72', 'labels on');
    assert.ok(labels.isLabel(auth.username), `the guest is its label, got ${auth.username}`);
    assert.strictEqual(body.anon_id, null, 'Live gets no anon id');
    assert.strictEqual(body.username, auth.username, 'Live gets the label');
    assert.strictEqual(body.powerchat_chat.chatterName, auth.username);
    assert.strictEqual(body.powerchat_chat.externalChatterId, `a${auth.username}`, 'PowerChat knows the guest by its label');
    assert.ok(!/anon\d/.test(JSON.stringify(body)), `no anon number in what Live gets: ${JSON.stringify(body)}`);
    assert.strictEqual(speakerKey, `anon:${auth.username}`, "the speaker key is the one the guest's page builds from its auth frame");

    // Live's moderation still finds the guest by its anon id, and now by the label people see too.
    const snap = await require('../server/chat/presence').snapshot(h.chatServer);
    const me = snap.anons.find((a) => a.label === auth.username);
    assert.ok(me && /^anon\d+$/.test(me.anon_id), 'the presence snapshot pairs the label with the anon id');

    // Sounds and soundboard clips use the same key; an account keeps its login.
    const client = [...h.chatServer.clients.values()].find((c) => c.anonId === me.anon_id);
    assert.strictEqual(labels.speakerKeyOf(client), speakerKey);
    assert.strictEqual(labels.speakerKeyOf({ user: { username: 'alice' } }), 'user:alice');
    guest.close();
    delete process.env.CHAT_GUEST_LABELS;
});

t.run(async () => { delete process.env.CHAT_GUEST_LABELS; if (h) await h.close(); });
