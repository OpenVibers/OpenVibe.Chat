'use strict';
/**
 * The Dock reads a Vibe answer's receipt (server/rooms/vibe-api.js wire, plan 210, 12-22): GET /api/vibe/chat sent
 * only the words, so Vibe on another OpenVibe site showed a refusal's reason and never the receipt /vibe folds under
 * it. Each Vibe message now carries `how`, the same { lines, sources, citations?, actor_url } as /api/chat/vibe/:slug/how,
 * on the first read and on the poll after a message. A row kept before receipts, or one whose receipt does not read,
 * has none, and the read still answers. Another person sees nothing of it.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('vibe api receipt');
let h, ann, bob, aiClient, db;
let script = [];
const toolCall = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const say = (content) => ({ choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] });
const callTools = (...tc) => ({ choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: tc }, finish_reason: 'tool_calls' }] });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const chat = (token, slug, after) => h.http('GET', `/api/vibe/chat?slug=${encodeURIComponent(slug)}${after ? `&after=${after}` : ''}`, { token });
async function answerAfter(slug, id) {
    for (let i = 0; i < 80; i++) {
        const v = ((await chat(ann.token, slug, id)).body.messages || []).find((m) => m.from === 'vibe');
        if (v) return v;
        await wait(50);
    }
    throw new Error('no answer');
}
async function ask(message) {
    const r = await h.http('POST', '/api/vibe/ask', { token: ann.token, body: { message, fresh: true } });
    assert.strictEqual(r.status, 201, r.text);
    return { slug: r.body.chat.slug, asked: r.body.message, answer: await answerAfter(r.body.chat.slug, r.body.message.id) };
}

t('boot', async () => {
    // Search answers here, not on the real network.
    const stub = require('http').createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        if (req.url.startsWith('/api/v1/query')) return res.end(JSON.stringify({ results: [{ scope: 'network', kind: 'document', owner: 'deals', type: 'offer', title: 'Keychron K2 for $59', snippet: 'A keyboard', url: 'https://openvibe.deals/d/k2', published_at: '2026-10-20T00:00:00Z' }] }));
        res.end(JSON.stringify({ results: [] }));
    });
    await new Promise((r) => stub.listen(0, '127.0.0.1', r));
    stub.unref();
    const local = `http://127.0.0.1:${stub.address().port}`;
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat', CHAT_SEARCH_URL: local, CHAT_TOOLS_URL: local } });
    aiClient = require('../server/ai/client');
    db = require('../server/db/database');
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    for (const u of [ann, bob]) await h.ctx.upsertUser(h.live.users.get(u.id));
    aiClient._setClient({ runs: { create: async (workflow) => ({ run: { status: 'succeeded', output: workflow === 'chat.member.turn' ? (script.shift() || (() => say('Sure.')))() : { text: 'plain' } } }) } });
});

t('an answer that kept its steps carries them to the Dock, as /vibe shows them, on the poll and on the full read', async () => {
    script = [() => callTools(toolCall('c1', 'search_openvibe', { query: 'keyboard deals' })), () => say('The Keychron K2 is $59.')];
    const { slug, asked, answer } = await ask('Find me a keyboard deal');
    assert.ok(!('how' in asked), 'the person\'s own line has no receipt');
    assert.deepStrictEqual(answer.how.lines, ['Searched OpenVibe for “keyboard deals”']);
    assert.deepStrictEqual(answer.how.sources, ['https://openvibe.deals/d/k2']);
    assert.strictEqual(answer.how.citations[0].url, 'https://openvibe.deals/d/k2');
    const page = await h.http('GET', `/api/chat/vibe/${slug}/how`, { token: ann.token });
    assert.deepStrictEqual(answer.how, page.body.how[String(answer.id)], 'the same receipt /vibe folds under the answer');
    const full = (await chat(ann.token, slug)).body.messages.find((m) => m.id === answer.id);
    assert.deepStrictEqual(full.how, answer.how, 'the first read carries it too');
});

t('a refused turn\'s receipt reaches the Dock with its reason, code and request', async () => {
    script = [() => say('OpenVibe AI could not take that request.')];
    const { slug, asked, answer } = await ask('Hello?');
    assert.ok(!('how' in answer), 'no step, no receipt');
    // The receipt ai-members.js keeps for a turn OpenVibe AI refused, made by how.refused as it makes it.
    const receipt = require('../server/rooms/how').refused(null, { words: 'That model is not available for this request.', code: 'ai.model_unavailable', status: 422, request_id: 'req_01TEST' });
    assert.deepStrictEqual(receipt.steps.slice(1, 3), ['Code ai.model_unavailable · HTTP 422', 'Request req_01TEST']);
    await db.run('UPDATE room_messages SET how = ? WHERE id = ?', [JSON.stringify(receipt), answer.id]);
    const polled = (await chat(ann.token, slug, asked.id)).body.messages.find((m) => m.id === answer.id);
    assert.deepStrictEqual(polled.how.lines, receipt.steps);
    assert.deepStrictEqual(polled.how.sources, []);
    assert.strictEqual(polled.text, 'OpenVibe AI could not take that request.');
    const peek = await chat(bob.token, slug);
    assert.deepStrictEqual(peek.body, { chat: null, messages: [] }, 'another person sees nothing of it');
});

t('a receipt that does not read, or none at all, leaves the message without one and the read answers', async () => {
    script = [() => say('Fine.')];
    const { slug, answer } = await ask('Anything');
    for (const kept of ['{"steps":', '{"steps":"Searched"}', '{"steps":[]}', 'null', '[1,2]']) {
        await db.run('UPDATE room_messages SET how = ? WHERE id = ?', [kept, answer.id]);
        const r = await chat(ann.token, slug);
        assert.strictEqual(r.status, 200, r.text);
        const m = r.body.messages.find((x) => x.id === answer.id);
        assert.ok(m && !('how' in m), `${kept}: no receipt`);
    }
});

t('an agent task\'s answer carries the receipt /vibe folds under it, on the poll and on the full read', async () => {
    script = [() => say('On it.')];
    const { slug, answer } = await ask('Research keyboards for me');
    const room = await require('../server/rooms/vibe').ownChat(slug, h.live.users.get(ann.id));
    const r = await db.run(`INSERT INTO room_tasks (room_id, title, details, kind, status, requested_by, requested_subject, via, how, sources, cost_usd, started_at, finished_at)
        VALUES (?, 'Compare keyboards', '', 'research', 'succeeded', ?, ?, 'vibe', ?, ?, 0.12, '2026-12-22 10:00:00', '2026-12-22 10:04:00')`,
    [room.id, ann.id, h.live.users.get(ann.id).subject_id, JSON.stringify({ model: 'qwen3', actor_task: 'tsk_01K' }), JSON.stringify(['https://openvibe.deals/d/k2'])]);
    const task = await db.get('SELECT * FROM room_tasks WHERE id = ?', [Number(r.lastInsertRowid)]);
    const posted = await require('../server/rooms/workspace').announce(room, task);
    assert.ok(posted && posted.id, 'the room heard the task end');
    const page = (await h.http('GET', `/api/chat/vibe/${slug}/how`, { token: ann.token })).body.how[String(posted.id)];
    assert.ok(page && page.actor_url, '/vibe folds a receipt under the task\'s answer');
    const polled = (await chat(ann.token, slug, answer.id)).body.messages.find((m) => m.id === Number(posted.id));
    assert.deepStrictEqual(polled.how, page, 'the poll carries the receipt /vibe shows');
    const full = (await chat(ann.token, slug)).body.messages.find((m) => m.id === Number(posted.id));
    assert.deepStrictEqual(full.how, page, 'the first read carries it too');
    // A task of another person's chat that names this answer, or one that did not succeed, gives it nothing.
    const theirs = await h.http('POST', '/api/vibe/ask', { token: bob.token, body: { message: 'Mine', fresh: true } });
    const other = await require('../server/rooms/vibe').ownChat(theirs.body.chat.slug, h.live.users.get(bob.id));
    await db.run(`INSERT INTO room_tasks (room_id, title, kind, status, requested_by, via, how, posted_message) VALUES (?, 'Not hers', 'research', 'succeeded', ?, 'vibe', ?, ?)`,
        [other.id, bob.id, JSON.stringify({ actor_task: 'tsk_BOB' }), answer.id]);
    await db.run(`INSERT INTO room_tasks (room_id, title, kind, status, requested_by, via, how, posted_message) VALUES (?, 'Failed', 'research', 'failed', ?, 'vibe', ?, ?)`,
        [room.id, ann.id, JSON.stringify({ actor_task: 'tsk_FAIL' }), answer.id]);
    const own = (await chat(ann.token, slug)).body.messages.find((m) => m.id === answer.id);
    assert.ok(own && !('how' in own), 'no receipt from another chat\'s task or a failed one');
});

t.run(async () => { if (aiClient) aiClient._setClient(null); if (h && h.close) await h.close(); });
