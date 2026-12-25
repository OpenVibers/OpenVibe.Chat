'use strict';
/**
 * A party desktop starts only with TURN over TLS on exactly port 443 (neko's viewers may be on a network that
 * allows nothing else). A plain TURN_URL with a TURN_TLS_URL sibling on :4430 (or :44300, or no port: 5349) is
 * not 443, so the claim is refused with party.turn_unavailable before anything is written.
 *   node test/party-desktop-turn-443.test.js
 */
const assert = require('assert');
const desktop = require('../server/rooms/party-desktop');

const party = { room_id: 1, host_subject: 'usr_X', desktop_hosting: 'link', party_kind: 'desktop', ended_at: null, desktop_state: 'waiting' };
const args = { node: { id: 'lnk_X', owner: 'usr_X' }, row: { id: 7, slug: 'p7' }, party };
const env = { TURN_URL: 'turn:turn.example.org:3478', TURN_AUTH_SECRET: 'fixture-secret' };

async function claimWith(tls) {
    const saved = { TURN_URL: process.env.TURN_URL, TURN_TLS_URL: process.env.TURN_TLS_URL, TURN_AUTH_SECRET: process.env.TURN_AUTH_SECRET };
    Object.assign(process.env, env);
    if (tls === undefined) delete process.env.TURN_TLS_URL; else process.env.TURN_TLS_URL = tls;
    try {
        await desktop.claim(args, 18180);
        return 'claimed';
    } catch (e) {
        return e && e.code === 'party.turn_unavailable' ? 'turn_unavailable' : 'past the TURN check';
    } finally {
        for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
}

(async () => {
    assert.strictEqual(await claimWith(undefined), 'turn_unavailable', 'plain TURN alone is not TLS on 443');
    assert.strictEqual(await claimWith('turns:turn.example.org:4430'), 'turn_unavailable', ':4430 is not port 443');
    assert.strictEqual(await claimWith('turns:turn.example.org:44300'), 'turn_unavailable', ':44300 is not port 443');
    assert.strictEqual(await claimWith('turns:turn.example.org'), 'turn_unavailable', 'a turns: URL without a port is 5349');
    assert.strictEqual(await claimWith('turns:turn.example.org:443?transport=tcp&transport=udp'), 'turn_unavailable', 'an invalid URL is not a relay');
    // A TLS sibling on exactly 443 passes the TURN check (what follows needs the database, which this file does not open).
    assert.notStrictEqual(await claimWith('turns:turn.example.org:443'), 'turn_unavailable', 'turns: on 443 satisfies the check');
    console.log('party desktop turn 443: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
