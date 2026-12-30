'use strict';
/**
 * Every voice can be heard before it is picked (server/chat/voice-samples.js; the owner, 2026-12-28: "the voice
 * inventory sucks and i cant equip the original free espeak type voices"):
 *   - GET /api/tts/voices/:id/sample: a server voice's sample is made once for twenty asks at once, then kept a week by
 *     browsers (ETag, 304); an id outside the catalogue (or one person's voice) is 404;
 *   - a cloud voice asks AI once, on Chat's own account; when that fails it is not asked again within a day, and the
 *     next day's sample is kept in Media;
 *   - the reads answer our own sites without credentials, and refuse a foreign one;
 *   - GET /api/tts/voices says free, sample, kind and sound, and `free` is exactly every voice our server speaks but
 *     the six an achievement earns; the two voices that are one person's are not listed;
 *   - a renamed or unknown worn voice is read by Gary, and the journal says so once.
 * espeak, AI and Media are stand-ins.
 *   node test/tts-voice-samples.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

// espeak: each run writes a small WAV after a moment and records the line it was given; ffmpeg is missing.
const espeakRuns = [];
const realExecFile = cp.execFile;
const realExecFileSync = cp.execFileSync;
cp.execFileSync = (bin, ...rest) => (/^espeak/.test(bin) ? 'eSpeak NG text-to-speech: 1.51\n' : realExecFileSync(bin, ...rest));
cp.execFile = (bin, args, opts, cb) => {
    if (bin === 'ffmpeg') { setImmediate(() => cb(new Error('no ffmpeg in this test'))); return { stdin: { on() {}, end() {} } }; }
    if (!/^espeak/.test(bin)) return realExecFile(bin, args, opts, cb);
    const run = { args, text: '' };
    espeakRuns.push(run);
    setTimeout(() => { fs.writeFileSync(args[args.indexOf('-w') + 1], Buffer.from(`RIFF wav of ${args[args.indexOf('-v') + 1]}`)); cb(null); }, 30);
    return { stdin: { on() {}, end(t) { run.text = String(t); } } };
};

// AI's speech endpoint (the only fetch intercepted); everything else is the real fetch the helpers use.
const realFetch = globalThis.fetch;
const aiCalls = [];
let aiAnswers = 503;
globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith('/v1/audio/speech')) return realFetch(url, init);
    aiCalls.push(JSON.parse(init.body));
    if (aiAnswers !== 200) return { ok: false, status: aiAnswers, headers: { get: () => null }, json: async () => ({ error: { code: 'provider.unavailable' } }) };
    return { ok: true, status: 200, headers: { get: (k) => (k === 'content-type' ? 'audio/mpeg' : null) }, arrayBuffer: async () => new TextEncoder().encode('mp3 of a cloud voice').buffer };
};

const warnings = [];
console.warn = (m) => { warnings.push(String(m)); };

const { boot, suite } = require('./helpers');
const t = suite('tts voice samples');
let h; let tts; let samples;
const uploads = [];

t('boot', async () => {
    h = await boot({ env: { DATA_DIR: path.join(require('os').tmpdir(), `ov-chat-samples-${process.pid}`) } });
    require('../server/ai/client')._setTokens({ getToken: async () => 'test-token' });
    require('../server/media/client')._setClient({ upload: async (buf, o) => { uploads.push({ bytes: buf.toString(), ...o }); return { id: 'obj_sample', public_url: 'https://openvibe.media/o/obj_sample.mp3' }; } });
    tts = require('../server/chat/tts-engine');
    samples = require('../server/chat/voice-samples');
});

t('a server voice is rendered once for twenty asks at once, then kept', async () => {
    const before = espeakRuns.length;
    const all = await Promise.all(Array.from({ length: 20 }, () => h.http('GET', '/api/tts/voices/gary/sample')));
    for (const r of all) assert.strictEqual(r.status, 200, `${r.status} ${r.text}`);
    const made = espeakRuns.slice(before);
    assert.strictEqual(made.length, 1, 'espeak ran once');
    assert.strictEqual(made[0].text.trim(), 'Hey, I am Gary. This is how I read your messages.');
    assert.match(all[0].text, /wav of en/);
    assert.strictEqual(all[0].headers.get('cache-control'), 'public, max-age=604800');
    const etag = all[0].headers.get('etag');
    assert.ok(etag && etag.startsWith('"gary-'), `the definition's hash names it: ${etag}`);
    const again = await h.http('GET', '/api/tts/voices/gary/sample', { headers: { 'if-none-match': etag } });
    assert.strictEqual(again.status, 304);
    assert.strictEqual(espeakRuns.length, before + 1, 'kept: never rendered again');
    assert.ok(fs.readdirSync(samples.dir()).some((n) => n === `${samples.stem('gary')}.wav`), 'kept under DATA_DIR');
});

t('the French, German, Russian and Japanese voices speak their own language; a voice_* one is rendered with espeak', async () => {
    assert.match(samples.lineFor('french'), /^Salut, je suis LeBaguette/);
    assert.match(samples.lineFor('german'), /^Hallo, ich bin /);
    assert.match(samples.lineFor('russian'), /^Привет, я ComradeBot/);
    assert.match(samples.lineFor('japanese'), /SenpaiNotice/);
    assert.strictEqual((await h.http('GET', '/api/tts/voices/voice_deep/sample')).status, 200);
});

t('an id outside the catalogue, or one person\'s voice, is 404', async () => {
    for (const id of ['nope', '__proto__', 'constructor', 'voice_vegas', 'voice_twofat']) {
        const r = await h.http('GET', `/api/tts/voices/${id}/sample`);
        assert.strictEqual(r.status, 404, `${id}: ${r.status}`);
        assert.match(r.headers.get('cache-control'), /max-age=\d+/);
    }
});

t('a cloud voice asks AI once on Chat\'s own account, not again within a day after a failure, then keeps it in Media', async () => {
    aiAnswers = 503;
    const first = await Promise.all([1, 2, 3].map(() => h.http('GET', '/api/tts/voices/gc_wave_daddy/sample')));
    for (const r of first) assert.strictEqual(r.status, 404);
    assert.strictEqual(first[0].headers.get('cache-control'), 'public, max-age=60', 'a short 404 until it exists');
    assert.strictEqual(aiCalls.length, 1, 'AI was asked once');
    assert.strictEqual(aiCalls[0].voice, 'gc_wave_daddy');
    assert.strictEqual(aiCalls[0].on_behalf_of, undefined, 'never on a person\'s share');
    assert.strictEqual(aiCalls[0].input, 'Hey, I am WaveDaddy. This is how I read your messages.');
    aiAnswers = 200;
    assert.strictEqual((await h.http('GET', '/api/tts/voices/gc_wave_daddy/sample')).status, 404);
    assert.strictEqual(aiCalls.length, 1, 'not asked again the same day, even though AI would answer now');
    // A day later it is tried again, answers, and the sample is Media's for good.
    const tried = path.join(samples.dir(), `${samples.stem('gc_wave_daddy')}.tried`);
    const yesterday = new Date(Date.now() - 25 * 60 * 60 * 1000);
    fs.utimesSync(tried, yesterday, yesterday);
    const r = await realFetch(`${h.base}/api/tts/voices/gc_wave_daddy/sample`, { redirect: 'manual' });
    assert.strictEqual(r.status, 302);
    assert.strictEqual(r.headers.get('location'), 'https://openvibe.media/o/obj_sample.mp3');
    assert.strictEqual(aiCalls.length, 2);
    assert.deepStrictEqual(uploads.map((u) => [u.bytes, u.mimeType]), [['mp3 of a cloud voice', 'audio/mpeg']]);
    await realFetch(`${h.base}/api/tts/voices/gc_wave_daddy/sample`, { redirect: 'manual' });
    assert.strictEqual(aiCalls.length, 2, 'kept: AI is not asked again');
});

t('our own sites read the list and the samples without credentials; a foreign site is refused', async () => {
    for (const p of ['/api/tts/voices', '/api/tts/voices/gary/sample']) {
        const r = await h.http('GET', p, { headers: { origin: 'https://openvibe.actor' } });
        assert.strictEqual(r.status, 200, `${p}: ${r.status}`);
        assert.strictEqual(r.headers.get('access-control-allow-origin'), 'https://openvibe.actor');
        assert.strictEqual(r.headers.get('access-control-allow-credentials'), null);
        const foreign = await h.http('GET', p, { headers: { origin: 'https://a-fan-site.example' } });
        assert.strictEqual(foreign.status, 403, `${p} from a foreign site: ${foreign.status}`);
    }
});

t('the list says free, sample, kind and sound; free is exactly the rule', async () => {
    const r = await h.http('GET', '/api/tts/voices');
    assert.strictEqual(r.status, 200);
    const list = r.body.voices;
    const C = tts.VOICE_CATALOG;
    const earned = ['chatterbox', 'warlord', 'degenking', 'fisherman', 'vs_mine_dwarf_lord', 'coinlord'];
    const expected = Object.keys(C).filter((id) => (C[id].engine === 'espeak-ng' || C[id].engine === 'browser') && !earned.includes(id)).sort();
    assert.strictEqual(expected.length, 38);
    assert.deepStrictEqual(list.filter((v) => v.free === true).map((v) => v.id).sort(), expected);
    for (const id of earned) assert.strictEqual(list.find((v) => v.id === id).free, false, `${id} is earned`);
    assert.ok(!list.some((v) => v.id === 'voice_vegas' || v.id === 'voice_twofat'), 'one person\'s voice is listed to nobody else');
    assert.ok(list.filter((v) => /^(gc|pl|gm)_/.test(v.id)).every((v) => v.free === false), 'cloud voices stay things to have');
    const by = Object.fromEntries(list.map((v) => [v.id, v]));
    assert.deepStrictEqual([by.gary.sample, by.gc_wave_daddy.sample, by.brenda.sample], [true, true, false]);
    assert.deepStrictEqual([by.gary.kind, by.voice_deep.kind, by.gc_wave_daddy.kind, by.pl_ruth_neural.kind], ['server', 'server', 'google', 'amazon']);
    assert.strictEqual(by.bigchungus.sound, 'Very deep, slow, man, robot voice');
    assert.strictEqual(by.britbong.sound, 'Man, British, robot voice');
    assert.strictEqual(by.gc_lady_london.sound, 'Plain, woman, British');
    for (const v of list) assert.ok(typeof v.sound === 'string' && v.sound.length > 0 && v.sound.length < 60, `${v.id}: ${v.sound}`);
});

t('a renamed or unknown worn voice is read by Gary, and the journal says it once', async () => {
    const before = espeakRuns.length;
    const a = await tts.synthesize('hello there', 'gary_classic');
    const b = await tts.synthesize('hello again', 'gary_classic');
    assert.ok(a && b && a.audio && b.audio, 'never silent');
    const gary = tts.VOICE_CATALOG.gary.params;
    for (const run of espeakRuns.slice(before)) {
        assert.deepStrictEqual([run.args[run.args.indexOf('-v') + 1], run.args[run.args.indexOf('-p') + 1], run.args[run.args.indexOf('-s') + 1]], [gary.voice, String(gary.pitch), String(gary.speed)]);
    }
    assert.strictEqual(a.voiceId, 'gary');
    assert.strictEqual(warnings.filter((w) => w.includes('gary_classic')).length, 1, 'said once');
});

t.run(async () => { await h.shutdown(); });
