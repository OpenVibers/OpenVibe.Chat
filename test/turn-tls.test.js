'use strict';
/**
 * TURN over TLS next to plain TURN (plan-streaming-core, "TURN over TLS on 443"): with TURN_TLS_URL set to
 * a turns: URL, Chat's ICE list carries the same relay over TLS with the same credential, so a call still
 * relays on a network that blocks the plain TURN port.
 *   node test/turn-tls.test.js
 */
const assert = require('assert');
const turn = require('../server/net/turn');

const plain = { url: 'turn:turn.example.org:3478', username: 'static-user', credential: 'static-pass' };

// Without TURN_TLS_URL the list is what it was: the TURN url and its tcp fallback.
let out = turn.iceServers('u7', plain);
assert.deepStrictEqual(out.iceServers.map((s) => s.urls), ['turn:turn.example.org:3478', 'turn:turn.example.org:3478?transport=tcp']);
assert.strictEqual(out.iceServers[0].username, 'static-user');

// With a turns: sibling the TLS relay joins the list, after the plain entries, with the same credential.
out = turn.iceServers('u7', { ...plain, tlsUrl: 'turns:turn.example.org:5349' });
assert.deepStrictEqual(out.iceServers.map((s) => s.urls), [
    'turn:turn.example.org:3478', 'turn:turn.example.org:3478?transport=tcp', 'turns:turn.example.org:5349',
]);
assert.strictEqual(out.iceServers[2].username, 'static-user');
assert.strictEqual(out.iceServers[2].credential, 'static-pass');
assert.strictEqual(out.ephemeral, false);

// The // form is normalized, and 443 is a valid TLS port.
out = turn.iceServers('u7', { ...plain, tlsUrl: 'turns://turn.example.org:443' });
assert.strictEqual(out.iceServers[2].urls, 'turns:turn.example.org:443', 'the // form is normalized');

// A turn: URL is not a TLS URL: refused, so the list never carries the plain TURN twice.
out = turn.iceServers('u7', { ...plain, tlsUrl: 'turn:turn.example.org:3478' });
assert.strictEqual(out.iceServers.length, 2, 'TURN_TLS_URL must be a turns: URL');
assert.strictEqual(turn.normalizeTurnsUrl('turn:turn.example.org:3478'), '');
assert.strictEqual(turn.normalizeTurnsUrl('turns://user@turn.example.org:443'), '', 'no credentials in the URL');

// A TURN_URL that is already TLS stays one entry, and the same sibling is not duplicated.
out = turn.iceServers('u7', { url: 'turns:turn.example.org:443?transport=tcp', username: 'u', credential: 'c', tlsUrl: 'turns:turn.example.org:443?transport=tcp' });
assert.deepStrictEqual(out.iceServers.map((s) => s.urls), ['turns:turn.example.org:443?transport=tcp']);

// TURN_TLS_URL comes from the environment through turnConfig, like TURN_URL.
const cfg = turn.turnConfig({ TURN_URL: 'turn:turn.example.org:3478', TURN_TLS_URL: 'turns://turn.example.org:443', TURN_AUTH_SECRET: 'top-secret' });
assert.strictEqual(cfg.url, 'turn:turn.example.org:3478');
assert.strictEqual(cfg.tlsUrl, 'turns:turn.example.org:443');

// With a short-lived secret every entry (TLS included) carries the same expiring credential.
out = turn.iceServers('u7', cfg, 1_800_000_000_000, 3600);
assert.strictEqual(out.iceServers.length, 3);
assert.strictEqual(out.ephemeral, true);
assert.ok(out.iceServers[2].urls.startsWith('turns:'));
assert.ok(out.iceServers.every((s) => s.username === out.iceServers[0].username && s.credential === out.iceServers[0].credential));

// Without any credential there is no entry at all: a browser refuses an unauthenticated turns: url.
out = turn.iceServers('u7', { url: 'turn:turn.example.org:3478', tlsUrl: 'turns:turn.example.org:443' });
assert.deepStrictEqual(out.iceServers, []);

// An unusable TURN_TLS_URL leaves the plain list exactly as it is: one bad URL makes Chromium refuse the whole
// RTCPeerConnection (call.js and support-call.js hand it every entry) before the valid plain relay is tried.
const plainList = ['turn:turn.example.org:3478', 'turn:turn.example.org:3478?transport=tcp'];
for (const bad of [
    'turns:[::1]:bad', 'turns:[zz]:443', 'turns:[::1', 'turns:turn.example.org:bad', 'turns:turn.example.org:0', 'turns:turn.example.org:65536',
    'turns:turn.example.org:443?transport=tcp&transport=udp', 'turns:turn.example.org:443?transport=tcp&transport=tcp',
    'turns:turn.example.org:443?transport=tls', 'turns:turn.example.org:443?foo=bar', 'turns:turn.example.org:443?',
    'turns:-turn.example.org:443', 'turns:turn..example.org:443', 'turns:turn.example.org:443/path', 'turns:turn.example.org:443#x',
]) {
    assert.strictEqual(turn.normalizeTurnsUrl(bad), '', `${bad} is not a usable turns: URL`);
    assert.strictEqual(turn.turnConfig({ TURN_TLS_URL: bad }).tlsUrl, '', `${bad} never reaches the config`);
    out = turn.iceServers('u7', { ...plain, tlsUrl: bad });
    assert.deepStrictEqual(out.iceServers.map((s) => s.urls), plainList, `the plain list survives TURN_TLS_URL=${bad}`);
    out = turn.iceServers('u7', turn.turnConfig({ TURN_URL: 'turn:turn.example.org:3478', TURN_TLS_URL: bad, TURN_AUTH_SECRET: 'fixture' }));
    assert.deepStrictEqual(out.iceServers.map((s) => s.urls), plainList, `the plain list survives TURN_TLS_URL=${bad} from the environment`);
}
// Valid forms still join: a bracketed IPv6 address, one transport.
assert.strictEqual(turn.normalizeTurnsUrl('turns:[2001:db8::1]:443'), 'turns:[2001:db8::1]:443');
assert.strictEqual(turn.normalizeTurnsUrl('turns:turn.example.org:443?transport=tcp'), 'turns:turn.example.org:443?transport=tcp');
assert.strictEqual(turn.normalizeTurnsUrl('turns:192.0.2.7'), 'turns:192.0.2.7');

// The same rule holds for TURN_URL itself: a bad one gives no list at all rather than one the browser refuses.
for (const bad of ['turn:[::1]:bad', 'turn:turn.example.org:3478?transport=tcp&transport=udp', 'turn:turn.example.org:99999', 'turn:[zz]']) {
    assert.strictEqual(turn.normalizeTurnUrl(bad), '', `${bad} is not a usable turn: URL`);
    assert.deepStrictEqual(turn.iceServers('u7', { ...plain, url: bad }).iceServers, [], `TURN_URL=${bad} is left out`);
}

// The party desktop's TLS-on-443 check reads the exact port.
assert.strictEqual(turn.turnUrlParts('turns:turn.example.org:4430').port, 4430);
assert.strictEqual(turn.turnUrlParts('turns:turn.example.org').port, null);

console.log('turn over tls: all checks passed');
