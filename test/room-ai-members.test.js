'use strict';
/**
 * AI members of a room (server/rooms/ai-members.js, migrations/0012_room_ai_members.sql): the room's owner adds one;
 * writing @handle makes it answer through OpenVibe.AI's chat.member.reply with the recent messages and the room's
 * notes, as a room message with ai_member_id and its name, live to the room's sockets with a "writing" frame first.
 * Only managers change AI members; only the first one named answers; it never answers itself; the room's daily cap and
 * the switch hold; members can be added by account subject; the openvibe.chat pages show and manage them.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');
// Required after boot(): the server's config reads the environment boot() sets.
let aiClient, aiMembers, config;

const t = suite('room AI members');
const SITE = 'https://openvibe.chat';
let h, ann, bob, cat;
// openvibe.chat pages: the session cookie; a form comes from the site itself; redirects are answers.
const web = async (method, path, u, fields) => {
    const headers = { cookie: `ov_token=${u.token}`, ...(fields ? { 'content-type': 'application/x-www-form-urlencoded', origin: SITE } : {}) };
    const r = await fetch(`${h.base}${path}`, { method, headers, body: fields ? new URLSearchParams(fields).toString() : undefined, redirect: 'manual' });
    return { status: r.status, text: await r.text() };
};
const api = (method, path, u, body) => h.http(method, `/api/chat/rooms${path}`, { token: u && u.token, body });
const calls = [];
const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE } });
    aiClient = require('../server/ai/client');
    aiMembers = require('../server/rooms/ai-members');
    config = require('../server/config');
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    cat = h.addUser('cat', { subject: ids.newId('user') });
    for (const u of [ann, bob, cat]) await h.ctx.upsertUser(h.live.users.get(u.id));
    aiClient._setClient({
        runs: {
            create: async (workflow, input, o) => {
                calls.push({ workflow, input, o });
                return { run: { status: 'succeeded', output: { text: `Rice and lentils, ${input.asked_by}. (${input.memory || 'no notes'})` } } };
            },
        },
    });
    assert.strictEqual((await api('POST', '/', ann, { name: 'Our Kitchen', visibility: 'private' })).status, 201);
    const added = await api('POST', '/our-kitchen/members', ann, { subject: `user:${h.live.users.get(bob.id).subject_id}` });
    assert.strictEqual(added.status, 200, added.text);
    assert.strictEqual(added.body.username, 'bob', 'a member can be added by account subject (what Food knows)');
});

t('only the room\'s owner adds, changes and removes AI members; names are checked', async () => {
    assert.strictEqual((await api('POST', '/our-kitchen/ai-members', bob, { name: 'Pantry' })).status, 403);
    assert.strictEqual((await api('POST', '/our-kitchen/ai-members', ann, { name: '!' })).status, 422);
    const r = await api('POST', '/our-kitchen/ai-members', ann, { name: 'Pantry', persona: 'A cheerful cook', memory: 'Bob is vegetarian' });
    assert.strictEqual(r.status, 201, r.text);
    assert.deepStrictEqual([r.body.name, r.body.handle, r.body.memory], ['Pantry', 'pantry', 'Bob is vegetarian']);
    assert.strictEqual((await api('POST', '/our-kitchen/ai-members', ann, { name: 'pantry' })).status, 409, 'one @pantry per room');
    const seen = await api('GET', '/our-kitchen/ai-members', bob);
    assert.deepStrictEqual(Object.keys(seen.body.ai_members[0]).sort(), ['enabled', 'handle', 'id', 'model', 'name'], 'members see who it is and its model, not its set-up');
    assert.strictEqual((await api('GET', '/our-kitchen/ai-members', ann)).body.ai_members[0].persona, 'A cheerful cook');
    assert.strictEqual((await api('PATCH', `/our-kitchen/ai-members/${r.body.id}`, bob, { memory: 'x' })).status, 403);
});

t('@pantry answers with the recent messages and the room\'s notes, live, attributed to the room', async () => {
    const bobWs = await h.ws({ token: bob.token }); bobWs.sendJson({ type: 'join_room', room: 'our-kitchen' });
    await bobWs.next((m) => m.type === 'room_joined');
    await api('POST', '/our-kitchen/messages', ann, { message: 'home late tonight' });
    const asked = await api('POST', '/our-kitchen/messages', bob, { message: 'hey @Pantry what can we cook?' });
    assert.strictEqual(asked.status, 201);
    await bobWs.next((m) => m.type === 'room_ai_typing' && m.name === 'Pantry');
    const reply = await bobWs.next((m) => m.type === 'room_message' && m.message.ai_member_id);
    assert.deepStrictEqual([reply.message.display_name, reply.message.username, reply.message.user_id], ['Pantry', 'pantry', 0]);
    assert.strictEqual(reply.message.message, 'Rice and lentils, Bob. (Bob is vegetarian)', 'asked_by is the display name');
    const call = calls[calls.length - 1];
    assert.strictEqual(call.workflow, 'chat.member.reply');
    assert.ok(call.input.transcript.includes('Ann: home late tonight') && call.input.transcript.includes('Bob: hey @Pantry'), call.input.transcript);
    assert.deepStrictEqual([call.input.ai_name, call.input.persona, call.input.room], ['Pantry', 'A cheerful cook', 'Our Kitchen']);
    assert.deepStrictEqual(call.o.attribution, { service: 'chat', type: 'room', id: String(reply.message.room_id), label: 'Our Kitchen' });
    const hist = (await api('GET', '/our-kitchen/messages', ann)).body.messages;
    assert.strictEqual(hist[0].display_name, 'Pantry', 'the history names it');
    bobWs.close();
});

t('no answer without a mention, to itself, or past the room\'s day; mentions are whole words', async () => {
    const before = calls.length;
    await api('POST', '/our-kitchen/messages', ann, { message: 'the pantry is empty' });
    await api('POST', '/our-kitchen/messages', ann, { message: 'mail me at x@pantryhouse.com' });
    await settle();
    assert.strictEqual(calls.length, before, 'no @pantry, no answer');
    const members = await aiMembers.list({ id: (await h.db.get("SELECT id FROM rooms WHERE slug = 'our-kitchen'")).id });
    assert.strictEqual(aiMembers.mentioned(members, '@pantry, hi'), members[0]);
    assert.strictEqual(aiMembers.mentioned(members, 'x@pantry'), null);

    const keep = config.ai.memberRepliesPerDay;
    config.ai.memberRepliesPerDay = 1;
    try {
        await api('POST', '/our-kitchen/messages', ann, { message: '@pantry again?' });
        await settle();
        const last = (await api('GET', '/our-kitchen/messages', ann)).body.messages[0];
        assert.match(last.message, /my limit/, 'past the day\'s cap it says so instead of calling AI');
        assert.strictEqual(calls.length, before);
    } finally { config.ai.memberRepliesPerDay = keep; }
});

t('the switch: CHAT_AI_MEMBERS=0 keeps every AI member quiet', async () => {
    const before = calls.length;
    config.ai.members = false;
    try {
        await api('POST', '/our-kitchen/messages', ann, { message: '@pantry are you there?' });
        await settle();
        assert.strictEqual(calls.length, before);
    } finally { config.ai.members = true; }
});

t('CHAT_AI_MEMBER_MAX_WORDS: a room answer is held to the cap at the transport, whatever the model wrote', async () => {
    const { wordCount } = require('../server/chat/internal-vibe');
    const sentence = 'Soak the lentils for an hour, then simmer them slowly with rice and cumin.';   // 14 words
    const long = Array.from({ length: 8 }, () => sentence).join(' ');
    aiClient._setClient({ runs: { create: async () => ({ run: { status: 'succeeded', output: { text: long } } }) } });
    const ask = async (q) => {
        await api('POST', '/our-kitchen/messages', bob, { message: `@pantry ${q}` });
        await settle(300);
        const last = (await api('GET', '/our-kitchen/messages', ann)).body.messages[0];
        assert.ok(last.ai_member_id, 'the member answered');
        return last.message;
    };
    const keep = config.ai.memberMaxWords;
    try {
        config.ai.memberMaxWords = 0;
        assert.strictEqual(await ask('dinner, the long way?'), long, 'unset: the whole answer is posted');
        config.ai.memberMaxWords = 40;
        const held = await ask('dinner, the short way?');
        assert.ok(wordCount(held) <= 40, `at most 40 words, notice included: ${wordCount(held)}`);
        assert.strictEqual(held, `${sentence} ${sentence}\n${aiMembers.HELD_NOTICE}`, 'cut after a whole sentence, then the notice');
    } finally { config.ai.memberMaxWords = keep; }
});

t('CHAT_AI_MEMBER_MAX_WORDS: a cut answer stays whole Markdown, its notice never drawn as code or after a bare list number', async () => {
    const { wordCount } = require('../server/chat/internal-vibe');
    const md = require('../public/web/vibe-md.js');
    const rooms = require('../server/rooms/rooms');
    const user = h.live.users.get(bob.id);
    const room = await rooms.bySlug('our-kitchen');
    const answer = async (out) => {
        aiMembers._reset();
        aiClient._setClient({ runs: { create: async () => ({ run: { status: 'succeeded', output: { text: out } } }) } });
        const message = await rooms.post(room, user, '@pantry how?', { ai: false });
        const reply = await aiMembers.afterPost(room, message, user, { broadcast: () => {} });
        assert.ok(reply && reply.ai_member_id, 'the member answered');
        return reply.message;
    };
    const keep = config.ai.memberMaxWords;
    try {
        config.ai.memberMaxWords = 40;
        const code = 'Here is how to keep the pantry list in a script:\n\n```js\nconst pantry = ["lentils", "rice", "cumin", "onions", "garlic"];\n'
            + 'for (const item of pantry) {\n  console.log("we have", item, "in the pantry today and tomorrow");\n  console.log("check", item, "again next week");\n}\n```\n\nRun it once a week.';
        const inCode = await answer(code);
        assert.ok(wordCount(inCode) <= 40, `at most 40 words, the closing fence included: ${wordCount(inCode)}`);
        assert.ok(inCode.endsWith(`\n\`\`\`\n${aiMembers.HELD_NOTICE}`), `the code block the cut left open is closed before the notice: ${JSON.stringify(inCode)}`);
        assert.ok(md.render(inCode).endsWith(`</code></pre><p>${aiMembers.HELD_NOTICE}</p>`), 'the notice is drawn as a line of its own, not as code');
        const words = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ');
        const before = await answer(`${words}\n\n\`\`\`\n${words}\n\`\`\``);
        assert.strictEqual(before, `${words}\n${aiMembers.HELD_NOTICE}`, 'a code block of which nothing is left goes, rather than an empty one');
        const list = 'Plan:\n1. Soak the lentils for an hour then rinse them twice in cold water and drain them well in a sieve over the sink\n'
            + '2. Simmer them slowly with rice and cumin and a bay leaf until soft and the water is gone\n3. Serve.';
        const inList = await answer(list);
        assert.strictEqual(inList, `${list.split('\n').slice(0, 2).join('\n')}\n${aiMembers.HELD_NOTICE}`, 'no line holding only "2." is left before the notice');
    } finally { config.ai.memberMaxWords = keep; aiMembers._reset(); }
});

t('CHAT_AI_MEMBER_MAX_WORDS: only a fence vibe-md.js draws as a code block is closed, so the notice is never drawn as code', async () => {
    const { wordCount } = require('../server/chat/internal-vibe');
    const md = require('../public/web/vibe-md.js');
    const rooms = require('../server/rooms/rooms');
    const user = h.live.users.get(ann.id);
    const room = await rooms.bySlug('our-kitchen');
    const answer = async (out) => {
        aiMembers._reset();
        rooms._reset();   // the per-person posting rate: these are the room's answers being checked, not its pace
        aiClient._setClient({ runs: { create: async () => ({ run: { status: 'succeeded', output: { text: out } } }) } });
        const message = await rooms.post(room, user, '@pantry how?', { ai: false });
        const reply = await aiMembers.afterPost(room, message, user, { broadcast: () => {} });
        assert.ok(reply && reply.ai_member_id, 'the member answered');
        return reply.message;
    };
    const inCode = (text) => /<code[^>]*>[^<]*\(Shortened/.test(md.render(text));
    const words = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ');
    const keep = config.ai.memberMaxWords;
    try {
        config.ai.memberMaxWords = 40;
        // "````" is text to vibe-md.js: a "```" added after it would open a block holding the notice.
        const quad = await answer(`Here is the note:\n\n\`\`\`\`\n${words} ${words}`);
        assert.ok(!inCode(quad), `the notice is not drawn as code: ${JSON.stringify(quad)}`);
        assert.ok(quad.endsWith(`…\n${aiMembers.HELD_NOTICE}`), JSON.stringify(quad));
        // "```js title" is text too, so the "```" after it opens the block the cut leaves open: that one is closed.
        const titled = await answer(`\`\`\`js title\nx = 1\n\`\`\`\n\n${words} ${words}`);
        assert.ok(!inCode(titled), `the notice is not drawn as code: ${JSON.stringify(titled)}`);
        assert.ok(wordCount(quad) <= 40 && wordCount(titled) <= 40, 'both within 40 words');
    } finally { config.ai.memberMaxWords = keep; aiMembers._reset(); }
});

t('AI is resting: the member says so in AI\'s own words instead of a generic failure', async () => {
    aiClient._setClient({ runs: { create: async () => ({ run: { status: 'failed', error: { code: 'ai.resting', detail: 'AI is resting for a moment' } } }) } });
    await api('POST', '/our-kitchen/messages', ann, { message: '@pantry one more question?' });
    await settle(300);
    const last = (await api('GET', '/our-kitchen/messages', ann)).body.messages[0];
    assert.match(last.message, /AI is resting for a moment/, last.message);
    assert.ok(!/could not answer just now/.test(last.message), last.message);
});

t('the pages: AI messages are badged and not profile links; settings add and remove AI members', async () => {
    const page = await web('GET', '/r/our-kitchen', ann);
    assert.strictEqual(page.status, 200);
    assert.ok(page.text.includes('<span class="oc-name oc-ai-name">Pantry</span> <span class="oc-badge oc-ai"'), 'badged');
    assert.ok(page.text.includes('<code>@pantry</code>'), 'the room says how to ask it');
    const settings = await web('GET', '/r/our-kitchen/settings', ann);
    assert.ok(settings.text.includes('id="oc-ai"') && settings.text.includes('Notes it always knows'));
    // One click adds Vibe, OpenVibe's assistant, as a member anyone can ask with @vibe; then the button goes.
    assert.ok(settings.text.includes('<input type="hidden" name="name" value="Vibe">') && settings.text.includes('Add Vibe</button>'));
    const vibeAdd = await web('POST', '/r/our-kitchen/ai-members', ann, { name: 'Vibe', persona: 'Vibe, OpenVibe\'s assistant' });
    assert.strictEqual(vibeAdd.status, 303, vibeAdd.text.slice(0, 200));
    const vibeMember = (await api('GET', '/our-kitchen/ai-members', ann)).body.ai_members.find((m) => m.handle === 'vibe');
    assert.ok(vibeMember, 'Vibe is a member');
    assert.ok(!(await web('GET', '/r/our-kitchen/settings', ann)).text.includes('Add Vibe</button>'), 'no second Vibe');
    assert.strictEqual((await web('POST', `/r/our-kitchen/ai-members/${vibeMember.id}/delete`, ann, { go: '1' })).status, 303);
    const add = await web('POST', '/r/our-kitchen/ai-members', ann, { name: 'Coach', persona: 'Keeps us honest' });
    assert.strictEqual(add.status, 303, add.text.slice(0, 200));
    const coach = (await api('GET', '/our-kitchen/ai-members', ann)).body.ai_members.find((m) => m.handle === 'coach');
    assert.ok(coach);
    assert.strictEqual((await web('POST', `/r/our-kitchen/ai-members/${coach.id}/delete`, ann, { go: '1' })).status, 303);
    assert.ok(!(await api('GET', '/our-kitchen/ai-members', ann)).body.ai_members.some((m) => m.handle === 'coach'));
});

t.run(async () => { if (aiClient) aiClient._setClient(null); if (h && h.close) await h.close(); });
