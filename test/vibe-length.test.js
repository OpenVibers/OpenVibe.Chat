'use strict';
/**
 * CHAT_VIBE_CHAT_MAX_WORDS (server/rooms/vibe-length.js, plan 266): Vibe's answers in a person's own Vibe chat are held
 * to the cap at the transport, whatever the model wrote: the posted answer, the text as it streams, a stopped answer and
 * each model's answer in a comparison. Off unless set; a room's AI member is not held by it (the room cap is its own).
 */
const assert = require('assert');
const http = require('http');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('vibe length');
let h, ann, ai, config, aiClient, aiMembers, vibeLength, wordCount;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const SENTENCE = 'Soak the lentils for an hour, then simmer them slowly with rice and cumin.';   // 14 words
const LONG = Array.from({ length: 8 }, () => SENTENCE).join(' ');
// What the stand-in AI writes: these pieces, one every `gap` ms, then the whole of them as the run's answer.
let pieces = [];
let gap = 0;

t('boot', async () => {
    ai = http.createServer((req, res) => {
        req.resume();
        req.on('end', async () => {
            const cancel = /^\/api\/v1\/runs\/(run_\w+)\/cancel$/.exec(req.url);
            const whole = pieces.join('');
            const run = { id: 'run_len1', status: cancel ? 'cancelled' : 'succeeded', output: { text: whole, choices: [{ index: 0, message: { role: 'assistant', content: whole }, finish_reason: 'stop' }] } };
            if (cancel || !/stream=1/.test(req.url)) { res.writeHead(201, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ run })); }
            res.writeHead(200, { 'content-type': 'text/event-stream', 'x-openvibe-run-id': 'run_len1' });
            let closed = false;
            res.on('close', () => { closed = true; });
            for (const p of pieces) {
                if (closed) return;
                res.write(`event: delta\ndata: ${JSON.stringify({ text: p })}\n\n`);
                await pause(gap);
            }
            if (!closed) { res.write(`event: run\ndata: ${JSON.stringify({ run })}\n\n`); res.end(); }
        });
    });
    await new Promise((r) => ai.listen(0, '127.0.0.1', r));
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    config = require('../server/config');
    config.ai.internalUrl = `http://127.0.0.1:${ai.address().port}`;
    aiClient = require('../server/ai/client');
    aiClient._reset();
    aiClient._setTokens({ getToken: async () => 'chat-ai-token' });
    aiMembers = require('../server/rooms/ai-members');
    vibeLength = require('../server/rooms/vibe-length');
    ({ wordCount } = require('../server/chat/internal-vibe'));
    ann = h.addUser('ann', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(ann.id));
});

/** One question in a new Vibe chat → the frames its sockets got and the posted answer. */
async function ask(text, { stopAfter = 0 } = {}) {
    const vibe = require('../server/rooms/vibe');
    const rooms = require('../server/rooms/rooms');
    rooms._reset();
    aiMembers._reset();
    const user = h.live.users.get(ann.id);
    const room = await vibe.createRoom(user, text);
    const message = await rooms.post(room, user, text, { ai: false });
    const frames = [];
    const answer = aiMembers.afterPost(room, message, user, { broadcast: (f) => frames.push(f) });
    if (stopAfter) { await pause(stopAfter); assert.strictEqual(aiMembers.stop(room.id), true, 'stopped while writing'); }
    const reply = await answer;
    assert.ok(reply && reply.ai_member_id, 'Vibe answered');
    const stored = await h.db.get('SELECT message FROM room_messages WHERE id = ?', [reply.id]);
    return { reply: stored.message, deltas: frames.filter((f) => f.type === 'room_ai_delta').map((f) => f.text) };
}

t('off unless set: the whole answer is posted and streamed', async () => {
    assert.strictEqual(config.ai.vibeChatMaxWords, 0, 'CHAT_VIBE_CHAT_MAX_WORDS unset');
    pieces = LONG.split(/(?<=\.) /).map((s) => `${s} `);
    gap = 130;
    const { reply, deltas } = await ask('dinner, the long way?');
    assert.strictEqual(reply, LONG);
    assert.ok(deltas.some((d) => wordCount(d) > 40), 'the stream showed more than 40 words');
});

