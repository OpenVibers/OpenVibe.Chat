'use strict';
// A guest's Who is here waits for the first roster (server/web/global-toolbar.js and pages.js render it hidden;
// public/web/chat.js hereList shows it). Until then it takes no room: in the app (framed, chat-shell.css) and on the
// plain page (chat.css). Shown early it was a wide empty pill with a 180 px people glyph that wrapped the 390 px toolbar
// onto a third row, and when the roster came the toolbar, the banner under it and the feed jumped 44 px up (main 0f83405:
// a press on the banner landed under it). The socket is a stub that answers nothing until the test sends a roster.
// node --import ./test/helpers/pg-preload.mjs test/global-here-hidden-chrome.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const b = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) {
    console.log('global-here-hidden-chrome: skipped (no Chrome)');
    process.exit(0);
}
const { boot } = require('./helpers');

// The page's socket: open, silent; a 'here-roster' event on the document delivers one guest's roster.
const silentSocket = '(' + function () {
    class SilentSocket {
        constructor() { this.readyState = 1; window.silentSocket = this; setTimeout(() => this.onopen && this.onopen(), 0); }
        send() {}
        close() {}
    }
    window.WebSocket = SilentSocket;
    document.addEventListener('here-roster', () => window.silentSocket && window.silentSocket.onmessage &&
        window.silentSocket.onmessage({ data: JSON.stringify({ type: 'users-list', users: { logged: [], anonCount: 1, hiddenCount: 0 } }) }));
}.toString() + ')();';

const look = '(function () { var btn = document.getElementById("oc-here"), head = btn && btn.closest(".oc-chan-head, .oc-room-title");'
    + ' return { has: Boolean(btn), hidden: btn ? btn.hidden : null, boxes: btn ? btn.getClientRects().length : -1,'
    + ' roster: btn ? btn.classList.contains("has-roster") : false, head: head ? Math.round(head.getBoundingClientRect().height) : -1,'
    + ' app: Boolean(document.querySelector(".oc-global-toolbar")), embedded: document.body.classList.contains("oc-embedded"), width: innerWidth }; })()';

async function frameView(page, base) {
    let id;
    await b.eventually(async () => {
        const { frameTree } = await page.send('Page.getFrameTree');
        id = frameTree.childFrames?.find(({ frame }) => frame.url === base + '/')?.frame.id;
        assert.ok(id, 'the host loaded the embedded Global page');
    }, { timeout: 8000 });
    const { executionContextId: contextId } = await page.send('Page.createIsolatedWorld', { frameId: id, worldName: 'here-hidden-check' });
    return async (expression) => {
        const r = await page.send('Runtime.evaluate', { contextId, expression, returnByValue: true, awaitPromise: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        return r.result.value;
    };
}

(async () => {
    let h, chrome, launching;
    const scratch = globalThis.__ovChatTestDbReady || globalThis.__ovChatTestDb ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'ov-here-hidden-'));
    const standaloneDb = scratch ? { CHAT_PGLITE_DIR: path.join(scratch, 'db'), DATABASE_URL: '', DATABASE_DIRECT_URL: '' } : {};
    const host = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0}iframe{display:block;border:0;width:100%;height:100vh}</style><iframe title="Chat" src="' + h.base + '/"></iframe>');
    });
    try {
        await new Promise(resolve => host.listen(0, '127.0.0.1', resolve));
        const parent = 'http://127.0.0.1:' + host.address().port;
        launching = b.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        launching.catch(() => {});
        h = await boot({ env: { ...standaloneDb, ALLOWED_ORIGINS: parent, LIVE_TIMEOUT_MS: '15000' } });
        chrome = await launching;
        for (const framed of [true, false]) for (const width of [390, 1280]) {
            const cell = (framed ? 'app in a frame' : 'plain page') + ' at ' + width;
            const ctx = await chrome.newContext();
            const page = await b.openPage(chrome, ctx, { width, height: 844 });
            try {
                await page.send('Page.addScriptToEvaluateOnNewDocument', { source: silentSocket });
                if (framed) assert.ok((await page.send('Network.setCookie', { name: 'ov_embed', value: encodeURIComponent(parent), url: h.base, secure: true })).success);
                await page.goto(framed ? parent : h.base, { maxMs: 15000, quietMs: 60 });
                const view = framed ? await frameView(page, h.base) : page.evaluate;
                let before;
                await b.eventually(async () => {
                    before = await view(look);
                    assert.equal(before.app, framed, cell + ': a framed guest gets the app, a direct guest the plain page');
                    assert.equal(before.embedded, framed, cell + ' embed mode');
                    assert.ok(before.has, cell + ': the page carries Who is here');
                }, { timeout: 20000 });
                assert.equal(before.width, width, cell + ' viewport');
                assert.equal(before.hidden, true, cell + ': no roster yet, so Who is here is hidden');
                assert.equal(before.boxes, 0, cell + ': the hidden Who is here takes no room');
                await view('document.dispatchEvent(new Event("here-roster"))');
                await b.eventually(async () => {
                    const after = await view(look);
                    assert.ok(after.roster && !after.hidden && after.boxes > 0, cell + ': the roster shows Who is here');
                    // Only the app's phone toolbar wrapped; the plain page's title row is checked for the same promise.
                    assert.equal(after.head, before.head, cell + ': the header keeps its height when the roster comes (' + before.head + ' → ' + after.head + ')');
                });
            } finally { try { await page.close(); } finally { await ctx.dispose(); } }
        }
        console.log('global-here-hidden-chrome: Who is here takes no room before the roster, framed app and plain page, 390 and 1280');
    } finally {
        if (!chrome && launching) chrome = await launching.catch(() => null);
        if (chrome) await chrome.close();
        if (h) await h.close();
        if (host.listening) await new Promise(resolve => host.close(resolve));
        if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
    }
})().then(() => process.exit(0), err => { console.error(err); process.exit(1); });
