'use strict';
/**
 * When AI does not answer, a person reads plain words (12-13: Vibe showed "AI answered 422" and bare codes such as
 * ai.allowance_spent after QA's free allowance was used up, and quota.exceeded after AI's daily cap). complete() is run
 * against a fake AI that refuses the way AI does: the error a Vibe turn stores is a sentence, never a status or a code.
 */
const assert = require('assert');
const http = require('http');

(async () => {
    let answer = { status: 402, body: { type: 'about:blank', code: 'ai.allowance_spent', detail: 'The free AI allowance for today is spent (200000 of 200000 tokens).' } };
    const server = http.createServer((req, res) => { res.writeHead(answer.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(answer.body)); });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const config = require('../server/config');
    config.ai.internalUrl = `http://127.0.0.1:${server.address().port}`;
    config.ai.waitMs = 1000;
    const client = require('../server/ai/client');
    client._setTokens({ getToken: async () => 'test-token' });
    const ask = () => client.complete({ model: 'gemma-4-26b-a4b-it', messages: [{ role: 'user', content: 'hi' }], subject: 'usr_01M9C2WHAE25GYV9EDSSK69FVQ' }).then(() => null, (e) => e);
    try {
        let e = await ask();
        assert.strictEqual(e.message, 'Today\'s free AI is used up. It comes back at midnight UTC, or use your own key.');
        assert.strictEqual(e.code, 'ai.allowance_spent', 'the code stays on the error for callers');

        answer = { status: 429, body: { code: 'quota.exceeded', detail: 'quota exceeded for global *: $1 per day' } };
        e = await ask();
        assert.strictEqual(e.message, 'OpenVibe\'s AI has reached its limit for today. Try again later.');

        answer = { status: 201, body: { run: { status: 'failed', error: { code: 'ai.model_not_found', message: 'no model gemini:x' } } } };
        e = await ask();
        assert.strictEqual(e.message, 'That model is not available right now. Pick another one.', 'a failed run says it the same way');

        answer = { status: 422, body: { code: 'input.invalid', detail: 'max_tokens must be at most 2048' } };
        e = await ask();
        assert.strictEqual(e.message, 'max_tokens must be at most 2048', 'an unknown code: AI\'s own sentence');

        answer = { status: 422, body: {} };
        e = await ask();
        assert.strictEqual(e.message, 'The model could not answer (OpenVibe AI: 422).', 'nothing said: still a sentence');
        assert.doesNotMatch(e.message, /^AI answered/);
        console.log('ai-error-words: refusals read as plain words, with the code kept on the error: passed');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
