'use strict';
/**
 * Changing the model in place keeps the conversation (server/rooms/vibe-turns.js): a question compared across models
 * keeps its answers outside the room's messages, and Vibe (Auto) answering the next question in the same chat reads
 * every finished answer after its question, labelled with its slot and model; a failed one is left out but the
 * others keep their slots. Another chat's answers never show, a question edited after it was compared keeps none of
 * them, and long answers never cut a question or an answer's label: turns are kept whole, or the newest that does not
 * fit keeps its question and every slot with the start of each text. The plain reply's transcript stays within the
 * 12000 characters OpenVibe.AI's chat.member.reply takes. @vibe in a direct conversation, answered from the same Vibe
 * chat but read by everyone there, never carries the answers the asker compared in private.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('vibe compare continue');
let h, ann, aiClient;
let plainOnly = false;   // the turn with tools answers nothing, so Vibe falls back to the plain reply (chat.member.reply)
const prompts = [];
const inputs = [];
const completes = [];   // what each compared model was sent (ai.complete)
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
        inputs.push({ workflow, input });
        return { run: { status: 'succeeded', output: workflow === 'chat.member.turn' ? say(plainOnly ? '' : 'Carrying on.') : { text: 'Carrying on.' } } };
    } } });
    aiClient._setComplete(async ({ model, messages }) => {
        completes.push({ model, messages });
        if (model.includes('broken')) throw new Error('provider unavailable');
        if (model.includes('long')) return { text: `Long plan from ${model}: ${'word '.repeat(1700)}`, provider: 'test', cost_usd: 0.001, ms: 20, run_id: `run_${model}` };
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
    assert.match(seen, /Vibe \(AI\) \(answer 1 of 3, maker\/one\): Plan from maker\/one: walk, then lunch/);
    assert.match(seen, /Vibe \(AI\) \(answer 2 of 3, maker\/two\): Plan from maker\/two: walk, then lunch/);
    assert.ok(seen.indexOf('Plan my Saturday') < seen.indexOf('Plan from maker/one'), 'each answer follows its question');
    assert.doesNotMatch(seen, /maker\/broken/, 'a failed answer is left out');
    assert.doesNotMatch(seen, /maker\/elsewhere|Elsewhere/, 'another chat stays out');
});

/** The transcript Vibe was given in its first turn since `before` (the lines between the heading and the question). */
function transcriptSince(before) {
    const turn = inputs.slice(before).find((p) => p.workflow === 'chat.member.turn');
    assert.ok(turn, 'Vibe answered through chat.member.turn');
    const user = turn.input.messages.find((m) => m.role === 'user');
    const content = typeof user.content === 'string' ? user.content : user.content[0].text;
    const m = /Recent messages, oldest first:\n([\s\S]*?)\n\n[^\n]* just wrote to you:/.exec(content);
    assert.ok(m, `the prompt holds the transcript: ${content.slice(0, 300)}`);
    return m[1].split('\n');
}
/** A person of their own for each case (Vibe's ask limit is per person), named Ann like the first. */
async function person(username) {
    ann = h.addUser(username, { subject: ids.newId('user'), display_name: 'Ann' });
    await h.ctx.upsertUser(h.live.users.get(ann.id));
}
async function backOnAuto(slug, message) {
    const auto = await h.http('POST', '/api/vibe/settings', { token: ann.token, body: { slug, models: [] } });
    assert.strictEqual(auto.status, 200, auto.text);
    const before = inputs.length;
    const next = await h.http('POST', '/api/vibe/ask', { token: ann.token, body: { message, slug } });
    assert.strictEqual(next.status, 201, next.text);
    await vibeReply(slug, next.body.message.id);
    return transcriptSince(before);
}

t('a failed first answer keeps the slots the person saw: the second one is still the second one', async () => {
    await person('bea');
    const first = await h.http('POST', '/api/vibe/ask', { token: ann.token, body: { message: 'Plan my Sunday', models: ['maker/broken', 'maker/two', 'maker/three'], fresh: true } });
    assert.strictEqual(first.status, 201, first.text);
    const answers = await settled(first.body.chat.slug, first.body.message.id);
    assert.deepStrictEqual(answers.map((a) => a.status), ['failed', 'finished', 'finished']);
    const lines = await backOnAuto(first.body.chat.slug, 'Make the second one shorter');
    const answerLines = lines.filter((l) => l.startsWith('Vibe (AI) (answer'));
    assert.deepStrictEqual(answerLines, [
        'Vibe (AI) (answer 2 of 3, maker/two): Plan from maker/two: walk, then lunch',
        'Vibe (AI) (answer 3 of 3, maker/three): Plan from maker/three: walk, then lunch',
    ]);
});

