'use strict';
/**
 * The channel's chat TTS on its robot's speaker (12-02, the owner: "i also plugged in a usb speaker. make it so tts gets
 * read outloud off that … the speech should come from openvibe.live site since users equip their voices"): each TTS
 * clip, as it plays to the room, also goes to Live (/internal/chat-effects/robot-speech), which sends it to the robot
 * the channel is bound to. A channel Live says no for is not asked again for a while; sound clips are not speech.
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
