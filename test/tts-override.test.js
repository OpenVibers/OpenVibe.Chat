'use strict';
/**
 * An admin's voice for a person (12-02, the owner: "the admin feature for changing voices needs to be more customizable
 * and work properly"; Maticus "was trying to change his voice and slow it down, but it's obviously not working"):
 *   - it wins over the voice the person equipped (it applied only to chatters without one);
 *   - it can be any catalog voice, with a tempo and a pitch on top; the bounds hold;
 *   - the editor's data names every catalog voice; a neutral clip passes through untouched.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('tts-override');
let h, tts, streamer, channelId, streamId, listener;

t('boot', async () => {
    h = await boot();
    tts = require('../server/chat/tts-engine');
    streamer = h.addUser('streamer', { role: 'streamer' });
    const listenerUser = h.addUser('listener');
    channelId = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channelId);
    await h.ctx.sync();
    listener = await h.ws({ ip: '198.51.100.93', token: listenerUser.token, stream: streamId });
    listener.sendJson({ type: 'join', streamId, token: listenerUser.token });
    await listener.next((m) => m.type === 'auth');
});

t('the bounds: a catalog voice or none, a tempo from half to double, a pitch an octave either way', () => {
    const p = tts.clampVoiceParams({ voice: 'en+f3', pitch: 120, speed: 30, voice_id: 'gc_wave_daddy', rate: 0.42, semitones: 30 });
    assert.deepStrictEqual([p.voice, p.pitch, p.speed, p.voice_id, p.rate, p.semitones], ['en+f3', 99, 80, 'gc_wave_daddy', 0.5, 12]);
    assert.strictEqual(tts.clampVoiceParams({ voice_id: 'made_up' }).voice_id, null, 'only a voice the catalog has');
    assert.strictEqual(tts.clampVoiceParams({}).rate, 1);
    assert.ok(tts.voiceCatalogList().some((v) => v.id === 'gc_wave_daddy' && v.name && v.engine === 'google-cloud'), 'the editor lists every catalog voice');
});

t('markdown is read as words, never as asterisks (12-02: Little_Buddy\'s *italic* was read out mark by mark)', () => {
    const s = tts.stripMarkdown;
    assert.strictEqual(s('*I’m* the one who gets roasted first'), 'I’m the one who gets roasted first');
    assert.strictEqual(s('*(And hey, no mode without a proper *Bauhaus* playlist.)*'), '(And hey, no mode without a proper Bauhaus playlist.)');
    assert.strictEqual(s('**bold**, __also__, _it_, ~~gone~~ and `code`'), 'bold, also, it, gone and code');
    assert.strictEqual(s('snake_case_name and 5*3 = 15, a * b'), 'snake_case_name and 5*3 = 15, a * b', 'a lone mark inside words stays');
    assert.strictEqual(tts.sanitize('**loud** words', 200, null), 'loud words', 'the TTS text is cleaned before it speaks');
});

t('a neutral clip comes back as it was (no ffmpeg run)', async () => {
    const clip = { audio: Buffer.from('mp3').toString('base64'), mimeType: 'audio/mpeg' };
    assert.strictEqual(await tts.adjustAudio(clip, { rate: 1, semitones: 0 }), clip);
});

t('the admin\'s voice wins over the one the person equipped', async () => {
    await h.db.setTtsVoiceOverride('user:maticus', tts.clampVoiceParams({ voice: 'en', voice_id: 'grandpa', rate: 0.7, semitones: -2 }), streamer.id);
    const used = [];
    const realOverride = tts.synthesizeWithOverride;
    const realSynth = tts.synthesize;
    tts.synthesizeWithOverride = async (text, ov) => { used.push(['override', ov.voice_id, ov.rate, ov.semitones]); return { audio: Buffer.from('x').toString('base64'), mimeType: 'audio/mpeg', engine: 'test', voiceName: 'o', voiceId: 'o' }; };
    tts.synthesize = async (text, voiceId) => { used.push(['equipped', voiceId]); return { audio: Buffer.from('y').toString('base64'), mimeType: 'audio/mpeg', engine: 'test', voiceName: 'e', voiceId }; };
    try {
        await h.chatServer.synthesizeAndBroadcastTTS(streamId, 'Maticus', 'slow me down', { itemId: 'gc_wave_queen' }, null, 'user:maticus', null, 'm-ov-1');
        await listener.next((m) => m.type === 'tts-audio' && m.message === 'slow me down', 4000);
        assert.deepStrictEqual(used, [['override', 'grandpa', 0.7, -2]]);
        used.length = 0;
        await h.chatServer.synthesizeAndBroadcastTTS(streamId, 'someone', 'my own voice', { itemId: 'gc_wave_queen' }, null, 'user:someone', null, 'm-ov-2');
        await listener.next((m) => m.type === 'tts-audio' && m.message === 'my own voice', 4000);
        assert.deepStrictEqual(used, [['equipped', 'gc_wave_queen']], 'nobody else is touched');
    } finally {
        tts.synthesizeWithOverride = realOverride;
        tts.synthesize = realSynth;
    }
});

t.run(async () => {
    try { listener.close(); } catch { /* */ }
    if (h) await h.close();
});
