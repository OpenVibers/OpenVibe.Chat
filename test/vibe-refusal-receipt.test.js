'use strict';
/**
 * A Vibe turn OpenVibe AI refuses keeps a receipt (12-09: a signed-in Vibe Auto turn AI refused with 422 said only "I
 * could not answer just now" and left no receipt; ai/client.js refusalOf, how.refused, ai-members.js). The answer says
 * AI's reason in plain words, and "How Vibe did this" keeps what AI said, its code and status, the run or request to
 * trace it, and that the turn was not counted. An AI member in a group room keeps none, as before.
 */
const assert = require('assert');
const http = require('http');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('vibe refusal receipt');
let h, ann, ai, aiClient;
let refuse = { status: 422, body: { type: 'about:blank', title: 'Unprocessable', code: 'ai.route_refused', detail: 'No offer in openvibe/auto takes this request.' } };
let fallback = async () => { throw Object.assign(new Error('refused'), { status: 422, code: 'ai.route_refused', detail: 'No offer in openvibe/auto takes this request.', requestId: 'req_fallback' }); };

t('boot', async () => {
    ai = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            res.writeHead(refuse.status, { 'content-type': 'application/problem+json', 'x-request-id': 'req_stream_1' });
            res.end(JSON.stringify(refuse.body));
        });
    });
    await new Promise((r) => ai.listen(0, '127.0.0.1', r));
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    require('../server/config').ai.internalUrl = `http://127.0.0.1:${ai.address().port}`;
    aiClient = require('../server/ai/client');
    aiClient._reset();
    // Vibe's turn streams from the fake AI above; its fallback (chat.member.reply) goes through the SDK client here.
    aiClient._setClient({ runs: { create: (...a) => fallback(...a) } });
    aiClient._setTokens({ getToken: async () => 'chat-ai-token' });
    ann = h.addUser('ann', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(ann.id));
});

async function ask(text) {
    const vibe = require('../server/rooms/vibe');
    const rooms = require('../server/rooms/rooms');
    const user = h.live.users.get(ann.id);
    const room = await vibe.createRoom(user, text);
    const message = await rooms.post(room, user, text, { ai: false });
    const counted = await vibe.repliesToday(user);
    const reply = await require('../server/rooms/ai-members').afterPost(room, message, user, { broadcast: () => {} });
    return { reply, room, counted: (await vibe.repliesToday(user)) - counted };
}

t('a refused Vibe turn says why and keeps the receipt: what AI said, its code, the request, not counted', async () => {
    const { reply, room, counted } = await ask('What is the capital of France?');
    assert.strictEqual(reply.message, 'No offer in openvibe/auto takes this request.', 'AI\'s own reason, not the generic line');
    const how = JSON.parse(reply.how);
    assert.deepStrictEqual(how.steps, [
        'OpenVibe AI did not answer: No offer in openvibe/auto takes this request.',
        'Code ai.route_refused · HTTP 422',
        'Request req_fallback',
        'Not counted toward your free answers today',
    ]);
    assert.strictEqual(counted, 0, 'a refused turn is not counted');
    const page = await fetch(`${h.base}/vibe/${room.slug}`, { headers: { cookie: `ov_token=${ann.token}` } }).then((x) => x.text());
    assert.ok(page.includes('<details class="vb-how"><summary>How Vibe did this</summary>'), 'the receipt is folded under the reply');
    assert.ok(page.includes('<li>Code ai.route_refused · HTTP 422</li>'), 'with the code and status');
});

t('the stream\'s own refusal is the receipt when the fallback has nothing to say; a failed run names its run', async () => {
    refuse = { status: 402, body: { code: 'ai.allowance_spent', detail: 'The free AI allowance for today is spent.' } };
    fallback = async () => { throw new Error('connect ECONNREFUSED'); };   // no answer and no refusal: the stream's stands
    let { reply } = await ask('One more question?');
    assert.strictEqual(reply.message, 'Today\'s free AI is used up. It comes back at midnight UTC, or use your own key.');
    assert.deepStrictEqual(JSON.parse(reply.how).steps.slice(1, 3), ['Code ai.allowance_spent · HTTP 402', 'Request req_stream_1']);

    fallback = async () => ({ run: { id: 'run_01M9CXH5AGNBWFQHD272947E8M', status: 'failed', error: { code: 'ai.model_not_found', message: 'no model gemini:x' } } });
    ({ reply } = await ask('And another?'));
    assert.strictEqual(reply.message, 'That model is not available right now. Pick another one.');
    assert.deepStrictEqual(JSON.parse(reply.how).steps.slice(1, 3), ['Code ai.model_not_found', 'Run run_01M9CXH5AGNBWFQHD272947E8M']);
});

t('the SDK\'s stand-in codes and a missing reason never show as a code', () => {
    const r = aiClient.refusalOf({ status: 422, code: 'http.422' });
    assert.deepStrictEqual([r.code, r.words], [null, 'The model could not answer (OpenVibe AI: 422).']);
    assert.deepStrictEqual(require('../server/rooms/how').refused({ steps: [], sources: [] }, r).steps,
        ['OpenVibe AI did not answer: The model could not answer (OpenVibe AI: 422).', 'HTTP 422', 'Not counted toward your free answers today']);
});

t('an AI member in a group room keeps no receipt, as before', async () => {
    assert.strictEqual((await h.http('POST', '/api/chat/rooms', { token: ann.token, body: { name: 'Refused Crew', visibility: 'private' } })).status, 201);
    assert.strictEqual((await h.http('POST', '/api/chat/rooms/refused-crew/ai-members', { token: ann.token, body: { name: 'Helper' } })).status, 201);
    const rooms = require('../server/rooms/rooms');
    const row = await h.db.get("SELECT * FROM rooms WHERE slug = 'refused-crew'");
    const message = await rooms.post(row, h.live.users.get(ann.id), '@helper are you there?', { ai: false });
    const reply = await require('../server/rooms/ai-members').afterPost(row, message, h.live.users.get(ann.id), { broadcast: () => {} });
    assert.strictEqual(reply.message, 'I could not answer just now. Try again in a minute.');
    assert.strictEqual(reply.how, null);
});

t.run(async () => { aiClient._reset(); if (h && h.close) await h.close(); await new Promise((r) => ai.close(r)); });
