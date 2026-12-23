'use strict';
// Plan 139, the next slice of guest labels (guest-labels.js, CHAT_GUEST_LABELS, off unless set): what a guest's chat
// line sends on beyond the room carries the label it shows in that room, never its anon number.
//   - Live's chat-message effect: no anon_id, the label as the name;
//   - the PowerChat overlay (another service): the chatter id is the label;
//   - TTS: the speaker key (the tts-audio frame's sender_key, the per-chatter voice) is `anon:<label>`, the same key a
//     guest's page builds from its own auth frame to skip its own line;
//   - Live's presence snapshot keeps the anon id for moderation and adds the label people see;
//   - a speech or sound queued while labels were off (the queue outlives a restart) plays under the label;
//   - an admin's voice set under a guest's anon id still speaks with labels on (the anon id stays server side).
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

// The real TTS queue from here on, with a test voice: what plays, in which voice, and what the room and the robot get.
const clip = { audio: Buffer.from('a test clip').toString('base64'), mimeType: 'audio/mpeg', engine: 'test', voiceName: 'test', voiceId: 'test' };
async function withRealTts(voices, fn) {
    const tts = require('../server/chat/tts-engine');
    const real = { synthesize: tts.synthesize, synthesizeUserVoice: tts.synthesizeUserVoice, synthesizeWithOverride: tts.synthesizeWithOverride };
    const realRobot = h.ctx.effects.robotSpeech;
    const robot = [];
    Object.assign(tts, voices);
    h.ctx.effects.robotSpeech = async (owner, frame) => { robot.push(frame); return null; };
    delete h.chatServer.synthesizeAndBroadcastTTS;
    try { return await fn(tts, robot); } finally {
        Object.assign(tts, real);
        h.ctx.effects.robotSpeech = realRobot;
        h.chatServer.synthesizeAndBroadcastTTS = async (...args) => { spoken.push(args); };
        delete process.env.CHAT_GUEST_LABELS;
    }
}

t('a line queued before labels were on plays with the label: no anon number to the room or the robot', async () => {
    const run = Date.now().toString(36);   // the queue's rows and their message keys are this run's own
    const line = `queued before ${run}`;
    let release;
    const gate = new Promise((r) => { release = r; });
    // A clip still being made holds the room's queue, so the guest's line waits behind it.
    const held = async (text) => { if (text === 'first in line') await gate; return clip; };
    await withRealTts({ synthesize: held, synthesizeUserVoice: held }, async (tts, robot) => {
        const labels = require('../server/chat/guest-labels');
        const guest = await h.ws({ ip: '198.51.100.73', stream });
        guest.sendJson({ type: 'join', streamId: stream, anonId: null });
        const auth = await guest.next((m) => m.type === 'auth');
        assert.match(auth.username, /^anon\d+$/, 'labels are off when the line is queued');
        const first = await h.chatServer.synthesizeAndBroadcastTTS(stream, 'relayowner', 'first in line', null, null, 'user:relayowner', null, `m-first-${run}`);
        assert.ok(first && first.queued, `the first clip is queued: ${JSON.stringify(first)}`);
        guest.sendJson({ type: 'chat', message: line });
        await guest.next((m) => m.type === 'chat' && m.message === line);
        const row = await h.db.get("SELECT identity_key, state FROM audio_requests WHERE label = ?", [line]);
        assert.deepStrictEqual([row.identity_key, row.state], [`anon:${auth.username}`, 'queued'], 'queued by the release with labels off');
        // The queue keeps the line (it survives a restart); Chat comes back with labels on before it plays.
        process.env.CHAT_GUEST_LABELS = '1';
        release();
        const frame = await guest.next((m) => m.type === 'tts-audio' && m.message === line);
        const client = [...h.chatServer.clients.values()].find((c) => c.anonId === auth.username);
        assert.strictEqual(frame.sender_key, labels.speakerKeyOf(client), 'the key the guest has now, its label');
        assert.ok(!/anon\d/.test(JSON.stringify({ ...frame, audio: '' })), `no anon number in the room's frame: ${frame.sender_key}`);
        await h.settle(guest);
        const toRobot = robot.find((f) => f.message === line);
        assert.ok(toRobot, 'the clip went to the robot');
        assert.ok(!/anon\d/.test(`${toRobot.username}|${toRobot.sender_key}`), `no anon number to the robot: ${toRobot.username}, ${toRobot.sender_key}`);
        assert.strictEqual(toRobot.username, labels.nameOf(client));
        // A !sound or soundboard clip queued the same way plays under the label too; a relay's clip is untouched.
        const sound = await h.chatServer._relabelQueuedGuest({ identity_key: `anon:${auth.username}`, stream_id: stream, channel_user_id: null }, { username: auth.username, title: '!airhorn' });
        assert.deepStrictEqual(sound, { username: labels.nameOf(client), title: '!airhorn' });
        const relayed = { username: 'twitchfan', title: '!airhorn' };
        assert.strictEqual(await h.chatServer._relabelQueuedGuest({ identity_key: 'relay:twitchfan', stream_id: stream }, relayed), relayed);
        guest.close();
    });
});

