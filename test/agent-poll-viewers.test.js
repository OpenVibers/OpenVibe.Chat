'use strict';
/**
 * The agent's poll for the people watching (plan 7.10, 12-09). A Co-pilot room is stored private and read through the
 * agent view's gate (the stream's own visibility on Live), so a viewer of a public stream could not see or vote in the
 * agent's poll: the members' route reads rooms.access, and Live had no vote UI. The embed Live frames now reads
 * GET /api/chat/agent-rooms/:id/poll and votes with POST …/poll/vote: anyone who may see the stream sees the poll and
 * its counts; a signed-in viewer votes once, and pressing again changes the vote; nobody votes on a stream they cannot
 * see, on an option the agent did not write, or once the poll has closed. Who voted for what is never shown.
 */
const assert = require('assert');
const { ids, serviceAuth } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('agent-poll-viewers');
let h, ann, vi, ro, agentId, view, live = 'public';

const bearer = (caps, person) => serviceAuth.signServiceToken({
    iss: h.ISS, sub: 'svc:codes', actor_type: 'service', aud: ['openvibe.chat'], cap: caps,
    on_behalf_of: person, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300,
    jti: `tok_${Math.random().toString(36).slice(2)}`,
}, h.keys.privateKey);

t('boot, the room and an open poll', async () => {
    h = await boot();
    ann = h.addUser('ann', { subject: ids.newId('user') });
    vi = h.addUser('viewer', { subject: ids.newId('user') });
    ro = h.addUser('other', { subject: ids.newId('user') });
    for (const u of [ann, vi, ro]) await h.ctx.upsertUser(h.live.users.get(u.id));
    const agentRoom = require('../server/chat/agent-room');
    view = require('../server/chat/agent-room-view');
    view._setAccessCheck(async () => (live === 'public' ? 'public' : null));
    const streamId = ids.newId('agent_stream');
    agentId = streamId;
    await agentRoom.ensureRoom(`agent:${streamId}`, { name: 'Co-pilot', subject: ann.subject_id });
    const r = await h.http('POST', `/api/v1/rooms/agent:${streamId}/poll`, { token: bearer(['chat.agent_poll.write'], ann.subject_id), body: { question: 'Which name?', options: ['parseRows', 'readTable'], duration_seconds: 60 } });
    assert.strictEqual(r.status, 201, r.text);
});

t('a viewer who is not a member sees the poll and its counts; a guest sees it too', async () => {
    const r = await h.http('GET', `/api/chat/agent-rooms/${agentId}/poll`, { token: vi.token });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.poll.question, 'Which name?');
    assert.deepStrictEqual(r.body.poll.options.map((o) => [o.label, o.votes]), [['parseRows', 0], ['readTable', 0]]);
    assert.strictEqual(r.body.mine, null);
    const guest = await h.http('GET', `/api/chat/agent-rooms/${agentId}/poll`);
    assert.strictEqual(guest.status, 200);
    assert.strictEqual(guest.body.poll.state, 'open');
});

t('a signed-in viewer votes once; pressing again changes the vote; never who voted', async () => {
    const vote = (u, option) => h.http('POST', `/api/chat/agent-rooms/${agentId}/poll/vote`, { token: u.token, body: { option } });
    let r = await vote(vi, '2');
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual([r.body.mine, r.body.poll.options.map((o) => o.votes)], ['2', [0, 1]]);
    r = await vote(vi, '1');
    assert.deepStrictEqual([r.body.mine, r.body.poll.options.map((o) => o.votes)], ['1', [1, 0]], 'changed, not counted twice');
    r = await vote(ro, '1');
    assert.deepStrictEqual(r.body.poll.options.map((o) => o.votes), [2, 0]);
    assert.ok(!JSON.stringify(r.body).includes(String(vi.id)) && !JSON.stringify(r.body).includes(vi.subject_id), 'never who');
    assert.strictEqual((await vote(vi, '9')).status, 409, 'only the options the agent wrote');
    assert.strictEqual((await h.http('POST', `/api/chat/agent-rooms/${agentId}/poll/vote`, { body: { option: '1' } })).status, 401, 'a guest signs in to vote');
});

t('a stream nobody may see shows no poll and takes no vote', async () => {
    live = 'private';
    try {
        assert.strictEqual((await h.http('GET', `/api/chat/agent-rooms/${agentId}/poll`, { token: vi.token })).status, 404);
        assert.strictEqual((await h.http('POST', `/api/chat/agent-rooms/${agentId}/poll/vote`, { token: vi.token, body: { option: '1' } })).status, 404);
    } finally { live = 'public'; }
});

t('a closed poll shows its result for a while and takes no vote', async () => {
    const db = h.db;
    await db.run("UPDATE agent_room_polls SET closes_at = now() - interval '1 second'");
    const r = await h.http('GET', `/api/chat/agent-rooms/${agentId}/poll`, { token: vi.token });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.poll.state === 'open', false, 'closed when its time is up');
    assert.deepStrictEqual(r.body.poll.result.counts, [2, 0]);
    assert.strictEqual(r.body.mine, '1', 'and what you voted');
    assert.strictEqual((await h.http('POST', `/api/chat/agent-rooms/${agentId}/poll/vote`, { token: vi.token, body: { option: '2' } })).status, 409);
});

t('done', async () => { view._setAccessCheck(null); await h.close(); });
t.run();
