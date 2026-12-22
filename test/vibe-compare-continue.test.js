'use strict';
/**
 * Changing the model in place keeps the conversation (server/rooms/vibe-turns.js): a question compared across models
 * keeps its answers outside the room's messages, and Vibe (Auto) answering the next question in the same chat reads
 * every finished answer after its question, named by its model; a failed one is left out. Another chat's answers
 * never show.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('vibe compare continue');
let h, ann, aiClient;
const prompts = [];
const say = (content) => ({ choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (input) => JSON.stringify(input || {});

async function settled(slug, id) {
    for (let i = 0; i < 60; i++) {
        const chat = await h.http('GET', `/api/vibe/chat?slug=${slug}`, { token: ann.token });
        const asked = chat.body.messages.find((m) => m.id === id);
        if (asked && asked.answers && asked.answers.every((a) => a.status !== 'writing')) return asked.answers;
        await wait(50);
    }
    throw new Error('the compared answers did not finish');
}
async function vibeReply(slug, after) {
    for (let i = 0; i < 60; i++) {
        const r = await h.http('GET', `/api/vibe/chat?slug=${slug}&after=${after}`, { token: ann.token });
        const v = (r.body.messages || []).find((m) => m.from === 'vibe');
        if (v) return v;
        await wait(50);
    }
    throw new Error('Vibe did not answer');
}

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    require('../server/persona').afterAnswer = () => null;
    aiClient = require('../server/ai/client');
    ann = h.addUser('ann', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(ann.id));
    aiClient._setClient({ runs: { create: async (workflow, input) => {
        prompts.push(text(input));
        return { run: { status: 'succeeded', output: workflow === 'chat.member.turn' ? say('Carrying on.') : { text: 'Carrying on.' } } };
    } } });
    aiClient._setComplete(async ({ model }) => {
        if (model.includes('broken')) throw new Error('provider unavailable');
        return { text: `Plan from ${model}: walk, then lunch`, provider: 'test', cost_usd: 0.001, ms: 20, run_id: `run_${model}` };
    });
});

t('back on Auto, Vibe reads the answers the person compared', async () => {
    const other = await h.http('POST', '/api/vibe/ask', { token: ann.token, body: { message: 'Elsewhere', models: ['maker/elsewhere'], fresh: true } });
    assert.strictEqual(other.status, 201, other.text);
    await settled(other.body.chat.slug, other.body.message.id);

    const first = await h.http('POST', '/api/vibe/ask', { token: ann.token, body: { message: 'Plan my Saturday', models: ['maker/one', 'maker/two', 'maker/broken'], fresh: true } });
    assert.strictEqual(first.status, 201, first.text);
    const slug = first.body.chat.slug;
    const answers = await settled(slug, first.body.message.id);
    assert.deepStrictEqual(answers.map((a) => a.status), ['finished', 'finished', 'failed']);

    const auto = await h.http('POST', '/api/vibe/settings', { token: ann.token, body: { slug, models: [] } });
    assert.strictEqual(auto.status, 200, auto.text);
    const before = prompts.length;
    const next = await h.http('POST', '/api/vibe/ask', { token: ann.token, body: { message: 'Make the second one shorter', slug } });
    assert.strictEqual(next.status, 201, next.text);
    assert.strictEqual(next.body.chat.slug, slug, 'the same chat carries on');
    const reply = await vibeReply(slug, next.body.message.id);
    assert.match(reply.text, /Carrying on/);

    const seen = prompts.slice(before).join('\n');
    assert.match(seen, /Plan my Saturday/);
    assert.match(seen, /Vibe \(AI\): \(answering as maker\/one\) Plan from maker\/one: walk, then lunch/);
    assert.match(seen, /Vibe \(AI\): \(answering as maker\/two\) Plan from maker\/two: walk, then lunch/);
    assert.ok(seen.indexOf('Plan my Saturday') < seen.indexOf('Plan from maker/one'), 'each answer follows its question');
    assert.doesNotMatch(seen, /maker\/broken/, 'a failed answer is left out');
    assert.doesNotMatch(seen, /maker\/elsewhere|Elsewhere/, 'another chat stays out');
});

t('done', async () => { aiClient._setComplete(null); aiClient._setClient(null); await h.close(); });
