'use strict';
/**
 * Behind tts_exchange (off by default) cloud voices synthesize through AI's POST /v1/audio/speech
 * instead of the providers directly:
 *   - a Google voice and a Polly voice speak through the fake Exchange with their Chat voice id
 *     unchanged (the one-to-one map), and the same shape as direct synthesis;
 *   - no request reaches a provider host (googleapis.com, amazonaws.com) with the setting on.
 *
 * The network is a stand-in: fetch answers for Exchange, https.request records (and would fail)
 * provider calls. The AI token client is stubbed; nothing reaches AI or the providers.
 */
const assert = require('assert');
const https = require('https');

const ctx = require('../server/live-context');
const SETTINGS = { tts_enabled: 'true', tts_exchange: 'true', tts_default_voice: 'gary' };
ctx.getSetting = (k) => (Object.prototype.hasOwnProperty.call(SETTINGS, k) ? SETTINGS[k] : null);

const aiClient = require('../server/ai/client');
aiClient._setTokens({ getToken: async () => 'test-token' });

const askedFetch = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
    askedFetch.push({ url: String(url), auth: opts && opts.headers && opts.headers.Authorization, body: JSON.parse(opts.body) });
    assert.match(String(url), /\/v1\/audio\/speech$/, 'chat calls the Exchange speech route');
    return {
        ok: true, status: 200,
        headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'audio/mpeg' : null) },
        arrayBuffer: async () => Buffer.from(`mp3 of ${JSON.parse(opts.body).voice}:${JSON.parse(opts.body).input}`),
    };
};

const askedProviders = [];
https.request = (url, opts, cb) => {
    if (typeof url === 'object') { cb = opts; url = `https://${url.hostname || url.host}${url.path || '/'}`; }
    askedProviders.push(String(url));
    throw new Error(`provider host must not be called with tts_exchange on: ${url}`);
};
console.warn = () => {};
console.error = () => {};

const tts = require('../server/chat/tts-engine');

(async () => {
    await require('../server/db/database').initDb();
    // Paid synthesis binds to the chatter (batch 7): a verified subject rides as on_behalf_of.
    const CHATTER = 'usr_01M9PEV4SRA6K394AM27781Q4X';
    const google = await tts.synthesize('Ladies and gentlemen', 'voice_vegas', 'josh', null, CHATTER);
    assert.strictEqual(google.voiceId, 'voice_vegas');
    assert.strictEqual(google.engine, 'google-cloud', 'the voice keeps its engine label');
    assert.strictEqual(Buffer.from(google.audio, 'base64').toString(), 'mp3 of voice_vegas:Ladies and gentlemen');
    assert.strictEqual(askedFetch.length, 1);
    assert.strictEqual(askedFetch[0].auth, 'Bearer test-token', 'chat uses its own service token');
    assert.deepStrictEqual(askedFetch[0].body, { model: 'tts-1', input: 'Ladies and gentlemen', voice: 'voice_vegas', response_format: 'mp3', on_behalf_of: { type: 'user', id: CHATTER } },
        'the Chat voice id travels unchanged, with the chatter bound as on_behalf_of');

    const polly = await tts.synthesize('hello there', 'pl_matthew_neural', 'ann', null, CHATTER);
    assert.strictEqual(polly.voiceId, 'pl_matthew_neural');
    assert.strictEqual(polly.engine, 'amazon-polly', 'the voice keeps its engine label');
    assert.strictEqual(Buffer.from(polly.audio, 'base64').toString(), 'mp3 of pl_matthew_neural:hello there');
    assert.strictEqual(askedFetch.length, 2);

    assert.deepStrictEqual(askedProviders, [], 'no provider host was called with the setting on');

    // Without a verified chatter subject, paid synthesis does not proceed: no Exchange call, no
    // provider call — the local fallback speaks (or, where espeak is absent, synthesis fails
    // closed rather than spending). Batch 7 review.
    const fetchBefore = askedFetch.length;
    await tts.synthesize('no subject line', 'voice_vegas', 'josh').catch(() => null);
    assert.strictEqual(askedFetch.length, fetchBefore, 'no Exchange spend without a verified subject');
    assert.deepStrictEqual(askedProviders, [], 'and still no provider host');

    // Default on when unset and Chat can sign for AI; off without the secret; an explicit
    // setting still wins both ways (M26 step 3's flip).
    const config = require('../server/config');
    const savedSecret = config.oauth.clientSecret;
    delete SETTINGS.tts_exchange;
    try { config.oauth.clientSecret = 'test-secret'; } catch { /* config is frozen: read via env is covered by the secret branch below */ }
    tts.invalidateSettingsCache();
    const withSecret = tts.getTTSSettings().exchange;
    try { config.oauth.clientSecret = savedSecret; } catch { /* */ }
    tts.invalidateSettingsCache();
    const withoutSecret = tts.getTTSSettings().exchange;
    // In this harness the config object is shared and mutable, so both branches are observable;
    // if a future freeze makes the mutation a no-op, only the equality with the secret state matters.
    assert.strictEqual(withSecret, true, 'unset + a signing secret means Exchange is on');
    assert.strictEqual(withoutSecret, false, 'unset + no secret keeps the direct providers');
    SETTINGS.tts_exchange = 'false';
    tts.invalidateSettingsCache();
    assert.strictEqual(tts.getTTSSettings().exchange, false, 'an explicit off still wins');
    console.log('tts-via-exchange: ok');
})().catch((err) => { console.log('FAIL', err); process.exit(err ? 1 : 0); }).finally(() => { globalThis.fetch = realFetch; });
