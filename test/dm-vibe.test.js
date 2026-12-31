'use strict';
/**
 * @vibe in a direct conversation (2026-11-29; the owner: "it said I could use @vibe from anywhere … but it don't work like
 * that"; the composer's hint says "@vibe can answer here too"). A participant's message that mentions @vibe gets Vibe's
 * answer in the conversation, as Vibe's message (ai_name), with the conversation so far as context; the question and
 * the answer are kept in the asker's "Vibe in your chat with <name>" and count against their allowance; a message
 * without @vibe (or an e-mail like a@vibe.x) asks nothing; the allowance spent says so. The page draws Vibe's message
 * under Vibe's name, never as the asker's.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('dm vibe');
let h, ann, bob, conv, config, vibe, dmVibe;
const asked = [];
const calls = [];   // each run asked of AI, with its workflow: { workflow, input }
let failTurn = false;   // chat.member.turn fails: the plain reply (chat.member.reply) answers
const send = (u, message) => h.http('POST', `/api/dm/conversations/${conv}/messages`, { token: u.token, body: { message } });
const rows = () => h.db.all('SELECT id, sender_id, message, ai_name FROM dm_messages WHERE conversation_id = ? ORDER BY id', [conv]);
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await new Promise((r) => setTimeout(r, 50)); } };

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    config = require('../server/config');
    vibe = require('../server/rooms/vibe');
    dmVibe = require('../server/chat/dm-vibe');
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(ann.id));
    await h.ctx.upsertUser(h.live.users.get(bob.id));
    require('../server/ai/client')._setClient({
        runs: { create: async (workflow, input) => { asked.push(JSON.stringify(input)); calls.push({ workflow, input }); if (failTurn && workflow === 'chat.member.turn') throw new Error('turn down'); return { run: { status: 'succeeded', output: { choices: [{ message: { content: 'The **cube** goes on the map from the [scanner](https://example.org/scan) page.' } }] } } }; } },
    });
    const r = await h.http('POST', '/api/dm/conversations', { token: ann.token, body: { user_ids: [bob.id] } });
    conv = (r.body.conversation || r.body).id;
    assert.ok(conv, r.text);
});

t('a message without @vibe asks nothing; an address like a@vibe.x is not a mention', async () => {
    assert.strictEqual((await send(bob, 'got my first cube on the map just now')).status, 200);
    assert.strictEqual((await send(ann, 'mail me at ann@vibe.example')).status, 200);
    await new Promise((r) => setTimeout(r, 300));
    assert.ok((await rows()).every((m) => !m.ai_name));
    assert.ok(!dmVibe.mentions('ann@vibe.example') && dmVibe.mentions('@vibe wtf') && dmVibe.mentions('hey @Vibe, how?'));
});

t('@vibe: Vibe answers in the conversation, with the conversation as context, kept in the asker\'s Vibe chat', async () => {
    const before = await vibe.repliesToday({ id: ann.id });
    const r = await send(ann, '@vibe how do I put a cube on the map?');
    assert.strictEqual(r.status, 200, r.text);
    const answer = await until(async () => (await rows()).find((m) => m.ai_name));
    assert.ok(answer, 'Vibe answered');
    assert.deepStrictEqual([answer.ai_name, Number(answer.sender_id)], ['Vibe', ann.id], 'Vibe\'s message, sent for the asker');
    assert.strictEqual(answer.message, 'The cube goes on the map from the scanner (https://example.org/scan) page.', 'plain text, the link kept');
    assert.ok(asked.some((x) => x.includes('got my first cube on the map just now') && x.includes('how do I put a cube on the map?')), 'the conversation so far went with the question');
    const room = await h.db.get("SELECT * FROM rooms WHERE owner_id = ? AND assistant_source = ?", [ann.id, `dm:${conv}`]);
    assert.ok(room && /^Vibe in your chat with /.test(room.name), 'kept in "Vibe in your chat with …"');
    assert.strictEqual(await vibe.repliesToday({ id: ann.id }), before + 1, 'counted against the asker\'s allowance');
    // Bob reads it as Vibe's.
    const page = await h.http('GET', `/api/dm/conversations/${conv}/messages?limit=50`, { token: bob.token });
    assert.ok(page.body.messages.some((m) => m.ai_name === 'Vibe'));
});

t('the asker\'s Vibe memory never goes into an answer everyone in the conversation reads', async () => {
    const memory = require('../server/rooms/vibe-memory');
    const a = h.live.users.get(ann.id);
    assert.ok((await memory.add(a, 'Ann is planning a surprise party for Bob', { source: 'you' })).note);
    const room = await h.db.get('SELECT id FROM rooms WHERE owner_id = ? AND assistant_source = ?', [ann.id, `dm:${conv}`]);
    await h.db.run('UPDATE room_ai_members SET memory = ? WHERE room_id = ?', ['Ann hides the party from Bob', room.id]);
    const count = async () => (await rows()).filter((m) => m.ai_name).length;
    for (const fail of [false, true]) {
        failTurn = fail;
        asked.length = 0;
        const had = await count();
        try {
            assert.strictEqual((await send(ann, '@vibe what should we do this weekend?')).status, 200);
            assert.ok(await until(async () => (await count()) > had), 'Vibe answered');
        } finally { failTurn = false; }
        const sent = asked.join('\n');
        assert.ok(sent.includes('what should we do this weekend?'), 'the question went to AI');
        assert.ok(!sent.includes('surprise party') && !sent.includes('hides the party'), fail ? 'the plain reply carries no notes' : 'the prompt carries no notes');
        if (fail) assert.ok(sent.includes('"asked_by":'), 'the plain reply answered');
        if (!fail) assert.ok(sent.includes('- Memory: when they ask you to remember something'), 'the memory stays on: remember still saves');
    }
    await memory.clear(a);
});

t('what the asker says to Vibe in private in "Vibe in your chat with …" never goes into the shared answer', async () => {
    // The chat is the asker's own: they carry on there (a line, a picture), and Vibe's private answer there read their
    // notes. The next @vibe in the conversation is read by everyone in it, so none of that is in its prompt.
    const room = await h.db.get('SELECT * FROM rooms WHERE owner_id = ? AND assistant_source = ?', [ann.id, `dm:${conv}`]);
    const a = h.live.users.get(ann.id);
    const rooms = require('../server/rooms/rooms');
    await rooms.post(room, a, 'just between us: Bob gets a red bike on Saturday https://example.org/bike-receipt.png', { ai: false });
    await rooms.postAsAi(room, { id: (await h.db.get('SELECT id FROM room_ai_members WHERE room_id = ?', [room.id])).id, name: 'Vibe' }, 'Your note says Bob must not hear of the red bike.');
    const count = async () => (await rows()).filter((m) => m.ai_name).length;
    asked.length = 0;
    const had = await count();
    assert.strictEqual((await send(ann, '@vibe any plans for Saturday?')).status, 200);
    assert.ok(await until(async () => (await count()) > had), 'Vibe answered');
    const sent = asked.join('\n');
    assert.ok(sent.includes('any plans for Saturday?'), 'the question went to AI');
    assert.ok(sent.includes('what should we do this weekend?'), 'the conversation itself (and Vibe\'s answers in it) still goes with the question');
    assert.ok(!sent.includes('red bike') && !sent.includes('bike-receipt'), 'the private lines, the private answer and the picture stay in the asker\'s chat');
});

t('long-context-fallback: the plain reply gets the whole question and the newest shared lines, never the private chat', async () => {
    // Five long lines in the conversation, then a short question: the combined post is past 2,000 characters, and the
    // plain reply (chat.member.reply) takes 2,000 of its message. The question goes apart from the conversation's lines.
    const dm = require('../server/chat/dm');
    for (let i = 1; i <= 5; i++) await dm.sendMessage(conv, i % 2 ? bob.id : ann.id, `line${i} ${'x'.repeat(443)}`);
    const count = async () => (await rows()).filter((m) => m.ai_name).length;
    failTurn = true;
    calls.length = 0;
    const had = await count();
    try {
        assert.strictEqual((await send(bob, '@vibe what is the capital of Peru?')).status, 200);
        assert.ok(await until(async () => (await count()) > had), 'Vibe answered');
    } finally { failTurn = false; }
    const reply = calls.filter((c) => c.workflow === 'chat.member.reply').map((c) => c.input);
    assert.strictEqual(reply.length, 1, 'the plain reply answered');
    assert.strictEqual(reply[0].message, '@vibe what is the capital of Peru?', 'the plain reply\'s message is the question, whole');
    const tr = reply[0].transcript;
    assert.ok(tr.includes('line1 ') && tr.indexOf('line1 ') < tr.indexOf('line5 ') && /line5 x+$/.test(tr), 'the conversation\'s lines are its earlier messages, oldest first');
    assert.ok(tr.length <= 12000);
    assert.ok(!tr.includes('capital of Peru'), 'the question is not repeated as an earlier message');
    assert.ok(!/red bike|bike-receipt|surprise party|hides the party|Your note says/.test(JSON.stringify(reply[0])), 'nothing of the asker\'s private chat or notes');
});

t('a long conversation and a long question: the question stays whole, the older lines give way', async () => {
    const dm = require('../server/chat/dm');
    for (let i = 1; i <= 20; i++) await dm.sendMessage(conv, i % 2 ? bob.id : ann.id, `old${i} ${'y'.repeat(494)}`);
    const tail = 'the end of the question, kept?';
    const long = `@vibe ${'z'.repeat(2000 - 6 - tail.length)}${tail}`;
    assert.strictEqual(long.length, 2000);
    calls.length = 0;
    const count = async () => (await rows()).filter((m) => m.ai_name).length;
    const had = await count();
    assert.strictEqual((await send(bob, long)).status, 200);
    assert.ok(await until(async () => (await count()) > had), 'Vibe answered');
    const turn = JSON.stringify(calls.filter((c) => c.workflow === 'chat.member.turn').map((c) => c.input));
    assert.ok(turn.includes(tail), 'the question\'s last words reach the turn');
    assert.ok(turn.includes('old20 ') && !turn.includes('old1 '), 'the newest lines kept, the oldest gone');
    const posted = await h.db.get("SELECT m.message FROM room_messages m JOIN rooms r ON r.id = m.room_id WHERE r.owner_id = ? AND r.assistant_source = ? AND m.ai_member_id IS NULL ORDER BY m.id DESC LIMIT 1", [bob.id, `dm:${conv}`]);
    assert.ok(posted && posted.message.length <= 12000 && posted.message.endsWith(tail), 'the post in the asker\'s chat ends with the question');
    const { newest } = require('../server/chat/dm-vibe');
    assert.deepStrictEqual(newest(['aa', 'bb', 'cc'], 5), ['bb', 'cc']);
    assert.deepStrictEqual(newest(['aa', 'bb', 'cc'], 4), ['cc']);
    assert.deepStrictEqual(newest(['aa', 'bb', 'cc'], 8), ['aa', 'bb', 'cc']);
});

t('the allowance spent: one line says so', async () => {
    const was = config.ai.vibeRepliesPerDay;
    config.ai.vibeRepliesPerDay = 0;
    try {
        await send(bob, '@vibe again?');
        const said = await until(async () => (await rows()).find((m) => m.ai_name && /free answers/.test(m.message)));
        assert.ok(said, 'says the allowance is spent');
    } finally { config.ai.vibeRepliesPerDay = was; }
});

t('the page draws Vibe\'s message as Vibe\'s, bubbles or lines', async () => {
    const pages = require('../server/web/pages');
    const html = typeof pages.dmMessage === 'function' ? pages.dmMessage({ id: 9, sender_id: ann.id, ai_name: 'Vibe', message: 'hi', created_at: '2026-11-29 02:21:00' }, { id: ann.id }, 'bubbles') : null;
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'web', 'pages.js'), 'utf8');
    assert.ok(src.includes('<li class="oc-bubble-row oc-bubble-ai"') && src.includes('<span class="oc-ai-tag">AI</span>'), 'Vibe\'s bubble with its tag');
    if (html) assert.ok(!html.includes('oc-bubble-mine') && html.includes('Vibe'), 'never the asker\'s own bubble');
    const client = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'web', 'chat.js'), 'utf8');
    assert.ok(client.includes("if (feedEl && feedEl.classList.contains('oc-bubbles')) return dmBubble(m);"), 'a message sent or arriving is a bubble like the rest');
});

t.run(async () => { require("../server/ai/client")._setClient(null); if (h && h.close) await h.close(); });
