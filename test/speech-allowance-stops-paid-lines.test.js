'use strict';
const assert = require('node:assert/strict');
const { createSpeechAllowance } = require('../server/chat/speech-allowance');
// A line that waits forever leaves nothing to run, and the process would end quietly: that is a failure too.
let finished = false;
process.on('exit', (code) => { if (!finished && !code) { console.error('a line never finished'); process.exitCode = 1; } });
(async () => {
    const saved = new Map();
    let now = Date.parse('2026-12-26T12:00:00Z'), calls = 0;
    const opts = { read: async (s) => saved.get(s), write: async (s, until) => saved.set(s, until), now: () => now };
    let circuit = createSpeechAllowance(opts);
    const exhausted = async () => { calls++; throw Object.assign(new Error('used up'), { code: 'ai.allowance_spent' }); };
    const lines = await Promise.all(Array.from({ length: 20 }, () => circuit.run('person-a', exhausted)));
    assert.equal(calls, 1, 'queued lines do not keep asking AI');
    assert.equal(lines.filter((line) => line.notice).length, 1, 'one quiet notice');
    assert.ok(lines.every((line) => line.engine === 'browser' && line.audio === null));
    circuit = createSpeechAllowance(opts);
    assert.equal((await circuit.run('person-a', exhausted)).engine, 'browser', 'restart retains the pause');
    assert.equal(calls, 1);
    assert.equal(await circuit.run('person-b', async () => 'other person'), 'other person');
    now = Date.parse('2026-12-27T00:00:00Z');
    assert.equal(await circuit.run('person-a', async () => { calls++; return 'AI voice'; }), 'AI voice');
    assert.equal(calls, 2, 'AI is available again when the allowance resets');
    await assert.rejects(circuit.run('person-c', async () => { throw new Error('offline'); }), /offline/);
    assert.equal(saved.has('person-c'), false, 'unrelated failures do not create allowance pauses');

    // AI says when the allowance resets: the pause ends then, not at midnight (a time past or over a month off is not believed).
    const told = new Map();
    const atNoon = Date.parse('2026-12-27T12:00:00Z');
    const fromAi = createSpeechAllowance({ read: async (s) => told.get(s), write: async (s, until) => told.set(s, until), now: () => atNoon });
    const resets = (retryAt) => async () => { throw Object.assign(new Error('used up'), { code: 'ai.allowance_spent', retryAt }); };
    const said = await fromAi.run('person-d', resets('2026-12-27T18:30:00Z'));
    assert.equal(said.retryAt, '2026-12-27T18:30:00.000Z', 'the reset AI sent back');
    assert.equal(told.get('person-d'), Date.parse('2026-12-27T18:30:00Z'));
    assert.equal((await fromAi.run('person-e', resets('2026-12-27T11:00:00Z'))).retryAt, '2026-12-28T00:00:00.000Z', 'a reset in the past: midnight');
    assert.equal((await fromAi.run('person-f', resets('2027-06-01T00:00:00Z'))).retryAt, '2026-12-28T00:00:00.000Z', 'a reset months away: midnight');
    assert.equal((await fromAi.run('person-g', resets(undefined))).retryAt, '2026-12-28T00:00:00.000Z', 'no reset said: midnight');

    // A pause that cannot be read does not cost the person their paid voice: Exchange is asked.
    const quiet = { warn() {} };
    const unreadable = createSpeechAllowance({ read: async () => { throw new Error('database down'); }, write: async () => { throw new Error('database down'); }, now: () => atNoon, log: quiet });
    assert.equal(await unreadable.run('person-h', async () => 'AI voice'), 'AI voice', 'an unreadable pause asks Exchange');
    // A pause that cannot be saved is still kept here: the next line does not ask Exchange again.
    let asks = 0;
    const spent = async () => { asks++; throw Object.assign(new Error('used up'), { code: 'ai.allowance_spent' }); };
    assert.equal((await unreadable.run('person-h', spent)).notice, true);
    const again = await unreadable.run('person-h', spent);
    assert.equal(asks, 1, 'kept in memory when the database cannot save it');
    assert.equal(again.engine, 'browser');

    // A person's line waits for their line with Exchange only so long: a hung request does not hold the next one.
    const hung = createSpeechAllowance({ read: async () => 0, write: async () => {}, now: () => atNoon, waitMs: 20 });
    let release;
    const stuck = hung.run('person-i', () => new Promise((resolve) => { release = resolve; }));
    assert.equal(await hung.run('person-i', async () => 'next line'), 'next line', 'the next line speaks while the first still hangs');
    release('first line');
    assert.equal(await stuck, 'first line');

    // What OpenVibe spends on cloud voices is used: everybody rests, asked once, until the reset AI names (12-28).
    const caps = new Map();
    let clock = atNoon, tries = 0;
    const capped = (cap, retryAt) => async () => { tries++; throw Object.assign(new Error('cap'), { code: 'ai.speech_cap_reached', cap, retryAt }); };
    const makeCaps = () => createSpeechAllowance({ read: async (s) => caps.get(s), write: async (s, until) => caps.set(s, until), now: () => clock });
    let shared = makeCaps();
    const first = await shared.run('person-j', capped('speech', '2026-12-28T00:00:00Z'), { engine: 'amazon-polly' });
    assert.deepEqual([first.engine, first.code, first.notice, first.retryAt], ['browser', 'ai.speech_cap_reached', true, '2026-12-28T00:00:00.000Z']);
    const next = await shared.run('person-k', capped('speech'), { engine: 'google-cloud' });
    assert.deepEqual([next.engine, next.code, next.notice, tries], ['browser', 'ai.speech_cap_reached', false, 1], 'nobody else asks AI, and nobody is told twice');
    assert.equal(caps.has('person-j'), false, 'it is not held against the person whose line met it');
    shared = makeCaps();
    assert.equal((await shared.run('person-l', async () => 'AI voice')).engine, 'browser', 'a restart keeps it');
    clock = Date.parse('2026-12-28T00:00:01Z');
    assert.equal(await shared.run('person-l', async () => 'AI voice'), 'AI voice', 'and it ends at the reset');
    // One provider's own cap rests that provider's voices, not the others, and not a line that names no provider.
    await shared.run('person-j', capped('google-tts', '2027-01-01T00:00:00Z'), { engine: 'google-cloud' });
    assert.equal((await shared.run('person-k', async () => 'AI voice', { engine: 'google-cloud' })).retryAt, '2027-01-01T00:00:00.000Z');
    assert.equal(await shared.run('person-k', async () => 'AI voice', { engine: 'amazon-polly' }), 'AI voice');
    finished = true;
    console.log('speech allowance stops paid lines, survives restart, isolates people, uses AI\'s reset, survives its database, never waits on a hung line, and rests everybody on a cap');
})().catch((err) => { console.error(err); process.exitCode = 1; });
