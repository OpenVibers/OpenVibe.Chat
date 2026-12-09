'use strict';
// Chat settings: Save stays at the end of the form until something is changed, then it holds the bottom of the screen
// (UI note #167, 12-09: at 320 px the always-sticky Save covered the badges switch and the next row while scrolling).
// Real Chrome, the real chat.css and chat-shell.js, at 320x650:
//   - unchanged: Save is in the form's flow, and the rows in view are not covered;
//   - a switch flipped: Save holds the bottom of the screen;
//   - submitted: unchanged again.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('settings-save-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', 'web', f), 'utf8');
const row = (i) => `<label class="oc-set-row"><span class="oc-set-text">Setting ${i}</span><input type="checkbox" name="s${i}" id="s${i}"></label>`;
const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Settings</title>
<style>${read('chat.css')}</style><style>body{margin:0}.oc-set-row{display:flex;justify-content:space-between;min-height:56px}</style></head>
<body><div data-oc-app><main><form class="oc-settings" method="post" action="/settings" onsubmit="event.preventDefault()">
<section class="oc-set">${Array.from({ length: 16 }, (_, i) => row(i)).join('')}</section>
<p class="oc-set-save"><button type="submit">Save settings</button></p></form></main></div>
<script>${read('chat-shell.js')}</script></body></html>`;

(async () => {
    const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-savebar-'));
    const browser = await h.launch({ tmpDir });
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 320, height: 650 });
        await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 6000 });
        const state = "(() => { const s = document.querySelector('.oc-set-save'); const r = s.getBoundingClientRect(); return { pos: getComputedStyle(s).position, top: Math.round(r.top), bottom: Math.round(r.bottom), vh: innerHeight }; })()";
        // Scrolled into the middle of the form, nothing changed: Save is at the end of the form, out of view, covering nothing.
        await p.evaluate("document.getElementById('s6').scrollIntoView({ block: 'center' }); 1");
        let s = await p.evaluate(state);
        assert.strictEqual(s.pos, 'static', 'unchanged: Save sits in the form');
        assert.ok(s.top >= s.vh, `unchanged: Save is not over the rows in view (top ${s.top} of ${s.vh})`);
        // A switch flipped: Save holds the bottom of the screen.
        await p.evaluate("document.getElementById('s6').click(); 1");
        await h.eventually(async () => {
            s = await p.evaluate(state);
            assert.strictEqual(s.pos, 'sticky', 'changed: Save holds the bottom');
            assert.ok(s.bottom <= s.vh + 1 && s.top < s.vh, `changed: Save is in view (${s.top}-${s.bottom} of ${s.vh})`);
        });
        // Submitted: unchanged again.
        await p.evaluate("document.querySelector('.oc-settings').dispatchEvent(new Event('submit', { cancelable: true })); 1");
        s = await p.evaluate(state);
        assert.strictEqual(s.pos, 'static', 'submitted: back in the form');
        console.log('settings-save-chrome: Save waits at the end of the form until something changes, then holds the bottom: passed');
    } finally {
        await browser.close();
        server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