t('set: the posted answer and every streamed step are held to the cap, the notice counted in it', async () => {
    const keep = config.ai.vibeChatMaxWords;
    try {
        config.ai.vibeChatMaxWords = 40;
        const { reply, deltas } = await ask('dinner, the short way?');
        assert.ok(wordCount(reply) <= 40, `at most 40 words, got ${wordCount(reply)}`);
        assert.strictEqual(reply, `${SENTENCE} ${SENTENCE}\n${vibeLength.NOTICE}`, 'cut after a whole sentence, then the notice');
        assert.ok(deltas.length >= 2, `streamed in steps (${deltas.length})`);
        for (const d of deltas) assert.ok(wordCount(d) <= 40, `a streamed step past the cap: ${wordCount(d)} words`);
    } finally { config.ai.vibeChatMaxWords = keep; }
});

t('set: a cut inside a code block closes it, so the notice is not drawn as code', async () => {
    const md = require('../public/web/vibe-md.js');
    const keep = config.ai.vibeChatMaxWords;
    try {
        config.ai.vibeChatMaxWords = 30;
        const line = 'console.log("we have lentils and rice and cumin in the pantry today");\n';
        pieces = ['Here is a script:\n\n```js\n', ...Array.from({ length: 6 }, () => line), '```\n\nRun it weekly.'];
        gap = 0;
        const { reply } = await ask('a pantry script?');
        assert.ok(wordCount(reply) <= 30, `at most 30 words, the closing fence too: ${wordCount(reply)}`);
        assert.ok(reply.endsWith(`\n\`\`\`\n${vibeLength.NOTICE}`), JSON.stringify(reply));
        assert.ok(md.render(reply).endsWith(`</code></pre><p>${vibeLength.NOTICE}</p>`), 'the notice is a line of its own');
    } finally { config.ai.vibeChatMaxWords = keep; }
});

t('set: a stopped answer is held too, and still reads as stopped', async () => {
    const keep = config.ai.vibeChatMaxWords;
    try {
        config.ai.vibeChatMaxWords = 20;
        pieces = Array.from({ length: 60 }, (_, i) => `word${i} `);
        gap = 15;
        const { reply, deltas } = await ask('write me a long list', { stopAfter: 600 });
        assert.ok(reply.endsWith(aiMembers.STOPPED_MARK), JSON.stringify(reply));
        assert.ok(wordCount(reply) <= 20, `at most 20 words, the stopped mark too: ${wordCount(reply)} in ${JSON.stringify(reply)}`);
        assert.match(reply, /^word0 word1 /);
        for (const d of deltas) assert.ok(wordCount(d) <= 20, `a streamed step past the cap: ${wordCount(d)}`);
    } finally { config.ai.vibeChatMaxWords = keep; }
});

t('set: once the stream is cut, the steps after it are not cut again (Chat\'s one event loop)', async () => {
    // Each step was counted and cut afresh: up to 8000 characters every DELTA_MS for an answer that could not show
    // more, which kept the event loop busy (a cap of 300: 14% for one answer, 59% for four at once).
    const internal = require('../server/chat/internal-vibe');
    const capWords = internal.capWords;
    const realNow = Date.now;
    const keep = config.ai.vibeChatMaxWords;
    let cuts = 0;
    try {
        config.ai.vibeChatMaxWords = 20;
        pieces = Array.from({ length: 60 }, (_, i) => `word${i} `);
        gap = 0;
        let clock = realNow();
        Date.now = () => (clock += 121);   // the clock moved on: every step of the stream is past DELTA_MS
        internal.capWords = (...args) => { cuts += 1; return capWords(...args); };
        const { reply, deltas } = await ask('a long list, fast');
        Date.now = realNow;
        internal.capWords = capWords;
        assert.ok(deltas.length >= 2, `streamed in steps (${deltas.length})`);
        for (const d of deltas) assert.ok(wordCount(d) <= 20, `a streamed step past the cap: ${wordCount(d)}`);
        assert.ok(wordCount(reply) <= 20 && reply.endsWith(vibeLength.NOTICE), JSON.stringify(reply));
        // One cut for the stream, then the posted answer's (a word fewer when a closing fence would not fit).
        assert.ok(cuts <= 3, `the 60-step answer was cut ${cuts} times`);
    } finally { Date.now = realNow; internal.capWords = capWords; config.ai.vibeChatMaxWords = keep; }
});

