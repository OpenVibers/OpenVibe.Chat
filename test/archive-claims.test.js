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
    await c.issue({ subjectId: SA, platform: 'twitch', name: 'RobotFan' });
    await assert.rejects(() => c.issue({ subjectId: SB, platform: ' Twitch ', name: 'robotfan' }),
        (e) => e.status === 409 && e.code === 'archive.claim_taken', 'the platform\'s and the name\'s case share one key');
    const { code } = await c.issue({ subjectId: SA, platform: 'twitch', name: 'RobotFan' });
    assert.strictEqual(await c.match({ platform: 'twitch', name: 'RobotFan', codeText: code }), true);
    await assert.rejects(() => c.issue({ subjectId: SB, platform: 'twitch', name: 'RobotFan' }),
        (e) => e.status === 409 && e.code === 'archive.claim_taken', 'a verified claim stays taken');
    const own = await c.issue({ subjectId: SA, platform: 'twitch', name: 'RobotFan' });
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

// Concurrent fixtures: each racer gets its own claims instance over its own lane to the same database.
// A lane holds its first statement's answer until every racer's first statement has run, so all
// racers act on the same starting state before anyone's second statement: the read-read-write-write
// interleaving two requests can produce in production. Ownership and the one-time verification must
// therefore be decided by the write itself. (Every racer below makes at least one statement.)
const hashOf = (code) => crypto.createHash('sha256').update(code, 'utf8').digest('hex');
const rowOf = (platform, key) => db.get('SELECT subject_id, code_hash, verified_at FROM relay_name_claims WHERE platform = ? AND name_key = ?', [platform, key]);
function racers(clocks) {
    let arrived = 0;
    let release;
    const allFirst = new Promise((r) => { release = r; });
    return clocks.map((clock) => {
        let first = true;
        const hold = async (pending) => {
            const out = await pending;
            if (first) {
                first = false;
                if (++arrived === clocks.length) release();
                await allFirst;
            }
            return out;
        };
        const lane = { get: (...a) => hold(db.get(...a)), run: (...a) => hold(db.run(...a)), all: (...a) => hold(db.all(...a)) };
        return createRelayClaims(lane, { now: clock });
    });
}
const settle = (calls) => Promise.allSettled(calls).then((rs) => rs.map((r) => (r.status === 'fulfilled' ? r.value : r.reason)));

test('concurrent rival claims on a free name: exactly one gets a live code, the other is refused', async () => {
    const [a, b] = racers([() => nowMs, () => nowMs]);
    const out = await settle([
        a.issue({ subjectId: SA, platform: 'kick', name: 'RaceFan' }),
        b.issue({ subjectId: SB, platform: 'kick', name: 'RaceFan' }),
    ]);
    const won = out.filter((r) => !(r instanceof Error));
    const lost = out.filter((r) => r instanceof Error);
    assert.strictEqual(won.length, 1, 'only one person may hold a live code for the name');
    assert.strictEqual(lost.length, 1);
    assert.strictEqual(lost[0].status, 409);
    assert.strictEqual(lost[0].code, 'archive.claim_taken');
    const winner = out[0] instanceof Error ? SB : SA;
    const row = await rowOf('kick', 'racefan');
    assert.strictEqual(row.subject_id, winner, 'the stored owner is the one who was handed the code');
    assert.strictEqual(row.code_hash, hashOf(won[0].code), 'the stored hash is the code that was handed out');
    assert.strictEqual(await claims().match({ platform: 'kick', name: 'RaceFan', codeText: won[0].code }), true, "the winner's code proves the name");
});

