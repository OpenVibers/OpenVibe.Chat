'use strict';
/**
 * Only OpenVibe AI's own answer is a refusal (ai/client.js refusalOf). When Network will not give Chat its token for AI
 * (12-23: a 401 invalid_client, or a 503, from /oauth/token), AI never saw the turn: the SDK's error carries Network's
 * status and OAuth words, and structured() told them as AI's refusal, so Vibe replied "Client authentication failed"
 * above a receipt that said "OpenVibe AI did not answer … Code invalid_client · HTTP 401". It says the plain line and
 * keeps no receipt, as the stream already did. A refusal from AI through the same real SDK client still keeps one.
 */
const assert = require('assert');
const http = require('http');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('vibe refusal: Chat\'s own token is no refusal');
let h, ann, net, ai, aiClient, config;
let tokenAnswer = { status: 401, body: { error: 'invalid_client', error_description: 'Client authentication failed' } };
const aiCalls = [];

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', r));

t('boot', async () => {
    // Network: its token endpoint answers as tokenAnswer says.
    net = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            res.writeHead(tokenAnswer.status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(tokenAnswer.body));
        });
    });
    // AI: refuses every run, as the real OpenVibe.AI problem says it (only reached once Network gives the token).
    ai = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            aiCalls.push(req.url);
            res.writeHead(422, { 'content-type': 'application/problem+json', 'X-OpenVibe-Request-Id': 'req_ai_5a1b' });
            res.end(JSON.stringify({ type: 'about:blank', title: 'Unprocessable Content', status: 422, code: 'ai.route_refused', detail: 'No offer in openvibe/auto takes this request.', request_id: 'req_ai_5a1b' }));
        });
    });
    await listen(net);
    await listen(ai);
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    config = require('../server/config');
    config.networkInternalUrl = `http://127.0.0.1:${net.address().port}`;
    config.ai.internalUrl = `http://127.0.0.1:${ai.address().port}`;
    aiClient = require('../server/ai/client');
    aiClient._reset();   // the real SDK clients, made against the two servers above
    ann = h.addUser('ann', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(ann.id));
});

async function ask(text) {
    const vibe = require('../server/rooms/vibe');
    const rooms = require('../server/rooms/rooms');
    const user = h.live.users.get(ann.id);
    const room = await vibe.createRoom(user, text);
    const message = await rooms.post(room, user, text, { ai: false });
    return require('../server/rooms/ai-members').afterPost(room, message, user, { broadcast: () => {} });
}

t('Network refusing Chat\'s token is no AI refusal: the plain line, no receipt, no OAuth words', async () => {
    aiCalls.length = 0;
    const reply = await ask('What is the capital of France?');
    assert.strictEqual(aiCalls.length, 0, 'AI was never asked');
    assert.strictEqual(reply.message, 'I could not answer just now. Try again in a minute.');
    assert.strictEqual(reply.how, null, 'no receipt that blames AI');
});

t('Network answering 503 for the token is no AI refusal either', async () => {
    tokenAnswer = { status: 503, body: { error: 'temporarily_unavailable', error_description: 'Network is restarting' } };
    aiClient._reset();
    const reply = await ask('And Spain?');
    assert.strictEqual(reply.message, 'I could not answer just now. Try again in a minute.');
    assert.strictEqual(reply.how, null);
});

t('structured() through the real SDK client: AI\'s own refusal is still told, Network\'s is not', async () => {
    tokenAnswer = { status: 401, body: { error: 'invalid_client', error_description: 'Client authentication failed' } };
    aiClient._reset();
    let told = null;
    assert.strictEqual(await aiClient.structured('chat.member.reply', { message: 'hi' }, { force: true, onRefusal: (r) => { told = r; } }), null);
    assert.strictEqual(told, null, 'a token Network would not give is not AI\'s refusal');
    // The twin: an explicit model turn (vibe-compare.js, complete()) keeps no refusal for it either.
    const err = await aiClient.complete({ model: 'openvibe/auto', messages: [{ role: 'user', content: 'hi' }], subject: 'usr_x' }).then(() => null, (e) => e);
    assert.ok(err && err.refusal === undefined, 'complete() keeps no refusal for Network\'s token');

    tokenAnswer = { status: 200, body: { access_token: h.serviceToken(['ai.run.create'], { aud: 'openvibe.ai', sub: 'svc:chat' }), expires_in: 300 } };
    aiClient._reset();
    assert.strictEqual(await aiClient.structured('chat.member.reply', { message: 'hi' }, { force: true, onRefusal: (r) => { told = r; } }), null);
    assert.ok(aiCalls.length >= 1, 'AI was asked');
    assert.deepStrictEqual(told && [told.status, told.code, told.request_id], [422, 'ai.route_refused', 'req_ai_5a1b']);
});

t.run(async () => {
    aiClient._reset();
    if (h && h.close) await h.close();
    await new Promise((r) => net.close(r));
    await new Promise((r) => ai.close(r));
});