t('a question edited after it was compared keeps none of the answers to its earlier wording', async () => {
    await person('cleo');
    const first = await h.http('POST', '/api/vibe/ask', { token: ann.token, body: { message: 'Plan a train trip to Lyon', models: ['maker/one', 'maker/two'], fresh: true } });
    assert.strictEqual(first.status, 201, first.text);
    const slug = first.body.chat.slug;
    await settled(slug, first.body.message.id);
    const edited = await h.http('PATCH', `/api/chat/rooms/${slug}/messages/${first.body.message.id}`, { token: ann.token, body: { message: 'Where should we have dinner tonight?' } });
    assert.strictEqual(edited.status, 200, edited.text);
    const lines = await backOnAuto(slug, 'Pick the closer one');
    assert.ok(lines.some((l) => l.includes('Where should we have dinner tonight?')), lines.join('\n'));
    assert.ok(!lines.some((l) => /Plan from maker|answer \d of/.test(l)), 'the train-trip answers do not follow the dinner question');
});

t('compared again after an edit: the models never read the answers to the question\'s earlier wording', async () => {
    await person('hal');
    const first = await h.http('POST', '/api/vibe/ask', { token: ann.token, body: { message: 'Plan a train trip to Lyon', models: ['maker/one', 'maker/two'], fresh: true } });
    assert.strictEqual(first.status, 201, first.text);
    const slug = first.body.chat.slug;
    await settled(slug, first.body.message.id);
    const edited = await h.http('PATCH', `/api/chat/rooms/${slug}/messages/${first.body.message.id}`, { token: ann.token, body: { message: 'Where should we have dinner tonight?' } });
    assert.strictEqual(edited.status, 200, edited.text);
    const before = completes.length;
    const again = await h.http('POST', '/api/vibe/ask', { token: ann.token, body: { message: 'Pick the closer one', slug, models: ['maker/one', 'maker/two'] } });
    assert.strictEqual(again.status, 201, again.text);
    await settled(slug, again.body.message.id);
    const sent = completes.slice(before);
    assert.strictEqual(sent.length, 2, 'each model was asked once');
    for (const { model, messages } of sent) {
        const roles = messages.map((m) => `${m.role}: ${m.content}`);
        assert.ok(roles.includes('user: Where should we have dinner tonight?'), `${model} reads the question as it reads now: ${roles.join(' | ')}`);
        assert.ok(!roles.some((l) => /Plan from maker/.test(l)), `${model} reads no answer to the train-trip wording: ${roles.join(' | ')}`);
    }
});

t('long answers: the transcript keeps whole labelled turns, never a cut question or model label', async () => {
    await person('dora');
    const first = await h.http('POST', '/api/vibe/ask', { token: ann.token, body: { message: 'Plan a long train trip', models: ['maker/long-a', 'maker/long-b', 'maker/long-c'], fresh: true } });
    assert.strictEqual(first.status, 201, first.text);
    const slug = first.body.chat.slug;
    await settled(slug, first.body.message.id);
    const second = await h.http('POST', '/api/vibe/ask', { token: ann.token, body: { message: 'Now a longer one by sea', slug, models: ['maker/long-a', 'maker/long-b', 'maker/long-c'] } });
    assert.strictEqual(second.status, 201, second.text);
    await settled(slug, second.body.message.id);
    const lines = await backOnAuto(slug, 'Which is cheaper?');
    assert.ok(lines.join('\n').length <= 24000, 'within the transcript budget');
    for (const l of lines) assert.match(l, /^(Ann|Vibe \(AI\) \(answer [1-3] of 3, maker\/long-[abc]\)): \S/, `a whole labelled line: ${l.slice(0, 60)}`);
    assert.match(lines[0], /^Ann: /, 'a turn starts with its question');
    const sea = lines.indexOf('Ann: Now a longer one by sea');
    assert.ok(sea >= 0, 'the newest compared question is kept whole');
    assert.deepStrictEqual(lines.slice(sea + 1, sea + 4).map((l) => l.slice(0, 40)), ['a', 'b', 'c'].map((x, i) => `Vibe (AI) (answer ${i + 1} of 3, maker/long-${x}): `.slice(0, 40)));
    const train = lines.indexOf('Ann: Plan a long train trip');
    if (train < 0) assert.ok(!lines.slice(0, sea).some((l) => l.startsWith('Vibe (AI) (answer')), 'no answer is kept without its question');
});

/** The newest compared question and every slot it kept, each line whole-labelled, ahead of the follow-up `last`. */
function assertGroupKept(lines, question, last, total) {
    assert.ok(lines.join('\n').length <= total, `within ${total} characters: ${lines.join('\n').length}`);
    assert.strictEqual(lines.length, 5, lines.map((l) => l.slice(0, 60)).join('\n'));
    assert.ok(lines[0].startsWith(`Ann: ${question}`), `the question comes first: ${lines[0].slice(0, 60)}`);
    ['a', 'b', 'c'].forEach((x, i) => {
        const line = lines[i + 1];
        const label = `Vibe (AI) (answer ${i + 1} of 3, maker/long-${x}): `;
        assert.ok(line.startsWith(`${label}Long plan from maker/long-${x}: word`), `slot ${i + 1} keeps its label and its start: ${line.slice(0, 80)}`);
        assert.ok(line.length - label.length <= 6000, 'each answer is a bounded prefix');
    });
    assert.ok(lines[4].startsWith(`Ann: ${last}`), `the follow-up comes last: ${lines[4].slice(0, 60)}`);
}

