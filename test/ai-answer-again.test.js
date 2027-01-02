'use strict';
/**
 * A message sent while Vibe (or a room's AI member) is still answering is answered too (server/rooms/ai-members.js
 * afterPost, answerAgain): the call that finds an answer running marks the room, and when that answer ends the newest
 * message written after the history it read gets an answer of its own. The first answer is held open by the fake AI
 * below, so the second message really comes while it is written. Two calls at once still make one answer; the same
 * message again, or one deleted (or edited to name no member) while it waited, gets none.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('AI members: a message written while an answer is written');
let h, aiClient, aiMembers, ann, bob, vibeSlug;
const turns = [];
// While `gate.hold` is on, each chat.member.turn waits for gate.release(); every answer says which turn it was.
const gate = { hold: false, waiters: [], release() { this.hold = false; for (const w of this.waiters.splice(0)) w(); } };
const say = (content) => ({ choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label) {
    for (let i = 0; i < 120; i++) { const v = await fn(); if (v) return v; await sleep(25); }
    throw new Error(`timed out: ${label}`);
}
const api = (method, path, u, body) => h.http(method, `/api/chat/rooms${path}`, { token: u.token, body });
const aiMessages = async (slug, u = ann) => ((await api('GET', `/${slug}/messages`, u)).body.messages || []).filter((m) => m.ai_member_id).map((m) => m.message).reverse();
const asked = (i) => { const m = turns[i].input.messages; return JSON.stringify(m[m.length - 1].content); };

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    aiClient = require('../server/ai/client');
    aiMembers = require('../server/rooms/ai-members');
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    for (const u of [ann, bob]) await h.ctx.upsertUser(h.live.users.get(u.id));
    aiClient._setClient({
        runs: {
            create: async (workflow, input) => {
                if (workflow !== 'chat.member.turn') return { run: { status: 'succeeded', output: { text: 'plain' } } };
                turns.push({ input: JSON.parse(JSON.stringify(input)) });
                const n = turns.length;
                if (gate.hold) await new Promise((r) => gate.waiters.push(r));
                return { run: { status: 'succeeded', output: say(`Answer ${n}.`) } };
            },
        },
    });
    assert.strictEqual((await api('POST', '/', ann, { name: 'Kitchen Two', visibility: 'public' })).status, 201);
    assert.strictEqual((await api('POST', '/kitchen-two/ai-members', ann, { name: 'Pantry' })).status, 201);
    assert.strictEqual((await api('POST', '/kitchen-two/join', bob, {})).status, 200);
});

t('Vibe: a question sent while "hi" is answered gets its own answer when that one is done', async () => {
    gate.hold = true;
    const before = turns.length;
    const first = await h.http('POST', '/api/chat/vibe', { token: ann.token, body: { message: 'hi' } });
    assert.strictEqual(first.status, 201, first.text);
    const slug = first.body.room.slug;
    vibeSlug = slug;
    await until(() => turns.length === before + 1, 'the first answer starts');
    const start = before;
    const second = await api('POST', `/${slug}/messages`, ann, { message: 'What is the capital of Peru?' });
    assert.strictEqual(second.status, 201, second.text);
    await sleep(150);
    assert.strictEqual(turns.length, start + 1, 'one answer at a time');
    gate.release();
    const said = await until(async () => { const m = await aiMessages(slug); return m.length >= 2 ? m : null; }, 'Vibe answers the question too');
    assert.strictEqual(turns.length, start + 2, 'one more answer, for the newer message');
    assert.ok(asked(start + 1).includes('What is the capital of Peru?'), 'the second answer is to the question');
    assert.deepStrictEqual(said, [`Answer ${start + 1}.`, `Answer ${start + 2}.`]);
    await sleep(150);
    assert.strictEqual(turns.length, start + 2, 'and nothing runs after that');
});

t('a room: two calls at once make one answer; the message the answer read, sent again, makes none', async () => {
    const room = await h.db.get("SELECT * FROM rooms WHERE slug = 'kitchen-two'");
    const user = await h.db.get('SELECT * FROM ctx_users WHERE id = ?', [ann.id]);
    const posted = await require('../server/rooms/rooms').post(room, user, '@pantry what is for lunch?', { ai: false });
    gate.hold = true;
    const start = turns.length;
    const runs = [aiMembers.afterPost(room, posted, user, { later: true }), aiMembers.afterPost(room, posted, user, { later: true })];
    await until(() => turns.length > start, 'an answer starts');
    await sleep(150);
    assert.strictEqual(turns.length, start + 1, 'two calls at once start one answer');
    // The very same message once more while it is answered (a retry of the same send): the answer already read it.
    const again = await aiMembers.afterPost(room, posted, user, { later: true });
    assert.strictEqual(again, null, 'it waits on the running answer');
    gate.release();
    const done = await Promise.all(runs);
    assert.strictEqual(done.filter(Boolean).length, 1, 'one of the two calls answered');
    await sleep(200);
    assert.strictEqual(turns.length, start + 1, 'one answer, and no second one for a message it read');
    assert.deepStrictEqual(await aiMessages('kitchen-two'), [`Answer ${start + 1}.`]);
});

t('a room: a message deleted while it waited is not answered; one still there is, once', async () => {
    gate.hold = true;
    const start = turns.length;
    const had = (await aiMessages('kitchen-two')).length;
    assert.strictEqual((await api('POST', '/kitchen-two/messages', ann, { message: '@pantry soup ideas?' })).status, 201);
    await until(() => turns.length === start + 1, 'the first answer starts');
    const gone = await api('POST', '/kitchen-two/messages', bob, { message: '@pantry and bread?' });
    assert.strictEqual(gone.status, 201, gone.text);
    await sleep(100);
    assert.strictEqual((await api('DELETE', `/kitchen-two/messages/${gone.body.id || gone.body.message.id}`, bob)).status < 300, true, 'bob takes it back');
    gate.release();
    await until(async () => (await aiMessages('kitchen-two')).length === had + 1, 'the first answer is posted');
    await sleep(200);
    assert.strictEqual(turns.length, start + 1, 'the deleted message gets no answer');

    gate.hold = true;
    assert.strictEqual((await api('POST', '/kitchen-two/messages', ann, { message: '@pantry pasta?' })).status, 201);
    await until(() => turns.length === start + 2, 'the next answer starts');
    assert.strictEqual((await api('POST', '/kitchen-two/messages', bob, { message: '@pantry with tomatoes?' })).status, 201);
    assert.strictEqual((await api('POST', '/kitchen-two/messages', bob, { message: '@pantry or cream?' })).status, 201);
    await sleep(100);
    gate.release();
    await until(async () => (await aiMessages('kitchen-two')).length === had + 3, 'the newest waiting message is answered');
    assert.ok(asked(start + 2).includes('or cream?'), 'the answer is to the newest message, which read both');
    await sleep(200);
    assert.strictEqual(turns.length, start + 3, 'one more answer for the two messages, not two');
});

t('a room: of two waiting messages only the newest is taken back; the older one is still answered, once', async () => {
    gate.hold = true;
    const start = turns.length;
    const had = (await aiMessages('kitchen-two')).length;
    assert.strictEqual((await api('POST', '/kitchen-two/messages', ann, { message: '@pantry rice?' })).status, 201);
    await until(() => turns.length === start + 1, 'the first answer starts');
    assert.strictEqual((await api('POST', '/kitchen-two/messages', ann, { message: '@pantry brown or white?' })).status, 201);
    const gone = await api('POST', '/kitchen-two/messages', bob, { message: '@pantry or noodles?' });
    assert.strictEqual(gone.status, 201, gone.text);
    await sleep(100);
    assert.strictEqual((await api('DELETE', `/kitchen-two/messages/${gone.body.id || gone.body.message.id}`, bob)).status < 300, true, 'bob takes back only the newest');
    gate.release();
    await until(async () => (await aiMessages('kitchen-two')).length === had + 2, 'the older waiting message is answered');
    assert.ok(asked(start + 1).includes('brown or white?'), 'the answer is to the older message, which is still there');
    assert.ok(!asked(start + 1).includes('or noodles?'), 'not to the one taken back');
    await sleep(200);
    assert.strictEqual(turns.length, start + 2, 'one more answer, not one per waiting message');
});

t('a room: a waiting message edited so it names no member is passed over; the older one that still asks is answered', async () => {
    require('../server/rooms/rooms')._reset();   // the per-person 6-in-10-s room limit: the cases above posted that many
    gate.hold = true;
    const start = turns.length;
    const had = (await aiMessages('kitchen-two')).length;
    assert.strictEqual((await api('POST', '/kitchen-two/messages', ann, { message: '@pantry beans?' })).status, 201);
    await until(() => turns.length === start + 1, 'the first answer starts');
    assert.strictEqual((await api('POST', '/kitchen-two/messages', ann, { message: '@pantry black or red?' })).status, 201);
    const edited = await api('POST', '/kitchen-two/messages', bob, { message: '@pantry or lentils?' });
    assert.strictEqual(edited.status, 201, edited.text);
    await sleep(100);
    const id = edited.body.id || edited.body.message.id;
    const patch = await api('PATCH', `/kitchen-two/messages/${id}`, bob, { message: 'never mind, lentils it is' });
    assert.strictEqual(patch.status, 200, patch.text);
    assert.strictEqual(patch.body.message.message, 'never mind, lentils it is', 'bob edits the mention away; the message stands');
    gate.release();
    await until(async () => (await aiMessages('kitchen-two')).length === had + 2, 'the older waiting message is answered');
    assert.ok(asked(start + 1).includes('black or red?'), 'the answer is to the older message, which still asks');
    await sleep(200);
    assert.strictEqual(turns.length, start + 2, 'one more answer, none for the edited message');
});

t('an agent room: a link viewer with no role there, who wrote while the answer was written, gets an answer too', async () => {
    // The stored room is private and the viewer (bob) has no role in it; agent-room-view.js lets him post through the
    // stream's link (rooms.post agentView), so his message that waited is answered on the same terms as his first.
    const agentRoom = require('../server/chat/agent-room');
    const view = require('../server/chat/agent-room-view');
    const rooms = require('../server/rooms/rooms');
    for (const u of [ann, bob]) h.netModules.subjects.add(u.subject_id);
    const id = ids.newId('agent_stream');
    const room = await agentRoom.ensureRoom(`agent:${id}`, { name: 'Agent desk', subject: ann.subject_id, visibility: 'public' });
    assert.strictEqual(room.visibility, 'private');
    assert.strictEqual((await api('POST', `/${room.slug}/ai-members`, ann, { name: 'Pilot' })).status, 201);
    const bobRow = await h.db.get('SELECT * FROM ctx_users WHERE id = ?', [bob.id]);
    const seen = await rooms.access(room, bobRow);
    assert.strictEqual(seen.role, null, 'bob has no role in the stored room');
    assert.strictEqual(seen.read, false, 'and could not read it but through the link');
    // Each answer the posts start (rooms.post calls ai-members.afterPost after the insert), so the test waits on the
    // second one having been kept behind the running answer, not on time.
    const started = [];
    const original = aiMembers.afterPost;
    aiMembers.afterPost = (...args) => { const p = original(...args); started.push({ deps: args[3], p }); return p; };
    view._setAccessCheck(async () => 'public');
    try {
        gate.hold = true;
        const start = turns.length;
        const post = (message) => h.http('POST', `/api/chat/agent-rooms/${id}/messages`, { token: bob.token, body: { message } });
        const first = await post('@pilot is the build green?');
        assert.strictEqual(first.status, 201, first.text);
        await until(() => turns.length === start + 1, 'the first answer starts');
        const second = await post('@pilot and the deploy?');
        assert.strictEqual(second.status, 201, second.text);
        await until(() => started.length === 2, 'the second post asks for its answer');
        assert.strictEqual(started[1].deps.agentView, true, 'as a post through the agent view');
        assert.strictEqual(await started[1].p, null, 'it waits on the running answer');
        assert.strictEqual(turns.length, start + 1, 'one answer at a time');
        gate.release();
        assert.ok(await started[0].p, 'the first message is answered');
        const said = await until(async () => {
            const m = (await rooms.history(room, { limit: 50 })).filter((x) => x.ai_member_id).map((x) => x.message);
            return m.length >= 2 ? m : null;
        }, 'the waiting message is answered too');
        assert.deepStrictEqual(said.slice(-2).sort(), [`Answer ${start + 1}.`, `Answer ${start + 2}.`].sort());
        assert.ok(asked(start + 1).includes('and the deploy?'), 'the second answer is to the message that waited');
        assert.strictEqual(turns.length, start + 2, 'one more answer, for that message');
    } finally {
        aiMembers.afterPost = original;
        view._setAccessCheck(null);
        gate.release();
    }
});

t('Vibe: a line written in the chat while a shared @vibe answer (a DM) is written is answered after it, with the chat read', async () => {
    // A shared answer (deps.shared, server/chat/dm-vibe.js) reads none of the asker's Vibe chat, so it has read no
    // message there: the line written meanwhile is answered when it ends, as the asker's own turn with that chat read.
    const rooms = require('../server/rooms/rooms');
    rooms._reset();
    const room = await h.db.get('SELECT * FROM rooms WHERE slug = ?', [vibeSlug]);
    const user = await h.db.get('SELECT * FROM ctx_users WHERE id = ?', [ann.id]);
    const posted = await rooms.post(room, user, 'which train to Lyon?', { ai: false });
    gate.hold = true;
    const start = turns.length;
    const had = (await aiMessages(vibeSlug)).length;
    const shared = aiMembers.afterPost(room, posted, user, { shared: { question: 'which train to Lyon?', lines: ['bob: shall we go Friday?'] } });
    await until(() => turns.length === start + 1, 'the shared answer starts');
    assert.ok(!JSON.stringify(turns[start].input).includes('capital of Peru'), 'the shared answer reads none of the private chat');
    const mine = await api('POST', `/${vibeSlug}/messages`, ann, { message: 'pistachio is my favourite' });
    assert.strictEqual(mine.status, 201, mine.text);
    await sleep(100);
    assert.strictEqual(turns.length, start + 1, 'one answer at a time');
    gate.release();
    assert.ok(await shared, 'the shared answer is posted');
    await until(async () => (await aiMessages(vibeSlug)).length === had + 2, 'the line written meanwhile is answered');
    assert.ok(asked(start + 1).includes('pistachio is my favourite'), 'the second answer is to that line');
    assert.ok(JSON.stringify(turns[start + 1].input).includes('capital of Peru'), 'as the asker\'s own turn, the chat read');
    await sleep(150);
    assert.strictEqual(turns.length, start + 2, 'and nothing runs after that');
});

t.run(async () => { aiClient._reset(); aiMembers._reset(); if (h && h.close) await h.close(); });
