'use strict';
/**
 * A visitor who writes again while Vibe is answering is answered too: when the running turn ends, Vibe looks for a
 * visitor message newer than what it read and answers once more. Two calls at once still make one turn. The support
 * page and the inbox's reply box keep the words of a message that did not send, and say why.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('support inbox: a message written while Vibe answers');
const SITE = 'https://openvibe.chat';
let h, inboxes, actorModule, ann, carol, inbox;

const agentsApi = (method, path, u, body) => h.http(method, `/api/chat/inboxes${path}`, { token: u && u.token, body });
const widget = (method, path, body, headers) => fetch(`${h.base}/api/chat/widget/inbox/${inbox.id}${path}`, {
    method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined,
}).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
const visitorMessages = async (token) => ((await widget('GET', `/messages?token=${token}`)).body || {}).messages || [];
const form = (path, u, message) => fetch(`${h.base}${path}`, {
    method: 'POST', redirect: 'manual',
    headers: { cookie: `ov_token=${u.token}`, 'content-type': 'application/x-www-form-urlencoded', origin: SITE },
    body: new URLSearchParams({ message }).toString(),
}).then(async (r) => ({ status: r.status, text: await r.text() }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label) {
    for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await sleep(50); }
    throw new Error(`timed out: ${label}`);
}

/** An Actor stand-in whose turns wait for `release()` while `hold` is on. */
function heldActor() {
    const turns = [];
    let open = null;
    const gate = { hold: true, release: () => {} };
    return {
        turns, gate,
        async turn(args) {
            turns.push(args);
            if (gate.hold) await new Promise((r) => { open = r; gate.release = () => { gate.hold = false; open(); }; });
            return { pending: false, taskId: `tsk_test_${turns.length}`, answer: `Answer ${turns.length}.`, costUsd: 0, latencyMs: 1 };
        },
    };
}

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_INBOX_POSTS_PER_MINUTE: '500' } });
    inboxes = require('../server/inbox/inbox');
    actorModule = require('../server/inbox/actor');
    ann = h.addUser('ann', { subject: ids.newId('user') });
    carol = h.addUser('carol', { subject: ids.newId('user') });
    for (const u of [ann, carol]) await h.ctx.upsertUser(h.live.users.get(u.id));
    const made = await agentsApi('POST', '', ann, { name: 'Acme', ai_instructions: 'We ship worldwide in 3-5 days.' });
    assert.strictEqual(made.status, 201, made.text);
    inbox = made.body.inbox;
});

t('a question sent while Vibe answers "hi" is answered when that answer is done', async () => {
    const actor = heldActor();
    actorModule._setActor(actor);
    try {
        const token = (await widget('POST', '/visit', {})).body.token;
        await widget('POST', '/messages', { token, message: 'hi' });
        await until(() => actor.turns.length === 1, 'the first turn starts');
        await widget('POST', '/messages', { token, message: 'Where is my order 4417?' });
        await sleep(100);
        assert.strictEqual(actor.turns.length, 1, 'one turn at a time');
        actor.gate.release();
        const said = await until(async () => {
            const m = (await visitorMessages(token)).filter((x) => x.author === 'ai');
            return m.length >= 2 ? m : null;
        }, 'Vibe answers the question too');
        assert.strictEqual(actor.turns.length, 2, 'one more turn, for the newer message');
        assert.ok(actor.turns[1].task.includes('Where is my order 4417?'), 'the second turn reads the question');
        assert.deepStrictEqual(said.map((m) => m.body), ['Answer 1.', 'Answer 2.']);
        await sleep(100);
        assert.strictEqual(actor.turns.length, 2, 'and nothing runs after that');
    } finally { actorModule._setActor(null); }
});

t('two calls at once make one turn, and nothing more when nothing new came', async () => {
    const actor = heldActor();
    actor.gate.hold = false;
    actorModule._setActor(actor);
    try {
        const token = (await widget('POST', '/visit', {})).body.token;
        await widget('POST', '/messages', { token, message: 'Do you ship to Canada?' });
        await until(async () => (await visitorMessages(token)).some((x) => x.author === 'ai'), 'Vibe answers');
        const cid = (await widget('GET', `/messages?token=${token}`)).body.conversation.id;
        const before = actor.turns.length;
        const row = await inboxes.get(inbox.id);
        await Promise.all([inboxes.aiAnswer(row, cid, { awaitAi: true }), inboxes.aiAnswer(row, cid, { awaitAi: true })]);
        await sleep(100);
        assert.strictEqual(actor.turns.length, before + 1, 'one turn for the two calls');
    } finally { actorModule._setActor(null); }
});

t('a support page message that did not send comes back in the box with the reason', async () => {
    actorModule._setActor({ async turn() { return { pending: false, taskId: 'tsk_x', answer: 'Noted.', costUsd: 0 }; } });
    try {
        const as = { authorization: `Bearer ${carol.token}` };
        const token = (await widget('POST', '/visit', {}, as)).body.token;
        await widget('POST', '/messages', { token, message: 'Hello from the site' }, as);
        const cid = (await widget('GET', `/messages?token=${token}`, null, as)).body.conversation.id;
        const words = 'My order came broken.\n-----------\nWhat can I do?';
        const r = await form(`/support/${cid}`, carol, words);
        assert.strictEqual(r.status, 422, 'the page answers with the refusal, not a redirect to an empty box');
        assert.ok(r.text.includes('That looks like spam'), 'the reason is on the page');
        assert.ok(r.text.includes('My order came broken.\n-----------\nWhat can I do?</textarea>'), 'the words are still in the box');
        assert.ok(!(await visitorMessages(token)).some((m) => m.body.includes('came broken')), 'and nothing was sent');
        const ok = await form(`/support/${cid}`, carol, 'My order came broken. What can I do?');
        assert.strictEqual(ok.status, 303, 'a message that sends still goes back to the page');
    } finally { actorModule._setActor(null); }
});

t('an inbox reply that did not send comes back in the box with the reason', async () => {
    actorModule._setActor({ async turn() { return { pending: false, taskId: 'tsk_y', answer: 'One moment.', costUsd: 0 }; } });
    const token = (await widget('POST', '/visit', {})).body.token;
    await widget('POST', '/messages', { token, message: 'Need a person' });
    await widget('POST', '/handoff', { token });
    const cid = (await widget('GET', `/messages?token=${token}`)).body.conversation.id;
    const real = inboxes.agentPost;
    inboxes.agentPost = async () => { throw new Error('the database went away'); };
    try {
        const r = await form(`/inbox/${inbox.id}/c/${cid}`, ann, 'We will send a new one today & tell you <soon>.');
        assert.strictEqual(r.status, 503, 'the page answers with the failure, not a redirect to an empty box');
        assert.ok(r.text.includes('That did not send. Please try again.'), 'the reason is under the box');
        assert.ok(r.text.includes('>We will send a new one today &amp; tell you &lt;soon&gt;.</textarea>'), 'the words are still in the box, escaped');
        assert.ok(r.text.includes(`data-conv="${cid}"`), 'on the same conversation');
    } finally { inboxes.agentPost = real; }
    const refused = await form(`/inbox/${inbox.id}/c/${cid}`, ann, '   ');
    assert.strictEqual(refused.status, 422);
    assert.ok(refused.text.includes('Write something first'), 'a refusal says its own reason');
    const sent = await form(`/inbox/${inbox.id}/c/${cid}`, ann, 'A new one is on its way.');
    assert.strictEqual(sent.status, 303, 'a reply that sends still goes back to the conversation');
    actorModule._setActor(null);
});

t.run();
