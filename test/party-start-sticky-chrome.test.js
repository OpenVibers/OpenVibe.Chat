'use strict';
// On a phone the party confirmation's action row stays above the app bar (Codex's UI notes #103 and #104, 12-08: the
// network bar covered Start the party and Not now in the first view). Real Chrome, the real party-home.css: at 390x700
// with a tall confirmation, the row sits above the 58 px bar; on a desktop it stays in the flow. Skipped without Chrome.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('party-start-sticky-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'party-home.css'), 'utf8');
const filler = '<p>Everyone you invite watches the same moment, with a chat beside it.</p>'.repeat(12);
const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Party</title>
<style>${css}</style><style>:root{--ovnav-appbar-h:58px}body{margin:0;padding:0 12px 58px}.bar{position:fixed;left:0;right:0;bottom:0;height:58px;background:#333}</style></head>
<body><section class="oc-party-confirm pty-confirm"><h1>Start a watch party?</h1>${filler}
<form method="post" action="/new"><button type="submit" class="oc-button">Start the party</button> <a href="/">Not now</a></form>${filler}</section><div class="bar"></div></body></html>`;

(async () => {
    const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'party-sticky-'));
    const browser = await h.launch({ tmpDir });
    try {
        const phone = await h.openPage(browser, await browser.newContext(), { width: 390, height: 700 });
        await phone.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 6000 });
        const r = await phone.evaluate("(() => { const b = document.querySelector('.pty-confirm .oc-button').getBoundingClientRect(); return { top: b.top, bottom: b.bottom }; })()");
        assert.ok(r.bottom <= 700 - 58 + 1 && r.top >= 0, `phone: Start the party is in sight above the bar (${Math.round(r.top)}-${Math.round(r.bottom)}, bar at ${700 - 58})`);
        // The row's backdrop reaches the edges without passing them: the page keeps a 12 px gutter on a phone (12-11,
        // UI note #480: the row bled 16 px and the page scrolled 4 px sideways).
        const sw = await phone.evaluate('document.documentElement.scrollWidth');
        assert.ok(sw <= 390, `phone: no sideways scroll (${sw})`);
        const desk = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 700 });
        await desk.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 6000 });
        const pos = await desk.evaluate("getComputedStyle(document.querySelector('.pty-confirm form')).position");
        assert.strictEqual(pos, 'static', 'desktop: the row stays in the page');
        console.log('party-start-sticky-chrome: on a phone Start the party stays above the app bar; on a desktop it stays in the page');
    } finally {
        await browser.close();
        server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
