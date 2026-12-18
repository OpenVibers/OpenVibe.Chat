'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { cleanCandidate, cleanSdp } = require('../server/calls/relay-signaling');

const relay = 'candidate:44 1 UDP 1677734911 198.51.100.4 55555 typ relay';
const direct = 'candidate:45 1 UDP 2122260223 192.0.2.17 54444 typ host';
const reflected = 'candidate:46 1 UDP 1686052863 192.0.2.24 53333 typ srflx';
const clean = cleanCandidate({ candidate: relay + ' raddr 192.0.2.17 rport 54444 generation 0 ufrag ice0 network-cost 50', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'ice0' });
assert.deepEqual(clean, { candidate: relay + ' raddr 0.0.0.0 rport 0 generation 0 ufrag ice0 network-cost 50', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'ice0' });
for (const candidate of [direct, reflected, direct.replace('typ host', 'typ prflx')]) {
    assert.equal(cleanCandidate({ candidate, sdpMid: '0' }), null, 'only the relay type is signaled');
}
assert.deepEqual(cleanCandidate({ candidate: '', sdpMLineIndex: 0 }), { candidate: '', sdpMLineIndex: 0 }, 'end of gathering survives');
assert.equal(cleanCandidate({ candidate: relay }), null, 'trickle still requires its media index or id');

const offer = { type: 'offer', sdp: [
    'v=0', 'o=- 17392 2 IN IP4 192.0.2.17', 's=-', 't=0 0', 'a=group:BUNDLE 0 1',
    'm=audio 55555 UDP/TLS/RTP/SAVPF 111', 'c=IN IP4 198.51.100.4', 'a=mid:0', 'a=rtcp-mux',
    'a=rtcp:54444 IN IP4 192.0.2.17', 'a=ice-ufrag:ice0', 'a=ice-pwd:fixture-synthetic-ice-password',
    'a=' + direct, 'a=' + reflected, 'a=' + relay + ' raddr 192.0.2.17 rport 54444',
    'a=rtpmap:111 opus/48000/2', 'a=fingerprint:sha-256 12:34',
    'm=video 9 UDP/TLS/RTP/SAVPF 96', 'c=IN IP6 2001:db8::1', 'a=mid:1', 'a=sendrecv',
    'a=remote-candidates:1 192.0.2.24 53333', '',
].join('\r\n') };
const sdp = cleanSdp(offer, 'offer');
assert.equal(sdp.type, 'offer');
assert.match(sdp.sdp, /o=- 17392 2 IN IP4 0\.0\.0\.0/);
assert.match(sdp.sdp, /m=audio 55555 UDP\/TLS\/RTP\/SAVPF 111\r\nc=IN IP4 198\.51\.100\.4/, 'keep the actual relay default for audio');
assert.match(sdp.sdp, /a=rtcp:54444 IN IP4 0\.0\.0\.0/);
assert.match(sdp.sdp, /m=video 9 UDP\/TLS\/RTP\/SAVPF 96\r\nc=IN IP6 ::/);
assert.match(sdp.sdp, /a=candidate:44 1 UDP 1677734911 198\.51\.100\.4 55555 typ relay raddr 0\.0\.0\.0 rport 0/);
assert.match(sdp.sdp, /a=rtpmap:111 opus\/48000\/2/);
assert.match(sdp.sdp, /a=fingerprint:sha-256 12:34/);
assert.match(sdp.sdp, /a=group:BUNDLE 0 1/);
assert.doesNotMatch(sdp.sdp, /192\.0\.2\.|2001:db8|typ host|typ srflx|remote-candidates/);
assert.equal(cleanSdp(offer, 'answer'), null, 'frame and description types must agree');

(async () => {
    // Same contract consumed by inbox.js: a failed start clears the call handle and permits retry.
    const states = [];
    let opened = false, micStopped = false;
    const ctx = { window: { RTCPeerConnection: function () {}, WebSocket: function () {} }, navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop: () => { micStopped = true; } }] }) } },
        WebSocket: function () { opened = true; },
        fetch: async () => ({ ok: true, json: async () => ({ iceServers: [] }) }) };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'support-call.js'), 'utf8'), ctx);
    ctx.window.OVSupportCall.join({ channel: 'support-local', onState: (state) => states.push(state) });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(states, ['joining', 'error']);
    assert.equal(micStopped, true, 'a call that cannot start releases capture');
    assert.equal(opened, false, 'no signaling connection is attempted without a relay');
    console.log('calls-relay-signaling: relay types only, address redaction without changing media, and support retries');
})().catch(error => { console.error(error); process.exitCode = 1; });
