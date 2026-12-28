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
// An SDK error as the real client throws it for AI's answer: its status, AI's problem and the URL it asked (ai/client.js).
const aiError = (fields) => Object.assign(new Error('refused'), { url: `${require('../server/config').ai.internalUrl}/api/v1/runs`, ...fields });
let fallback = async () => { throw aiError({ status: 422, code: 'ai.route_refused', detail: 'No offer in openvibe/auto takes this request.', requestId: 'req_fallback' }); };

t('boot', async () => {
    ai = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            res.writeHead(refuse.status, { 'content-type': 'application/problem+json', ...(refuse.headers || { 'x-request-id': 'req_stream_1' }) });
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

t('a streamed refusal from the real AI names its request: OpenVibe\'s X-OpenVibe-Request-Id and the problem\'s request_id', async () => {
    // What OpenVibe.AI really sends (openvibe-contracts http.middleware and problem()): no x-request-id at all.
    refuse = { status: 422, headers: { 'X-OpenVibe-Request-Id': 'req_ai_9f2c' },
        body: { type: 'https://openvibe.network/problems/ai.route_refused', title: 'Unprocessable Content', status: 422, code: 'ai.route_refused', detail: 'No offer in openvibe/auto takes this request.', request_id: 'req_ai_9f2c' } };
    fallback = async () => { throw new Error('connect ECONNREFUSED'); };
    const { reply } = await ask('Where is my request id?');
    assert.deepStrictEqual(JSON.parse(reply.how).steps.slice(1, 3), ['Code ai.route_refused · HTTP 422', 'Request req_ai_9f2c']);
});

t('two Vibe turns at once: another person\'s resting run does not change this turn\'s words away from its receipt', async () => {
    refuse = { status: 422, body: { code: 'ai.route_refused', detail: 'No offer in openvibe/auto takes this request.' } };
    // Ann's fallback is refused only after Bea's run ended resting (ai/client.js keeps lastProblem for the whole module).
    let beaDone, annAsked;
    const beaRested = new Promise((r) => { beaDone = r; });
    const annWaiting = new Promise((r) => { annAsked = r; });
    fallback = async (workflow, input) => {
        if (/^Bea:/.test(input.message)) { await annWaiting; beaDone(); return { run: { id: 'run_bea', status: 'failed', error: { code: 'ai.resting', message: 'every provider is resting' } } }; }
        annAsked();
        await beaRested;
        throw aiError({ status: 422, code: 'ai.route_refused', detail: 'No offer in openvibe/auto takes this request.', requestId: 'req_ann' });
    };
    const bea = h.addUser('bea', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(bea.id));
    const vibe = require('../server/rooms/vibe');
    const rooms = require('../server/rooms/rooms');
    const members = require('../server/rooms/ai-members');
    const turn = async (u, text) => {
        const user = h.live.users.get(u.id);
        const room = await vibe.createRoom(user, text);
        const message = await rooms.post(room, user, text, { ai: false });
        return () => members.afterPost(room, message, user, { broadcast: () => {} });
    };
    const annTurn = await turn(ann, 'Ann: what is the capital of Peru?');
    const beaTurn = await turn(bea, 'Bea: what is the capital of Chile?');
    const [annReply, beaReply] = await Promise.all([annTurn(), beaTurn()]);
    assert.deepStrictEqual(JSON.parse(annReply.how).steps.slice(0, 3),
        ['OpenVibe AI did not answer: No offer in openvibe/auto takes this request.', 'Code ai.route_refused · HTTP 422', 'Request req_ann']);
    assert.strictEqual(annReply.message, 'No offer in openvibe/auto takes this request.', 'Ann\'s words match her own receipt');
    assert.strictEqual(beaReply.message, 'AI is resting for a moment. Try again in a minute.', 'Bea\'s own refusal was resting');
    assert.strictEqual(JSON.parse(beaReply.how).steps[1], 'Code ai.resting');
});

/**
 * The page's explicit Auto (/vibe?models=openvibe/auto: vibe.js sends models ['openvibe/auto'] to /api/vibe/ask) is an
 * explicit model turn (vibe-compare.js, ai.complete), not afterPost: it went through the route here, as the form sends it.
 */
async function autoTurn(text) {
    let called;
    const done = new Promise((r) => { called = r; });
    // The real ai.complete against the fake AI above; this only says when its call has ended (no sleeping).
    aiClient._setComplete(async (args) => { aiClient._setComplete(null); try { return await aiClient.complete(args); } finally { called(); } });
    const posted = await h.http('POST', '/api/vibe/ask', { token: ann.token, body: { message: text, models: ['openvibe/auto'], fresh: true } });
    assert.strictEqual(posted.status, 201, posted.text);
    await done;
    let row;
    for (let i = 0; i < 500 && !(row && row.status !== 'writing'); i++) {
        await new Promise((r) => setImmediate(r));
        row = await h.db.get('SELECT status FROM vibe_model_turns WHERE message_id = ?', [posted.body.message.id]);
    }
    const slug = posted.body.chat.slug;
    const chat = await h.http('GET', `/api/vibe/chat?slug=${slug}`, { token: ann.token });
    const page = await fetch(`${h.base}/vibe/${slug}`, { headers: { cookie: `ov_token=${ann.token}` } }).then((x) => x.text());
    return { answer: chat.body.messages.find((m) => m.id === posted.body.message.id).answers[0], page, slug, id: posted.body.message.id };
}

t('explicit Auto through /api/vibe/ask keeps the refusal receipt: AI\'s words, its code and status, the request', async () => {
    refuse = { status: 422, headers: { 'X-OpenVibe-Request-Id': 'req_auto_7d1e' },
        body: { type: 'https://openvibe.network/problems/ai.route_refused', title: 'Unprocessable Content', status: 422, code: 'ai.route_refused', detail: 'No offer in openvibe/auto takes this request.', request_id: 'req_auto_7d1e' } };
    const { answer, page } = await autoTurn('Auto: what is the capital of Spain?');
    assert.strictEqual(answer.model, 'openvibe/auto');
    assert.strictEqual(answer.status, 'failed');
    assert.strictEqual(answer.error, 'No offer in openvibe/auto takes this request.', 'AI\'s own reason');
    assert.deepStrictEqual(answer.receipt, [
        'OpenVibe AI did not answer: No offer in openvibe/auto takes this request.',
        'Code ai.route_refused · HTTP 422',
        'Request req_auto_7d1e',
        'Not counted toward your free answers today',
    ]);
    const section = page.slice(page.indexOf('<section class="vb-compare-answer'));
    assert.ok(section.includes('<details class="vb-how"><summary>How Vibe did this</summary>'), 'the receipt is folded under the refused answer');
    assert.ok(section.includes('<li>Code ai.route_refused · HTTP 422</li>') && section.includes('<li>Request req_auto_7d1e</li>'), 'with the code, status and request');
});

t('a failed Compare turn links only its own refusal receipt, on reload and in the private chat response', async () => {
    const id = 'rcpt_01M9CXH5AGNBWFQHD272947E8N';
    const other = h.addUser('different-reader', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(other.id));
    for (const source of ['body', 'header']) {
        refuse = { status: 422, body: { code: 'ai.route_refused', ...(source === 'body' ? { receipt_id: id } : {}) },
            headers: source === 'header' ? { 'X-OpenVibe-Receipt-Id': id } : {} };
        const turn = await autoTurn('Compare refusal ' + source);
        assert.equal(turn.answer.receipt_id, id, 'the private poll sees the AI-issued id');
        const target = 'compare-receipt-' + turn.id + '-0';
        assert.ok(turn.page.includes('href="#' + target + '"'), 'a browser can follow the link within its own chat');
        assert.ok(turn.page.includes('id="' + target + '"') && turn.page.includes('https://ai.openvibe.services/v1/receipts/' + id), 'that receipt has the canonical id and authenticated resource');
        const foreign = await h.http('GET', '/api/vibe/chat?slug=' + turn.slug, { token: other.token });
        assert.ok(!foreign.text.includes(id), 'another person cannot see the id');
    }
    for (const [inBody, header] of [[null, null], ['../other', null], [id, 'rcpt_01M9CXH5AGNBWFQHD272947E8P']]) {
        refuse = { status: 422, body: { code: 'ai.route_refused', receipt_id: inBody, request_id: 'req_not_a_receipt' },
            headers: header ? { 'X-OpenVibe-Receipt-Id': header } : {} };
        const turn = await autoTurn('Compare without a certain receipt');
        assert.equal(turn.answer.receipt_id, undefined);
        assert.ok(!turn.page.includes('href="#compare-receipt-'));
        assert.ok(turn.answer.receipt.includes('Request req_not_a_receipt'));
    }
});

t('explicit Auto: a run that ended failed names its run; an answer that is not a refusal keeps no receipt', async () => {
    refuse = { status: 200, headers: {}, body: { run: { id: 'run_01M9CXH5AGNBWFQHD272947E8N', status: 'failed', error: { code: 'ai.model_not_found', message: 'no model gemini:x' } } } };
    let { answer } = await autoTurn('Auto: and Portugal?');
    assert.strictEqual(answer.error, 'That model is not available right now. Pick another one.');
    assert.deepStrictEqual(answer.receipt.slice(1, 3), ['Code ai.model_not_found', 'Run run_01M9CXH5AGNBWFQHD272947E8N']);
    assert.strictEqual(answer.run_id, 'run_01M9CXH5AGNBWFQHD272947E8N', 'the failed turn keeps its run');
    // A run still going when the wait ended: AI refused nothing, so there is nothing to keep as a refusal.
    refuse = { status: 200, headers: {}, body: { run: { id: 'run_still', status: 'running' } } };
    ({ answer } = await autoTurn('Auto: and Italy?'));
    assert.strictEqual(answer.status, 'failed');
    assert.strictEqual(answer.receipt, undefined);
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
