'use strict';
/**
 * No capture until a press: the 1:1 call page (public/web/call.js) must not ask for
 * the microphone when it opens. Only pressing "Turn on microphone" (#oc-call-join)
 * may call getUserMedia. A browser test with a getUserMedia spy in the style of
 * dm-calls.test.js runScript, plus source checks.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function runCallPage(page, relays = [{ urls: 'turn:relay.test:3478', username: 'u', credential: 'c' }]) {
    const byId = {}, created = [], sockets = [], fetches = [];
    let gumCalls = 0;
    const listeners = {};
    const node = (id = null) => ({
        id, hidden: false, disabled: false, textContent: '', className: '', children: [], attrs: {}, handlers: {},
        appendChild(c) { this.children.push(c); return c; }, setAttribute(k, v) { this.attrs[k] = v; },
        removeAttribute(k) { delete this.attrs[k]; },
        addEventListener(ev, fn) { this.handlers[ev] = fn; }, remove() { this.removed = true; }, focus() {},
        querySelector: () => null,
    });
    function WebSocket(url) { this.url = url; this.readyState = 1; this.sent = []; sockets.push(this); }
    WebSocket.prototype.send = function (d) { this.sent.push(JSON.parse(d)); };
    WebSocket.prototype.close = function () { this.closed = true; };
    function RTCPeerConnection() { this.connectionState = 'new'; }
    RTCPeerConnection.prototype.close = function () {};
    const document = {
        cookie: '', hidden: false, title: 'Call',
        getElementById: (id) => (byId[id] = byId[id] || node(id)),
        createElement: (tag) => { const n = node(); n.tag = tag; created.push(n); return n; },
        createTextNode: (text) => ({ textContent: text }),
        querySelector: () => null, addEventListener() {}, body: node('body'),
    };
    const ctx = {
        window: { __OV_PAGE: { chat: page }, RTCPeerConnection, WebSocket,   // keeps its listeners: beforeunload is counted
            addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || new Set()).add(fn); },
            removeEventListener(ev, fn) { if (listeners[ev]) listeners[ev].delete(fn); } },
        WebSocket, RTCPeerConnection,
        navigator: { mediaDevices: { getUserMedia: async () => { gumCalls++; return { getTracks: () => [] }; } } },
        location: { protocol: 'https:', host: 'openvibe.chat', href: '' },
        document, JSON, Number, String, Map, Promise,
        fetch: async (url) => { fetches.push(url); return { ok: true, json: async () => ({ iceServers: relays }) }; },
        setTimeout: (fn) => 0, clearTimeout: () => {}, setInterval: () => 0,
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'call.js'), 'utf8'), ctx);
    return { byId, sockets, fetches, gumCalls: () => gumCalls, guards: () => (listeners.beforeunload ? listeners.beforeunload.size : 0) };
}

async function checkCapture() {
    const tick = () => new Promise((resolve) => setImmediate(resolve));
    // Even the legacy auto flag must not ask for a microphone or open a call on page load.
    for (const auto of [false, true]) {
        const s = runCallPage({ view: 'call', call: { channel: 'user-1-abc', join: true, talk: true, auto } });
        assert.strictEqual(s.gumCalls(), 0);
        assert.strictEqual(s.sockets.length, 0);
        assert.strictEqual(s.byId['oc-call-join'].hidden, false);
        s.byId['oc-call-join'].handlers.click();
        await tick();
        assert.strictEqual(s.sockets.length, 1);
        assert.strictEqual(s.gumCalls(), 0, 'wait for admission before asking for a microphone');
        s.sockets[0].onmessage({ data: JSON.stringify({ type: 'welcome', peerId: 'one', canTalk: true, participants: [] }) });
        assert.strictEqual(s.gumCalls(), 1, 'a pressed and admitted call asks for its microphone once');
        assert.strictEqual(s.guards(), 1, 'in the call: one beforeunload guard');
    }
    for (const relays of [[], [{ urls: 'stun:relay.test:3478' }]]) {
        const s = runCallPage({ view: 'call', call: { channel: 'user-1-abc', join: true, talk: true } }, relays);
        s.byId['oc-call-join'].handlers.click();
        await tick();
        assert.strictEqual(s.gumCalls(), 0, 'no TURN means no capture');
        assert.strictEqual(s.sockets.length, 0, 'no TURN means no socket or fallback');
        assert.match(s.byId['oc-call-status'].textContent, /relay is not reachable/);
        assert.strictEqual(s.guards(), 0, 'no relay, no call: no beforeunload guard left on the window');
    }
}
// Source checks: the server must not re-arm auto-join, and the button must be the press.
{
    const pages = fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'pages.js'), 'utf8');
    assert.ok(!/auto:\s*true/.test(pages), 'GET /call/:channel must not set auto:true');
    const callJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'call.js'), 'utf8');
    assert.ok(!/cfg\.call\.auto/.test(callJs), 'call.js must not auto-join on load');
    assert.ok(pages.includes('>Turn on microphone</button>'), 'the call page button says Turn on microphone');
    assert.ok(pages.includes('oc-call-join-note'), 'one line under the button says what it is for');
    console.log('OK capture-on-load: no auto-join in server or client source');
}

checkCapture().then(() => console.log('capture: explicit press and relay admission required'), (err) => { console.error(err); process.exitCode = 1; });
