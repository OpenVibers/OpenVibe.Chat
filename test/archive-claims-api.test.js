'use strict';
/**
 * The claims HTTP surface (plan-public-chat-1218 piece 6 step 1): POST issues the one-time
 * code to a signed-in claimant, GET lists the caller's own claims. The proof itself never
 * travels this API — verification happens when the claimant posts the code in their own
 * platform chat (relay ingest calls match()), which the last case exercises end to end.
 * Anonymous and extra-field requests are refused; issuance throttles per person.
 */
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const express = require('express');

process.env.NO_PROXY = '127.0.0.1,localhost';
process.env.no_proxy = '127.0.0.1,localhost';

const SA = 'usr_' + 'A'.repeat(26);
const SB = 'usr_' + 'B'.repeat(26);

(async () => {
    const db = require('../server/db/database');
    const { createArchiveApi } = require('../server/archive/api');
    const { createRelayClaims } = require('../server/archive/claims');
    await db.initDb();

    const actors = { a: { subject_id: SA, is_banned: false, auth_source: 'network' }, b: { subject_id: SB, is_banned: false, auth_source: 'network' } };
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.ovActorUser = actors[req.get('x-test-actor')] || null; next(); });
    app.use('/api/v1/archive', createArchiveApi());
    const http = createServer(app);
    await new Promise((r) => http.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${http.address().port}/api/v1/archive`;
    const claims = createRelayClaims(db, {});
    const post = (actor, body) => fetch(`${base}/claims`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...(actor ? { 'x-test-actor': actor } : {}) },
        body: JSON.stringify(body),
    }).then(async (res) => ({ status: res.status, body: await res.json().catch(() => null) }));
    const get = (actor) => fetch(`${base}/claims`, { headers: actor ? { 'x-test-actor': actor } : {} })
        .then(async (res) => ({ status: res.status, body: await res.json().catch(() => null) }));

    try {
        // Signed-in is required for both directions; the envelope error says so plainly.
        assert.deepStrictEqual(await post(null, { platform: 'twitch', name: 'StreamFan' }),
            { status: 401, body: { ok: false, error: 'Sign in to claim a relayed name' } });
        assert.equal((await get(null)).status, 401);

        // Validation: platform words(), a name, and no extra fields — refused before issuance.
        assert.equal((await post('a', { platform: 'myspace', name: 'StreamFan' })).status, 422);
        assert.equal((await post('a', { platform: 'twitch', name: '' })).status, 422);
        assert.equal((await post('a', { platform: 'twitch', name: 'StreamFan', code: 'ov-claim-AAAA' })).status, 400);
        assert.equal((await post('a', {})).status, 422);

        // Issue: the code comes back exactly once, normalised platform, ~30 minute expiry.
        const before = Date.now();
        const issued = await post('a', { platform: 'Twitch', name: ' StreamFan ' });
        assert.equal(issued.status, 201);
        assert.match(issued.body.code, /^ov-claim-[A-Z2-9]{4}$/);
        assert.equal(issued.body.platform, 'twitch');
        assert.equal(issued.body.name, 'streamfan');
        const expires = Date.parse(issued.body.expiresAt);
        assert.ok(expires > before + 29 * 60 * 1000 && expires < before + 31 * 60 * 1000, '30 minute code lifetime');

        // A rival subject cannot claim over a pending name; listing is the claimant's own.
        const rival = await post('b', { platform: 'twitch', name: 'streamfan' });
        assert.equal(rival.status, 409);
        assert.match(rival.body.error, /claim/);
        const mine = await get('a');
        assert.equal(mine.status, 200);
        assert.deepStrictEqual(mine.body.claims.map((c) => [c.platform, c.name, c.verified]), [['twitch', 'streamfan', false]]);
        assert.deepStrictEqual((await get('b')).body.claims, []);

        // Proof travels in the platform chat: match() verifies, the listing flips, re-issue
        // answers alreadyVerified without a new code, and rivals stay refused.
        assert.equal(await claims.match({ platform: 'twitch', name: 'StreamFan', codeText: `hi all, my code is ${issued.body.code}` }), true);
        assert.deepStrictEqual((await get('a')).body.claims.map((c) => c.verified), [true]);
        const again = await post('a', { platform: 'twitch', name: 'streamfan' });
        assert.deepStrictEqual([again.status, again.body.alreadyVerified, again.body.code], [200, true, undefined]);
        assert.equal((await post('b', { platform: 'twitch', name: 'streamfan' })).status, 409);

        // Platform aliases normalise like the archive's own words.
        const rs = await post('a', { platform: 'robotstreamer', name: 'RoboFan' });
        assert.equal(rs.status, 201);
        assert.equal(rs.body.platform, 'rs');

        // Issuance throttles per person: twenty codes an hour, then the envelope 429.
        // (Seven requests from a so far: four refused validations, the verified re-issue, rs.)
        for (let i = 0; i < 13; i++) {
            const r = await post('a', { platform: 'kick', name: `ThrottleFan${i}` });
            assert.equal(r.status, 201, `issue ${i} within the hour`);
        }
        const throttled = await post('a', { platform: 'kick', name: 'OneTooMany' });
        assert.equal(throttled.status, 429);
        assert.equal(throttled.body.ok, false);
        assert.equal((await post('b', { platform: 'kick', name: 'OtherFan' })).status, 201, 'the limit is per person, not global');
    } finally {
        await new Promise((r) => http.close(r));
        await db.run('DELETE FROM relay_name_claims');
        await db.close();
    }
    console.log('archive claims API: issue/list/auth/validation/throttle and ingest-verified listing pass');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
