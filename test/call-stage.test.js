'use strict';
/**
 * The call stage (public/web/call.js, 2026-12-02, the owner: the call should open "like the openvibe.chat discord
 * clone", with "a settings button that brings you to mic settings"): one control bar (microphone, camera, devices,
 * full screen, leave), a tile per person, a camera only in a call whose mode has one, and the server's speaking,
 * mute and camera states on the tiles. In a small fake DOM, like capture-on-load.test.js.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function runCallPage(page) {
    const byId = {}, sockets = [];
    const node = (id = null) => ({
        id, hidden: false, disabled: false, textContent: '', className: '', children: [], attrs: {}, handlers: {},
        appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
        setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k]; }, removeAttribute(k) { delete this.attrs[k]; },
        addEventListener(ev, fn) { this.handlers[ev] = fn; }, remove() { this.removed = true; }, focus() {}, querySelector: () => null,
    });
    function WebSocket(url) { this.url = url; this.readyState = 1; this.sent = []; sockets.push(this); }
    WebSocket.prototype.send = function (d) { this.sent.push(JSON.parse(d)); };
    WebSocket.prototype.close = function () { this.closed = true; };
    function RTCPeerConnection() { this.connectionState = 'new'; this.transceivers = []; this.senders = []; }
    RTCPeerConnection.prototype.close = function () {};
    RTCPeerConnection.prototype.addTrack = function (t) { const s = { track: t, replaceTrack: async () => {} }; this.senders.push(s); return s; };
    RTCPeerConnection.prototype.addTransceiver = function (kind, o) { const t = { kind, direction: o.direction, sender: { replaceTrack: async () => {} }, receiver: { track: { kind } } }; this.transceivers.push(t); return t; };
    RTCPeerConnection.prototype.getTransceivers = function () { return this.transceivers; };
    RTCPeerConnection.prototype.getSenders = function () { return this.senders; };
    RTCPeerConnection.prototype.createOffer = async function () { return { type: 'offer', sdp: 'v=0' }; };
    RTCPeerConnection.prototype.setLocalDescription = async function (d) { this.localDescription = d; };
    const audio = { kind: 'audio', enabled: true, stop() {} };
    const document = {
        cookie: '', hidden: false, title: 'Call',
        getElementById: (id) => (byId[id] = byId[id] || node(id)),
        createElement: (tag) => { const n = node(); n.tag = tag; return n; },
        createTextNode: (text) => ({ textContent: text }),
        querySelector: () => null, addEventListener() {}, body: node('body'),
    };
    const ctx = {
        window: { __OV_PAGE: { chat: page }, RTCPeerConnection, WebSocket, addEventListener() {} },
        WebSocket, RTCPeerConnection,
        navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [audio], getAudioTracks: () => [audio], getVideoTracks: () => [] }) } },
        location: { protocol: 'https:', host: 'openvibe.chat', href: '' },
        document, JSON, Number, String, Map, Promise, Object,
        fetch: async (url) => ({ ok: true, json: async () => (/ice-servers/.test(String(url)) ? { iceServers: [{ urls: 'turn:relay.test:3478', username: 'u', credential: 'c' }] } : {}) }),   // relay-only calls need a TURN server (12-18)
        setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'call.js'), 'utf8'), ctx);
    return { byId, sockets };
}
const tick = () => new Promise((r) => setImmediate(r));
const tileOf = (s, name) => s.byId['oc-call-people'].children.find((li) => li.children[1] && li.children[1].children[1].textContent.startsWith(name));

(async () => {
    // Before joining: the bar is built and hidden; the join button is the only control.
    const s = runCallPage({ view: 'call', call: { channel: 'user-1-abc', join: true, talk: true } });
    const bar = s.byId['oc-call'].children.find((c) => c.className === 'oc-call-bar');
    assert.ok(bar, 'the stage has one control bar');
    assert.deepStrictEqual(bar.children.map((b) => b.id), ['oc-call-mute', 'oc-call-cam', 'oc-call-devices-btn', 'oc-call-full', 'oc-call-leave'],
        'microphone, camera, devices, full screen, leave');
    assert.strictEqual(bar.hidden, true, 'hidden until the call is joined');
    const btn = (id) => bar.children.find((b) => b.id === id);
    assert.strictEqual(btn('oc-call-devices-btn').attrs['aria-label'], 'Microphone, speaker and camera');

    // Joined a camera call with Bob in it: tiles, the bar, the camera button.
    s.byId['oc-call-join'].handlers.click();
    await tick(); await tick();
    const call = s.sockets.find((x) => /\/ws\/call/.test(x.url));
    call.onmessage({ data: JSON.stringify({ type: 'welcome', peerId: 'p1', callMode: 'mic+cam', participants: [{ peerId: 'p1', displayName: 'Alice' }, { peerId: 'p2', displayName: 'Bob', cameraOff: true }] }) });
    assert.strictEqual(bar.hidden, false, 'joined: the bar shows');
    assert.strictEqual(btn('oc-call-cam').hidden, false, 'a camera call has the camera button');
    assert.match(s.byId['oc-call'].className, /\bis-joined\b/);
    assert.match(s.byId['oc-call-people'].className, /\boc-tiles\b/, 'the people list is tiles');
    assert.ok(tileOf(s, 'Alice (you)') && tileOf(s, 'Bob'), 'a tile per person, yours marked');

    // The server's states reach Bob's tile.
    call.onmessage({ data: JSON.stringify({ type: 'peer-speaking', peerId: 'p2', speaking: true }) });
    assert.match(tileOf(s, 'Bob').className, /\bis-speaking\b/, 'a ring while Bob talks');
    call.onmessage({ data: JSON.stringify({ type: 'peer-muted', peerId: 'p2', muted: true }) });
    assert.doesNotMatch(tileOf(s, 'Bob').className, /\bis-speaking\b/, 'a muted person shows no ring');
    assert.strictEqual(tileOf(s, 'Bob').children[1].children[0].className, 'oc-tile-state is-muted');
    call.onmessage({ data: JSON.stringify({ type: 'peer-left', peerId: 'p2' }) });
    assert.ok(tileOf(s, 'Bob').removed, 'a person who leaves loses the tile');

    // A moderator turning your camera off: the button is disabled.
    call.onmessage({ data: JSON.stringify({ type: 'force-camera-off', forceCameraOff: true }) });
    assert.strictEqual(btn('oc-call-cam').disabled, true);

    // A voice-only call has no camera button.
    const v = runCallPage({ view: 'call', call: { channel: 'support-1', join: true, talk: true } });
    v.byId['oc-call-join'].handlers.click();
    await tick(); await tick();
    const vbar = v.byId['oc-call'].children.find((c) => c.className === 'oc-call-bar');
    v.sockets.find((x) => /\/ws\/call/.test(x.url)).onmessage({ data: JSON.stringify({ type: 'welcome', peerId: 'p1', callMode: 'mic', participants: [{ peerId: 'p1', displayName: 'Alice' }] }) });
    assert.strictEqual(vbar.children.find((b) => b.id === 'oc-call-cam').hidden, true, 'a voice call: no camera');

    // Leaving puts the plain list back.
    s.byId['oc-call-leave'].handlers.click();
    assert.strictEqual(bar.hidden, true);
    assert.doesNotMatch(s.byId['oc-call-people'].className, /\boc-tiles\b/);
    console.log('✅ call stage test passed');
})().catch((e) => { console.error(e); process.exit(1); });