t('set: a new tool round streams afresh, not the cut of the round before', () => {
    const keep = config.ai.vibeChatMaxWords;
    try {
        config.ai.vibeChatMaxWords = 20;
        const hold = vibeLength.streamer();
        const first = Array.from({ length: 30 }, (_, i) => `one${i}`).join(' ');
        const cut = hold(first);
        assert.ok(wordCount(cut) <= 20 && cut.startsWith('one0 '), cut);
        assert.strictEqual(hold(`${first} more and more`), cut, 'the same text going on shows the same cut');
        assert.strictEqual(hold('Looking that up now.'), 'Looking that up now.', 'the next round is its own text');
        const second = Array.from({ length: 30 }, (_, i) => `two${i}`).join(' ');
        assert.ok(hold(second).startsWith('two0 ') && wordCount(hold(second)) <= 20, 'and is held to the cap itself');
    } finally { config.ai.vibeChatMaxWords = keep; }
});

t('set: each model\'s answer in a comparison is held', async () => {
    const compare = require('../server/rooms/vibe-compare');
    const vibe = require('../server/rooms/vibe');
    const user = h.live.users.get(ann.id);
    const room = await vibe.createRoom(user, 'Compare fixture');
    const keep = config.ai.vibeChatMaxWords;
    aiClient._setComplete(async () => ({ text: LONG, provider: 'test', cost_usd: 0, ms: 0, run_id: 'run_cmp' }));
    try {
        config.ai.vibeChatMaxWords = 40;
        require('../server/rooms/rooms')._reset();
        const asked = await compare.ask(room, user, 'dinner, two ways?', ['maker/one', 'maker/two']);
        let got = null;
        for (let i = 0; i < 80; i++) {
            got = (await compare.answers(room, [asked.id])).get(Number(asked.id));
            if (got && got.every((a) => a.status !== 'writing')) break;
            await pause(25);
        }
        assert.deepStrictEqual(got.map((a) => [a.model, a.status]), [['maker/one', 'finished'], ['maker/two', 'finished']]);
        for (const a of got) assert.strictEqual(a.text, `${SENTENCE} ${SENTENCE}\n${vibeLength.NOTICE}`);
    } finally { config.ai.vibeChatMaxWords = keep; aiClient._setComplete(null); }
});

t('a room\'s AI member is not held by the Vibe chat cap', async () => {
    const api = (method, path, body) => h.http(method, `/api/chat/rooms${path}`, { token: ann.token, body });
    assert.strictEqual((await api('POST', '/', { name: 'Our Pantry', visibility: 'private' })).status, 201);
    assert.strictEqual((await api('POST', '/our-pantry/ai-members', { name: 'Pantry' })).status, 201);
    const rooms = require('../server/rooms/rooms');
    const room = await rooms.bySlug('our-pantry');
    const user = h.live.users.get(ann.id);
    const keep = config.ai.vibeChatMaxWords;
    try {
        config.ai.vibeChatMaxWords = 20;
        pieces = [LONG];
        rooms._reset();
        aiMembers._reset();
        const message = await rooms.post(room, user, '@pantry dinner?', { ai: false });
        const reply = await aiMembers.afterPost(room, message, user, { broadcast: () => {} });
        assert.strictEqual(reply && reply.message, LONG);
    } finally { config.ai.vibeChatMaxWords = keep; }
});

t.run(async () => { aiClient._reset(); if (h && h.close) await h.close(); await new Promise((r) => ai.close(r)); });
