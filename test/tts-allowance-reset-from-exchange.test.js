'use strict';
/**
 * A spent allowance through the real engine (server/chat/tts-engine.js, ./speech-allowance.js), with the database not
 * open (as when it cannot be read or written):
 *   - a cloud voice still asks Exchange and speaks in the paid voice: an unreadable pause is not a pause;
 *   - when Exchange answers ai.allowance_spent, the pause ends when AI says (its retry_at, else Retry-After), not at the
 *     next midnight, and the next line does not ask Exchange again although the pause could not be saved.
 * fetch stands in for Exchange; the AI token client is stubbed; nothing leaves the process.
 */
const assert = require('assert');

const ctx = require('../server/live-context');
const SETTINGS = { tts_enabled: 'true', tts_exchange: 'true', tts_default_voice: 'gary' };
ctx.getSetting = (k) => (Object.prototype.hasOwnProperty.call(SETTINGS, k) ? SETTINGS[k] : null);
require('../server/ai/client')._setTokens({ getToken: async () => 'test-token' });

const asked = [];
let answer = null;
globalThis.fetch = async (url, opts) => {
    asked.push(JSON.parse(opts.body).on_behalf_of.id);
    return answer();
};
const audio = () => ({ ok: true, status: 200, headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'audio/mpeg' : null) },
    arrayBuffer: async () => Buffer.from('mp3') });
const spent = ({ body = {}, retryAfter = null } = {}) => () => ({ ok: false, status: 429,
    headers: { get: (k) => (String(k).toLowerCase() === 'retry-after' ? retryAfter : null) },
    json: async () => ({ ...body, error: { message: 'used up', code: 'ai.allowance_spent' } }) });
console.warn = () => {};
console.error = () => {};

const tts = require('../server/chat/tts-engine');
const ANN = 'usr_01M9PEV4SRA6K394AM27781Q4X';
const BO = 'usr_01M9PEV4SRA6K394AM27781Q4Y';

(async () => {
    answer = audio;
    const paid = await tts.synthesize('hello', 'voice_vegas', 'ann', null, ANN);
    assert.strictEqual(asked.length, 1, 'Exchange is asked although the pause cannot be read');
    assert.strictEqual(paid.engine, 'google-cloud', 'the paid voice speaks, not the local stand-in');

    const reset = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
    answer = spent({ body: { retry_at: reset } });
    const first = await tts.synthesize('second', 'voice_vegas', 'ann', null, ANN);
    assert.deepStrictEqual([first.engine, first.audio, first.code, first.notice], ['browser', null, 'ai.allowance_spent', true]);
    assert.strictEqual(first.retryAt, reset, 'the pause ends when AI says the allowance resets');
    answer = audio;
    const next = await tts.synthesize('third', 'voice_vegas', 'ann', null, ANN);
    assert.strictEqual(asked.length, 2, 'the next line does not ask Exchange again, though the pause was not saved');
    assert.deepStrictEqual([next.engine, next.retryAt, next.notice], ['browser', reset, false]);

    // Only a Retry-After (seconds): the pause ends then.
    answer = spent({ retryAfter: '600' });
    const before = Date.now();
    const bo = await tts.synthesize('hi', 'voice_vegas', 'bo', null, BO);
    const until = Date.parse(bo.retryAt);
    assert.ok(until >= before + 600000 && until <= Date.now() + 600000, `Retry-After sets the pause: ${bo.retryAt}`);
    console.log('the allowance pause follows AI\'s reset and an unreadable database never costs the paid voice');
})().catch((err) => { console.log(err); process.exit(1); });