t('oversized-recent-group: a large finished comparison keeps its question and every slot after a short or a long Auto follow-up', async () => {
    const question = 'Plan a huge trip:';
    for (const [username, follow] of [['eve', 'Which is cheaper?'], ['fay', `Compare them for me: ${'detail '.repeat(1100)}`]]) {
        await person(username);
        const first = await h.http('POST', '/api/vibe/ask', { token: ann.token, body: { message: `${question} ${'stop '.repeat(1500)}`, models: ['maker/long-a', 'maker/long-b', 'maker/long-c'], fresh: true } });
        assert.strictEqual(first.status, 201, first.text);
        const answers = await settled(first.body.chat.slug, first.body.message.id);
        assert.deepStrictEqual(answers.map((a) => a.status), ['finished', 'finished', 'finished']);
        const lines = await backOnAuto(first.body.chat.slug, follow);
        assertGroupKept(lines, question, follow.slice(0, 40), 24000);
    }
});

t('real-workflow-cap: the plain reply gets a labelled transcript within chat.member.reply\'s 12000 characters', async () => {
    await person('gil');
    const first = await h.http('POST', '/api/vibe/ask', { token: ann.token, body: { message: 'Plan a long train trip', models: ['maker/long-a', 'maker/long-b', 'maker/long-c'], fresh: true } });
    assert.strictEqual(first.status, 201, first.text);
    const slug = first.body.chat.slug;
    await settled(slug, first.body.message.id);
    const auto = await h.http('POST', '/api/vibe/settings', { token: ann.token, body: { slug, models: [] } });
    assert.strictEqual(auto.status, 200, auto.text);
    const before = inputs.length;
    plainOnly = true;
    try {
        const next = await h.http('POST', '/api/vibe/ask', { token: ann.token, body: { message: 'Which is cheaper?', slug } });
        assert.strictEqual(next.status, 201, next.text);
        assert.match((await vibeReply(slug, next.body.message.id)).text, /Carrying on/);
    } finally { plainOnly = false; }
    const plain = inputs.slice(before).find((p) => p.workflow === 'chat.member.reply');
    assert.ok(plain, 'Vibe fell back to the plain reply');
    // OpenVibe.AI server/workflows/chat.js: chat.member.reply's input_schema has transcript: { maxLength: 12000 }.
    assertGroupKept(plain.input.transcript.split('\n'), 'Plan a long train trip', 'Which is cheaper?', 12000);
});

t('dm-shared-audience: @vibe in a direct conversation never quotes the answers the asker compared in its Vibe chat', async () => {
    await person('ivy');
    const jon = h.addUser('jon', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(jon.id));
    const made = await h.http('POST', '/api/dm/conversations', { token: ann.token, body: { user_ids: [jon.id] } });
    const conv = (made.body.conversation || made.body).id;
    assert.ok(conv, made.text);
    const asker = await h.db.get('SELECT * FROM ctx_users WHERE id = ?', [ann.id]);
    // The conversation's own Vibe chat ("Vibe in your chat with Jon"), where Ann compares models in private.
    const room = await require('../server/chat/internal-vibe').chatFor(asker, { kind: 'dm', id: String(conv), name: 'Jon' });
    const first = await h.http('POST', '/api/vibe/ask', { token: ann.token, body: { message: 'Plan my private Saturday', slug: room.slug, models: ['maker/one', 'maker/two'] } });
    assert.strictEqual(first.status, 201, first.text);
    assert.strictEqual(first.body.chat.slug, room.slug, 'compared in the conversation\'s Vibe chat');
    await settled(room.slug, first.body.message.id);
    const auto = await h.http('POST', '/api/vibe/settings', { token: ann.token, body: { slug: room.slug, models: [] } });
    assert.strictEqual(auto.status, 200, auto.text);

    // @vibe in the conversation: Jon reads the answer, so the prompt holds none of the compared answers.
    const before = prompts.length;
    const delivered = await require('../server/chat/dm-vibe').answer({ id: conv }, { id: 0, message: '@vibe which plan is best?' }, asker);
    assert.ok(delivered && delivered.ai_name === 'Vibe', 'Vibe answered in the conversation');
    const seen = prompts.slice(before).join('\n');
    assert.match(seen, /which plan is best\?/, 'the DM question went to Vibe');
    assert.doesNotMatch(seen, /Plan from maker|answer \d of \d/, 'no compared answer reaches a prompt whose answer the whole conversation reads');

    // The same chat in private, back on Auto: Ann's own answer still reads them.
    const lines = await backOnAuto(room.slug, 'Make the second one shorter');
    assert.ok(lines.includes('Vibe (AI) (answer 2 of 2, maker/two): Plan from maker/two: walk, then lunch'), lines.join('\n'));
});

t('done', async () => { aiClient._setComplete(null); aiClient._setClient(null); await h.close(); });
