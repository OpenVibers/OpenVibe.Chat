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

console.log('turn over tls: all checks passed');
