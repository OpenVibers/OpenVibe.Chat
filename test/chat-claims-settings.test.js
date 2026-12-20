'use strict';
/**
 * Relayed-name claims in Settings (plan-public-chat-1218 piece 6, UI slice):
 * a signed-in person starts a claim from Chat settings, sees the one-time code
 * exactly once, and watches the claim flip to verified when the relay matches
 * the code post. The relayed person's archive page links here ("This is me").
 * Stacked on the claims HTTP slice (#954): issuing rides the same service.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, suite } = require('./helpers');
let db, createRelayClaims;
const { ids } = require('openvibe-contracts');

const t = suite('chat-claims-settings');
let h, claimer, other;
const page = async (path, u) => {
    const r = await fetch(`${h.base}${path}`, { headers: u ? { cookie: `ov_token=${u.token}` } : {} });
    return { status: r.status, text: await r.text() };
};
const post = async (path, u, fields) => {
    const r = await fetch(`${h.base}${path}`, {
        method: 'POST', redirect: 'manual',
        headers: { ...(u ? { cookie: `ov_token=${u.token}` } : {}), 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fields).toString(),
    });
    return { status: r.status, location: r.headers.get('location') || '' };
};

t('boot', async () => {
    h = await boot({ env: { CHAT_ARCHIVE_PAGES: '1' } });
    db = require('../server/db/database');
    createRelayClaims = require('../server/archive/claims').createRelayClaims;
    claimer = h.addUser('claimer', { subject: ids.newId('user') });
    other = h.addUser('otherfan', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(claimer.id));
    await h.ctx.upsertUser(h.live.users.get(other.id));
});

t('settings shows the claims section, empty at first', async () => {
    const r = await page('/settings', claimer);
    assert.strictEqual(r.status, 200);
    assert.match(r.text, /id="oc-set-claims"/);
    assert.match(r.text, /No relayed names claimed yet/);
    assert.match(r.text, /action="\/settings\/claims"/);
    assert.match(r.text, /<option value="rs">RobotStreamer<\/option>/);
});

t('signed-out settings stays the sign-in page (no claims surface)', async () => {
    const r = await page('/settings', null);
    assert.strictEqual(r.status, 401);
    assert.ok(!r.text.includes('oc-set-claims'), 'no claim form for anonymous readers');
});

t('issuing from the form redirects with the one-time code; only its hash is stored', async () => {
    const r = await post('/settings/claims', claimer, { platform: 'twitch', name: 'StreamFan' });
    assert.strictEqual(r.status, 303, r.location);
    const m = r.location.match(/claim_code=(ov-claim-[A-Z2-9]{4})/);
    assert.ok(m, `redirect carries the code: ${r.location}`);
    const row = await db.get('SELECT * FROM relay_name_claims WHERE platform = ? AND name_key = ?', ['twitch', 'streamfan']);
    assert.ok(row);
    assert.strictEqual(row.code_hash, crypto.createHash('sha256').update(m[1], 'utf8').digest('hex'));
    assert.ok(!JSON.stringify(row).includes(m[1].slice(9)), 'plaintext code nowhere in the row');
    const shown = await page(`/settings?claim_code=${m[1]}`, claimer);
    assert.ok(shown.text.includes(m[1]) && /shown once/.test(shown.text), 'the code is shown on the redirect landing');
    const bogus = await page('/settings?claim_code=<script>alert(1)</script>', claimer);
    assert.ok(!bogus.text.includes('<script>alert(1)</script>'), 'a forged claim_code is never reflected');
});

t('the list shows the pending claim, then verified after the relay match', async () => {
    let r = await page('/settings', claimer);
    assert.match(r.text, /streamfan/);
    assert.match(r.text, /waiting for your code post/);
    const claims = createRelayClaims(db);
    // The form-issued code is hashed-only by design; verify the flip with a fresh issue + match instead.
    const fresh = await claims.issue({ subjectId: claimer.subject_id, platform: 'kick', name: 'KickFan' });
    assert.strictEqual(await claims.match({ platform: 'kick', name: 'KickFan', codeText: `hi ${fresh.code}` }), true);
    r = await page('/settings', claimer);
    assert.match(r.text, /kickfan/);
    assert.match(r.text, /verified as yours/);
});

t('another person cannot start over a live claim; bad platform is refused in plain words', async () => {
    const taken = await post('/settings/claims', other, { platform: 'twitch', name: 'StreamFan' });
    assert.strictEqual(taken.status, 303);
    assert.match(decodeURIComponent(taken.location), /already has a claim in progress/);
    const bad = await post('/settings/claims', claimer, { platform: 'myspace', name: 'StreamFan' });
    assert.match(decodeURIComponent(bad.location), /platform must be twitch, kick, youtube or robotstreamer/);
});

t('the relayed person page carries the claim link; a normal person page does not', async () => {
    await db.logRelayMessage({ platform: 'twitch', channel: 'somechannel', channelName: 'somechannel', username: 'StreamFan', message: 'hello chat', sentAt: new Date().toISOString() });
    const relayed = await page('/logs/u/StreamFan?platform=twitch', null);
    assert.strictEqual(relayed.status, 200);
    assert.match(relayed.text, /href="\/settings#oc-set-claims"/);
    assert.match(relayed.text, /Claim this relayed name/);
    const normal = await page(`/logs/u/${encodeURIComponent(claimer.username)}`, null);
    assert.ok(!normal.text.includes('Claim this relayed name'), 'no claim link on an account person page');
});

t.run(async () => { if (h && h.close) await h.close(); });