t("an admin's voice for a guest, set under its anon id, still speaks with labels on", async () => {
    const run = Date.now().toString(36);
    const used = [];
    await withRealTts({
        synthesizeWithOverride: async (text, ov) => { used.push(['admin', ov.voice, ov.pitch]); return clip; },
        synthesizeUserVoice: async (text, key) => { used.push(['auto', key]); return clip; },
        synthesize: async (text, voiceId) => { used.push(['default', voiceId]); return clip; },
    }, async (tts) => {
        process.env.CHAT_GUEST_LABELS = '1';
        const guest = await h.ws({ ip: '198.51.100.74', stream });
        guest.sendJson({ type: 'join', streamId: stream, anonId: null });
        const auth = await guest.next((m) => m.type === 'auth');
        const client = [...h.chatServer.clients.values()].find((c) => c.ip === '198.51.100.74' && !c.user);
        await h.db.deleteTtsVoiceOverride(`anon:${auth.username}`);
        await h.db.setTtsVoiceOverride(`anon:${client.anonId}`, tts.clampVoiceParams({ voice: 'en+f3', pitch: 99, speed: 200 }), 1);
        const said = `my admin voice ${run}`;
        guest.sendJson({ type: 'chat', message: said });
        const frame = await guest.next((m) => m.type === 'tts-audio' && m.message === said);
        assert.deepStrictEqual(used, [['admin', 'en+f3', 99]], "the admin's voice, as with labels off");
        assert.strictEqual(frame.sender_key, `anon:${auth.username}`, 'the room still gets only the label');
        const row = await h.db.get('SELECT payload FROM audio_requests WHERE label = ?', [said]);
        assert.strictEqual(JSON.parse(row.payload).overrideKey, `anon:${client.anonId}`, 'the anon id stays in the queue, server side');
        // A voice set today under the label (what Live's panel sees with labels on) is the one that wins.
        await h.db.setTtsVoiceOverride(`anon:${auth.username}`, tts.clampVoiceParams({ voice: 'en+m7', pitch: 5, speed: 130 }), 1);
        used.length = 0;
        const again = `my label voice ${run}`;
        guest.sendJson({ type: 'chat', message: again });
        await guest.next((m) => m.type === 'tts-audio' && m.message === again);
        assert.deepStrictEqual(used, [['admin', 'en+m7', 5]]);
        await h.db.deleteTtsVoiceOverride(`anon:${auth.username}`);
        await h.db.deleteTtsVoiceOverride(`anon:${client.anonId}`);
        guest.close();
    });
});

t.run(async () => { delete process.env.CHAT_GUEST_LABELS; if (h) await h.close(); });
