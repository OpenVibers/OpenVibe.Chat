'use strict';
/**
 * The Google voices' monthly character cap (12-10, the owner's $10 cap on Google Cloud). Chat calls Google Cloud
 * Text-to-Speech itself, outside OpenVibe.AI's spend caps, so it counts characters per provider and UTC month:
 *   - take() reserves a line's characters and says no once the month's cap would be passed; a new month starts at 0;
 *   - a line longer than the cap, a cap of 0 and a count that cannot be written all say no (money fails closed);
 *   - the engine's direct Google path reserves before it calls Google: past the cap the provider host is not called
 *     again (the caller falls back to the free local voice).
 * Google is a stand-in (https.request answers with audio); nothing reaches a provider.
 */
const assert = require('assert');
const https = require('https');
const { EventEmitter } = require('events');
const { boot, suite } = require('./helpers');

const t = suite('tts-monthly-cap');
let meter, h;

t('boot', async () => {
    h = await boot();
    meter = require('../server/chat/tts-meter');
});

t('take() reserves up to the cap, a new month starts again, and used() reads the month', async () => {
    const dec = Date.parse('2026-12-10T12:00:00Z');
    const jan = Date.parse('2027-01-01T00:00:01Z');
    assert.strictEqual(await meter.take('google-cloud', 6, 10, { now: dec }), true);
    assert.strictEqual(await meter.take('google-cloud', 5, 10, { now: dec }), false, '6 + 5 passes 10: refused, nothing added');
    assert.strictEqual(await meter.take('google-cloud', 4, 10, { now: dec }), true, 'exactly the cap is allowed');
    assert.strictEqual(await meter.take('google-cloud', 1, 10, { now: dec }), false);
    assert.deepStrictEqual(await meter.used('google-cloud', { now: dec }), { month: '2026-12', chars: 10 });
    assert.strictEqual(await meter.take('google-cloud', 3, 10, { now: jan }), true, 'January starts at zero');
    assert.deepStrictEqual(await meter.used('google-cloud', { now: jan }), { month: '2027-01', chars: 3 });
    assert.deepStrictEqual(await meter.used('amazon-polly', { now: dec }), { month: '2026-12', chars: 0 }, 'each provider counts on its own');
});

t('a line longer than the cap, a cap of 0, a bad cap and a count that cannot be written all say no', async () => {
    const may = Date.parse('2027-05-02T00:00:00Z');
    assert.strictEqual(await meter.take('google-cloud', 11, 10, { now: may }), false);
    assert.strictEqual(await meter.take('google-cloud', 1, 0, { now: may }), false);
    assert.strictEqual(await meter.take('google-cloud', 1, 'lots', { now: may }), false);
    assert.deepStrictEqual(await meter.used('google-cloud', { now: may }), { month: '2027-05', chars: 0 }, 'none of them counted');
    const broken = { get: async () => { throw new Error('database down'); } };
    const warn = console.warn; console.warn = () => {};
    try { assert.strictEqual(await meter.take('google-cloud', 1, 10, { now: may, d: broken }), false, 'money fails closed'); }
    finally { console.warn = warn; }
    await assert.rejects(() => meter.take('elevenlabs', 1, 10), /unknown provider/);
});

t('the engine: past the cap a Google voice never reaches Google again', async () => {
    const ctx = require('../server/live-context');
    // tts_exchange off: this test measures the direct Google path's monthly meter (the Exchange
    // path binds spend to the chatter instead and never reaches the meter) — batch 7 review.
    const SETTINGS = { tts_enabled: 'true', tts_exchange: 'false', tts_google_api_key: 'test-key', tts_default_voice: 'gary' };
    const realGet = ctx.getSetting;
    ctx.getSetting = (k) => (Object.prototype.hasOwnProperty.call(SETTINGS, k) ? SETTINGS[k] : null);
    const tts = require('../server/chat/tts-engine');
    tts.invalidateSettingsCache();
    // This month's Google count so far, so the cap leaves room for exactly one line of the test.
    const line = 'Ladies and gentlemen';
    const before = (await meter.used('google-cloud')).chars;
    process.env.CHAT_GOOGLE_TTS_MONTHLY_CHARS = String(before + line.length + 5);
    tts.invalidateSettingsCache();
    const calls = [];
    const realRequest = https.request;
    https.request = (url, opts, cb) => {
        calls.push(String(url));
        const req = new EventEmitter();
        req.end = () => {
            const res = new EventEmitter();
            cb(res);
            res.emit('data', JSON.stringify({ audioContent: Buffer.from('mp3').toString('base64') }));
            res.emit('end');
        };
        return req;
    };
    const quiet = [console.warn, console.error]; console.warn = () => {}; console.error = () => {};
    try {
        const first = await tts.synthesize(line, 'voice_vegas', 'josh');
        assert.ok(first && first.engine === 'google-cloud', 'the first line is a Google voice');
        assert.strictEqual(calls.length, 1);
        await tts.synthesize(line, 'voice_vegas', 'josh').catch(() => null);
        assert.strictEqual(calls.length, 1, 'the second line would pass the cap: Google is not called');
        const after = (await meter.used('google-cloud')).chars;
        assert.strictEqual(after - before, line.length, 'only the line that was spoken counted');
    } finally {
        https.request = realRequest; ctx.getSetting = realGet;
        [console.warn, console.error] = quiet;
        delete process.env.CHAT_GOOGLE_TTS_MONTHLY_CHARS;
        tts.invalidateSettingsCache();
    }
});

t.run(async () => { if (h) await h.close(); });
