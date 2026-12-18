'use strict';
/**
 * No peer-to-peer addresses anywhere (12-18, the owner: "Don't use peer to peer systems anywhere… it shouldn't show any
 * IPs"): every RTCPeerConnection in Chat's pages relays through OpenVibe's TURN only (iceTransportPolicy 'relay'), keeps
 * only turn:/turns: servers from the list, refuses to start a call without one, and no page or server names a public
 * STUN server.
 *   node test/calls-relay-only.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const WEB = path.join(__dirname, '..', 'public', 'web');
const files = fs.readdirSync(WEB).filter((f) => f.endsWith('.js'));
let pcs = 0;
files.forEach((f) => {
    const src = fs.readFileSync(path.join(WEB, f), 'utf8');
    const made = src.match(/new RTCPeerConnection\(([^)]*)\)/g) || [];
    made.forEach((m) => {
        pcs += 1;
        assert.ok(/iceTransportPolicy:\s*'relay'/.test(m), `${f}: ${m} relays only`);
    });
    if (made.length) {
        assert.ok(/function turnOnly\(list\)/.test(src) && /iceServers = turnOnly\(/.test(src), `${f}: keeps only turn:/turns: servers`);
        assert.ok(/if \(!iceServers\.length\) \{/.test(src), `${f}: refuses to start a call without the relay`);
    }
    assert.ok(!/stun\.l\.google\.com/.test(src), `${f}: no Google STUN`);
});
assert.ok(pcs >= 2, `the call pages make their connections here (${pcs})`);
assert.ok(!/stun\.l\.google\.com/.test(fs.readFileSync(path.join(__dirname, '..', 'server', 'net', 'turn.js'), 'utf8')), 'the server hands out no Google STUN');
// The filter itself: STUN and mixed entries go, TURN and TURNS stay.
const call = fs.readFileSync(path.join(WEB, 'call.js'), 'utf8');
const turnOnly = new Function(`${(call.match(/function turnOnly\(list\) \{.*\}/) || [''])[0]}; return turnOnly;`)();
assert.deepStrictEqual(turnOnly([{ urls: 'stun:stun.example:3478' }, { urls: 'turn:relay.example:3478', username: 'u', credential: 'c' }, { urls: ['turns:relay.example:5349', 'stun:x'] }, { urls: ['turns:relay.example:443'] }]),
    [{ urls: 'turn:relay.example:3478', username: 'u', credential: 'c' }, { urls: ['turns:relay.example:443'] }]);
assert.deepStrictEqual(turnOnly(null), []);
console.log(`calls-relay-only: ${pcs} peer connections relay through TURN only; no STUN anywhere`);
