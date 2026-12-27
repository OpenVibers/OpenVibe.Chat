'use strict';
/**
 * The channel's chat TTS on its robot's speaker (12-02, the owner: "i also plugged in a usb speaker. make it so tts gets
 * read outloud off that … the speech should come from openvibe.live site since users equip their voices"): each TTS
 * clip, as it plays to the room, also goes to Live (/internal/chat-effects/robot-speech), which sends it to the robot
 * the channel is bound to. A channel Live says no for is not asked again for a while. A channel's !sound plays there as
 * well, with its speed and pitch (12-03, the owner: "I don't think sound commands work on the robot").
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('robot-speech');
let h, tts, streamer, channelId, streamId, listener;

const clip = Buffer.from('RIFF....WAVEfmt fake clip').toString('base64');
const speeches = () => h.live.effects.filter((e) => e.name === 'robot-speech');
async function until(fn, ms = 4000) {
    const end = Date.now() + ms;
    for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('condition not met in time'); await h.sleep(25); }
}

t('boot', async () => {
    h = await boot();
    tts = require('../server/chat/tts-engine');
    const fake = async (text) => ({ audio: clip, mimeType: 'audio/mpeg', engine: 'test', voiceName: 'test', voiceId: 'test', text });
    tts.synthesize = fake;
    tts.synthesizeUserVoice = fake;
    streamer = h.addUser('streamer', { role: 'streamer' });
    const listenerUser = h.addUser('listener');
    channelId = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channelId);
    await h.ctx.sync();
    listener = await h.ws({ ip: '198.51.100.91', token: listenerUser.token, stream: streamId });
    listener.sendJson({ type: 'join', streamId, token: listenerUser.token });
    await listener.next((m) => m.type === 'auth');
});

t('a TTS clip goes to the channel\'s robot as it plays, in the voice it was made in', async () => {
    h.live.robotSpeech = () => ({ ok: true, result: 'sent' });
    await h.chatServer.synthesizeAndBroadcastTTS(streamId, 'maticus', 'hello robot', null, null, 'user:maticus', null, 'm-1');
    const heard = await listener.next((m) => m.type === 'tts-audio' && m.message === 'hello robot');
    const sent = await until(() => speeches().at(-1));
    assert.deepStrictEqual(sent.body, { streamer_user_id: streamer.id, audio: clip, mime: 'audio/mpeg', text: 'hello robot', username: 'maticus', tts_key: 'm-1' });
    assert.strictEqual(sent.body.audio, heard.audio, 'the same clip the room hears');
});

t('a line the room reads with its device voice (the allowance is spent) still sounds on the robot, in the local voice', async () => {
    // The robot has no device voice: it gets the voice's local stand-in, made with no paying subject (no Exchange ask).
    const asked = [];
    tts.synthesize = async (text, voice, username, max, payer) => { asked.push({ text, voice, payer }); return { audio: clip, mimeType: 'audio/wav', engine: 'espeak-ng', voiceId: voice, fallback: true }; };
    const ctx = require('../server/live-context');
    const real = ctx.effects.robotSpeech;
    let got;
    const first = new Promise((resolve) => { got = resolve; });
    ctx.effects.robotSpeech = (owner, frame) => { got({ owner, frame }); return Promise.resolve({ ok: true, result: 'sent' }); };
    try {
        await h.chatServer._broadcastTtsPayload(streamId, null, { type: 'tts-audio', username: 'maticus', message: 'spent line', audio: null, mimeType: null,
            engine: 'browser', voiceId: 'voice_vegas', code: 'ai.allowance_spent', ttsKey: 'm-spent' });
        const { owner, frame } = await first;
        assert.strictEqual(owner, streamer.id);
        assert.strictEqual(frame.audio, clip, 'the robot gets a sound, not a device-voice instruction it cannot read');
        assert.strictEqual(frame.mimeType, 'audio/wav');
        assert.strictEqual(frame.message, 'spent line');
        assert.deepStrictEqual(asked, [{ text: 'spent line', voice: 'voice_vegas', payer: undefined }], 'made locally, nobody billed');
    } finally { ctx.effects.robotSpeech = real; }
});

t('a Mod\'s skip of the clip playing stops it on the robot too', async () => {
    const aq = require('../server/chat/audio-queue');
    let release;
    const gate = new Promise((r) => { release = r; });
    const slow = async (text) => { if (text === 'long line') await gate; return { audio: clip, mimeType: 'audio/mpeg', engine: 'test', voiceName: 'test', voiceId: 'test', text }; };
    tts.synthesize = slow;
    tts.synthesizeUserVoice = slow;
    const n = speeches().length;
    const queued = h.chatServer.synthesizeAndBroadcastTTS(streamId, 'maticus', 'long line', null, null, 'user:maticus', null, 'm-skip');
    release();
    await queued;
    await listener.next((m) => m.type === 'tts-audio' && m.message === 'long line');
    const skipped = await aq.skip(aq.roomKey({ streamId, channelUserId: null }), { actor: 'user:streamer' });
    assert.ok(skipped, 'the clip playing was skipped');
    const stop = await until(() => speeches().slice(n).find((e) => e.body.skip === true));
    assert.deepStrictEqual(stop.body, { streamer_user_id: streamer.id, skip: true });
});

t('a channel\'s !sound plays on the robot too, as the room hears it, named by its command', async () => {
    h.live.robotSpeech = () => ({ ok: true, result: 'sent' });
    const n = speeches().length;
    await h.chatServer._broadcastTtsPayload(streamId, null, { type: 'soundboard-audio', username: 'maticus', title: '!airhorn', audio: clip, mimeType: 'audio/mpeg', speed: 1, pitchShift: 0, source: 'channel-sound' });
    const sent = await until(() => speeches().slice(n)[0]);
    assert.deepStrictEqual(sent.body, { streamer_user_id: streamer.id, audio: clip, mime: 'audio/mpeg', text: '!airhorn', username: 'maticus', tts_key: null });
    // Its speed and pitch (pitchShift 100 = an octave up) are made into the clip the robot gets.
    const asked = [];
    const real = tts.adjustAudio;
    tts.adjustAudio = async (r, opts) => { asked.push(opts); return { ...r, audio: 'c2xvd2Vy' }; };
    try {
        await h.chatServer._broadcastTtsPayload(streamId, null, { type: 'soundboard-audio', username: 'bob', title: '!airhorn', audio: clip, mimeType: 'audio/mpeg', speed: 0.5, pitchShift: 100, source: 'channel-sound' });
        const slowed = await until(() => speeches().slice(n + 1)[0]);
        assert.deepStrictEqual(asked, [{ rate: 0.5, semitones: 12 }]);
        assert.strictEqual(slowed.body.audio, 'c2xvd2Vy');
    } finally { tts.adjustAudio = real; }
});

t('a Mod\'s skip of a sound stops it on the robot too', async () => {
    const n = speeches().length;
    await h.chatServer._broadcastTtsPayload(streamId, null, { type: 'audio-skip', kind: 'channel-sound' });
    const stop = await until(() => speeches().slice(n).find((e) => e.body.skip === true));
    assert.deepStrictEqual(stop.body, { streamer_user_id: streamer.id, skip: true });
});

t('a channel Live says no for (no robot, no speaker) is not asked again for a while', async () => {
    h.live.robotSpeech = () => ({ ok: false, reason: 'no_robot' });
    const n = speeches().length;
    await h.chatServer.synthesizeAndBroadcastTTS(streamId, 'maticus', 'second line', null, null, 'user:maticus', null, 'm-2');
    await listener.next((m) => m.type === 'tts-audio' && m.message === 'second line', 4000);
    await until(() => speeches().length === n + 1);
    await h.chatServer.synthesizeAndBroadcastTTS(streamId, 'maticus', 'third line', null, null, 'user:maticus', null, 'm-3');
    await listener.next((m) => m.type === 'tts-audio' && m.message === 'third line', 4000);
    await h.sleep(150);
    assert.strictEqual(speeches().length, n + 1, 'the third clip stays here');
});

t.run(async () => {
    try { listener.close(); } catch { /* */ }
    if (h) await h.close();
});
