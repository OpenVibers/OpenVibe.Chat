'use strict';
// Relay name claims (plan-public-chat-1218 piece 6, step 1): issuance and proof-matching.
// The claimant proves control of a relayed name by posting the one-time code in their own chat;
// only the code's hash is stored, a code works exactly once and only inside its 30 minutes, and
// one claim per (platform, name) means nobody can claim over somebody else's name.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const db = require('../server/db/database');
const { createRelayClaims, CLAIM_CODE_RE } = require('../server/archive/claims');

const SA = 'usr_' + 'A'.repeat(26);
const SB = 'usr_' + 'B'.repeat(26);
let nowMs;
const claims = () => createRelayClaims(db, { now: () => nowMs });

test.before(async () => {
    await db.initDb();
    nowMs = Date.parse('2026-12-18T18:00:00.000Z');
});

test.after(async () => { await db.close(); await globalThis.__ovChatTestDbClose?.(); });

test.beforeEach(async () => {
    await db.run('DELETE FROM relay_name_claims');
    nowMs = Date.parse('2026-12-18T18:00:00.000Z');
});

test('issue returns a well-formed code and stores only its hash', async () => {
    const out = await claims().issue({ subjectId: SA, platform: 'twitch', name: 'StreamFan' });
    assert.match(out.code, /^ov-claim-[A-Z2-9]{4}$/);
    assert.strictEqual(out.platform, 'twitch');
    assert.strictEqual(out.name, 'streamfan');
    const row = await db.get('SELECT * FROM relay_name_claims WHERE platform = ? AND name_key = ?', ['twitch', 'streamfan']);
    assert.ok(row, 'the claim row exists');
    assert.strictEqual(row.code_hash, crypto.createHash('sha256').update(out.code, 'utf8').digest('hex'));
    assert.ok(!JSON.stringify(row).includes(out.code.slice(9)), 'the code itself is nowhere in the row');
});

test('match verifies exactly once, only with the right code inside the window', async () => {
    const c = claims();
    const { code } = await c.issue({ subjectId: SA, platform: 'kick', name: 'KickFan' });
    const wrong = code.endsWith('A') ? code.slice(0, -1) + 'B' : code.slice(0, -1) + 'A';
    assert.strictEqual(await c.match({ platform: 'kick', name: 'KickFan', codeText: wrong }), false, 'a wrong code proves nothing');
    assert.strictEqual(await c.match({ platform: 'kick', name: 'OtherFan', codeText: code }), false, 'the right code from the wrong name proves nothing');
    assert.strictEqual(await c.match({ platform: 'kick', name: 'KickFan', codeText: `hello ${code} !` }), true, 'posting the code in own chat verifies');
    assert.strictEqual(await c.match({ platform: 'kick', name: 'KickFan', codeText: code }), false, 'a spent code cannot verify twice');
    const mine = await c.listForSubject(SA);
    assert.deepStrictEqual(mine.map((r) => [r.platform, r.name, r.verified]), [['kick', 'kickfan', true]]);
});

test('an expired code never verifies, and the name frees up after expiry', async () => {
    const c = claims();
    const { code } = await c.issue({ subjectId: SA, platform: 'youtube', name: 'StreamFan' });
    nowMs += 31 * 60 * 1000;
    assert.strictEqual(await c.match({ platform: 'youtube', name: 'StreamFan', codeText: code }), false, '31 minutes later the code is dead');
    const again = await c.issue({ subjectId: SB, platform: 'youtube', name: 'StreamFan' });
    assert.match(again.code, /^ov-claim-/, 'after expiry another person may claim the name');
    assert.strictEqual(await c.match({ platform: 'youtube', name: 'StreamFan', codeText: again.code }), true);
});

test('one claim per name: rivals are refused while pending and after verification', async () => {
    const c = claims();
    await c.issue({ subjectId: SA, platform: 'rs', name: 'RobotFan' });
    await assert.rejects(() => c.issue({ subjectId: SB, platform: 'robotstreamer', name: 'robotfan' }),
        (e) => e.status === 409 && e.code === 'archive.claim_taken', 'platform aliases and case share one key');
    const { code } = await c.issue({ subjectId: SA, platform: 'rs', name: 'RobotFan' });
    assert.strictEqual(await c.match({ platform: 'rs', name: 'RobotFan', codeText: code }), true);
    await assert.rejects(() => c.issue({ subjectId: SB, platform: 'rs', name: 'RobotFan' }),
        (e) => e.status === 409 && e.code === 'archive.claim_taken', 'a verified claim stays taken');
    const own = await c.issue({ subjectId: SA, platform: 'rs', name: 'RobotFan' });
    assert.strictEqual(own.alreadyVerified, true, 'the owner re-reads as already verified, no new code');
    assert.strictEqual(own.code, undefined);
});

test('same-subject reissue replaces the code: the old one dies', async () => {
    const c = claims();
    const first = await c.issue({ subjectId: SA, platform: 'twitch', name: 'FanOne' });
    const second = await c.issue({ subjectId: SA, platform: 'twitch', name: 'FanOne' });
    assert.strictEqual(await c.match({ platform: 'twitch', name: 'FanOne', codeText: first.code }), false, 'superseded code rejected');
    assert.strictEqual(await c.match({ platform: 'twitch', name: 'FanOne', codeText: second.code }), true);
});

test('validation: platform words(), missing subject/name are refused before any row', async () => {
    const c = claims();
    await assert.rejects(() => c.issue({ subjectId: SA, platform: 'myspace', name: 'Fan' }), (e) => e.status === 422);
    await assert.rejects(() => c.issue({ subjectId: '', platform: 'twitch', name: 'Fan' }), (e) => e.status === 400);
    await assert.rejects(() => c.issue({ subjectId: SA, platform: 'twitch', name: '  ' }), (e) => e.status === 422);
    assert.strictEqual(await db.get('SELECT COUNT(*) AS n FROM relay_name_claims').then((r) => Number(r.n)), 0);
    const alias = await c.issue({ subjectId: SA, platform: 'YT', name: '  StreamFan ' });
    assert.strictEqual(alias.platform, 'youtube', 'platform aliases normalize to the archive vocabulary');
    assert.strictEqual(alias.name, 'streamfan', 'names trim and lowercase to the key');
});

test('CLAIM_CODE_RE finds the code inside a chat line and nothing else', async () => {
    assert.strictEqual(CLAIM_CODE_RE.exec('hi ov-claim-7K2Q there')[1], '7K2Q');
    assert.strictEqual(CLAIM_CODE_RE.exec('ov-claim-7k2q')[1], '7k2q', 'people type the code in any case; match() uppercases the capture before comparing hashes');
    assert.strictEqual(CLAIM_CODE_RE.exec('no code here'), null);
    assert.strictEqual(CLAIM_CODE_RE.exec('ov-claim-7K2'), null, 'short codes do not match');
});