test('a rival claiming while the holder reissues never takes the name over', async () => {
    const first = await claims().issue({ subjectId: SA, platform: 'twitch', name: 'HeldFan' });
    const [a, b] = racers([() => nowMs, () => nowMs]);
    const [mine, theirs] = await settle([
        a.issue({ subjectId: SA, platform: 'twitch', name: 'HeldFan' }),
        b.issue({ subjectId: SB, platform: 'twitch', name: 'HeldFan' }),
    ]);
    assert.ok(!(mine instanceof Error), 'the holder may reissue');
    assert.strictEqual(theirs.status, 409, 'the rival is refused while the claim is pending');
    const row = await rowOf('twitch', 'heldfan');
    assert.strictEqual(row.subject_id, SA);
    assert.strictEqual(row.code_hash, hashOf(mine.code));
    assert.strictEqual(await claims().match({ platform: 'twitch', name: 'HeldFan', codeText: first.code }), false, 'the superseded code is dead');
});

test('the same code arriving on three surfaces at once verifies exactly once', async () => {
    const { code } = await claims().issue({ subjectId: SA, platform: 'twitch', name: 'TwiceFan' });
    const [a, b, c] = racers([() => nowMs, () => nowMs, () => nowMs]);
    const results = await Promise.all([
        a.match({ platform: 'twitch', name: 'TwiceFan', codeText: code }),
        b.match({ platform: 'TWITCH', name: 'twicefan', codeText: `again ${code}` }),
        c.match({ platform: 'twitch', name: 'TWICEFAN', codeText: code.toLowerCase() }),
    ]);
    assert.strictEqual(results.filter(Boolean).length, 1, 'one surface verifies; the others report no transition');
    assert.ok((await rowOf('twitch', 'twicefan')).verified_at, 'the claim is verified');
});

test('a proof racing a reissue reports success only when its verification stands', async () => {
    const first = await claims().issue({ subjectId: SA, platform: 'youtube', name: 'RaceProof' });
    const [relay, owner] = racers([() => nowMs, () => nowMs]);
    const [matched, reissued] = await settle([
        relay.match({ platform: 'youtube', name: 'RaceProof', codeText: first.code }),
        owner.issue({ subjectId: SA, platform: 'youtube', name: 'RaceProof' }),
    ]);
    const row = await rowOf('youtube', 'raceproof');
    assert.strictEqual(Boolean(row.verified_at), matched, 'match() answers true exactly when the row is verified');
    if (matched) {
        assert.strictEqual(row.code_hash, hashOf(first.code), 'the verified claim is the one the posted code belongs to');
        assert.strictEqual(reissued.alreadyVerified, true, 'a reissue after the proof does not reopen the claim');
    } else {
        assert.strictEqual(row.code_hash, hashOf(reissued.code), 'the reissued code is the live one');
        assert.strictEqual(await claims().match({ platform: 'youtube', name: 'RaceProof', codeText: reissued.code }), true);
    }
});

test("a proof racing a rival's takeover of an expiring claim never reports a claim it did not verify", async () => {
    const old = await claims().issue({ subjectId: SA, platform: 'kick', name: 'LapsedFan' });
    const start = nowMs;
    // The relay saw the code a moment before expiry; the rival's request lands a moment after it.
    const [relay, rival] = racers([() => start + 30 * 60 * 1000 - 1, () => start + 30 * 60 * 1000]);
    const [matched, taken] = await settle([
        relay.match({ platform: 'kick', name: 'LapsedFan', codeText: old.code }),
        rival.issue({ subjectId: SB, platform: 'kick', name: 'LapsedFan' }),
    ]);
    const row = await rowOf('kick', 'lapsedfan');
    if (matched === true) {
        assert.strictEqual(row.subject_id, SA, "a reported proof is the holder's verified claim");
        assert.strictEqual(row.code_hash, hashOf(old.code));
        assert.ok(row.verified_at);
        assert.strictEqual(taken.status, 409, 'the rival is refused once the name is verified');
    } else {
        assert.strictEqual(matched, false);
        assert.strictEqual(row.subject_id, SB, 'the rival took the expired name');
        assert.strictEqual(row.code_hash, hashOf(taken.code));
        assert.strictEqual(row.verified_at, null, "the old code did not verify the rival's claim");
    }
});
