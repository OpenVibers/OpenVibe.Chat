'use strict';
// On a phone the party confirmation's action row stays above the app bar (Codex's UI notes #103 and #104, 12-08: the
// network bar covered Start the party and Not now in the first view). Real Chrome, the real chat.css and party-home.css
// and the /new confirmation's markup inside the page's real <main class="oc-main">: at 390x700 with a tall confirmation,
// the row sits above the 58 px bar; on a desktop it stays in the flow. The row's painted box (padding and the negative
// margins included) is measured, not only the page's width: it must reach both screen edges and pass neither (UI note
// #480 and config-agent-1205: the row made the page 394 px wide; then the gutter grew to 16 px and the 12 px bleed left
// 4 px strips). Skipped without Chrome.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('party-start-sticky-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }

const WEB = path.join(__dirname, '..', 'public', 'web');
const css = ['chat.css', 'party-home.css'].map((f) => fs.readFileSync(path.join(WEB, f), 'utf8')).join('\n');
const filler = '<p>Everyone you invite watches the same moment, with a chat beside it.</p>'.repeat(12);
const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Party</title>
<style>${css}</style><style>:root{--ovnav-appbar-h:58px}body{padding-bottom:58px}.bar{position:fixed;left:0;right:0;bottom:0;height:58px;background:#333}</style></head>
<body><main id="main" class="oc-main"><section class="oc-party-confirm pty-confirm"><h1>Start a watch party?</h1>${filler}
<p class="oc-lede"><strong>A very long video title that wraps over more than one line on a phone</strong> <span class="oc-muted">from openvibe.live</span></p>
<form method="post" action="/new"><input type="hidden" name="media" value="x"><button type="submit" class="oc-button">Start the party</button> <a href="/" class="oc-muted">Not now</a></form>${filler}</section></main><div class="bar"></div></body></html>`;
// The row's painted box, the page's width, and where the row's words start against the page's text.
const MEASURE = `(() => {
    const f = document.querySelector('.pty-confirm form');
    const r = f.getBoundingClientRect();
    const cs = getComputedStyle(f);
    const btn = document.querySelector('.pty-confirm .oc-button').getBoundingClientRect();
    const h1 = document.querySelector('.pty-confirm h1').getBoundingClientRect();
    return { left: r.left, right: r.right, marginL: parseFloat(cs.marginLeft), marginR: parseFloat(cs.marginRight), position: cs.position,
        vw: document.documentElement.clientWidth, sw: document.documentElement.scrollWidth, bodySw: document.body.scrollWidth,
        btnTop: btn.top, btnBottom: btn.bottom, btnLeft: btn.left, textLeft: h1.left };
})()`;

(async () => {
    const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'party-sticky-'));
    const browser = await h.launch({ tmpDir });
    try {
        const phone = await h.openPage(browser, await browser.newContext(), { width: 390, height: 700 });
        await phone.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 6000 });
        const p = await phone.evaluate(MEASURE);
        assert.ok(p.btnBottom <= 700 - 58 + 1 && p.btnTop >= 0, `phone: Start the party is in sight above the bar (${Math.round(p.btnTop)}-${Math.round(p.btnBottom)}, bar at ${700 - 58})`);
        assert.strictEqual(p.position, 'sticky', 'phone: the row is sticky');
        // The painted row, padding and bleed included, spans the screen exactly: no 4 px past an edge, no 4 px strip.
        assert.ok(Math.abs(p.left) < 0.5, `phone: the row's backdrop starts at the left edge (${p.left}, margin ${p.marginL})`);
        assert.ok(Math.abs(p.right - p.vw) < 0.5, `phone: the row's backdrop ends at the right edge (${p.right} of ${p.vw}, margin ${p.marginR})`);
        assert.ok(p.sw <= 390 && p.bodySw <= 390, `phone: no sideways scroll (document ${p.sw}, body ${p.bodySw})`);
        assert.ok(Math.abs(p.btnLeft - p.textLeft) < 0.5, `phone: Start the party lines up with the page's text (${p.btnLeft} vs ${p.textLeft})`);
        const desk = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 700 });
        await desk.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 6000 });
        const d = await desk.evaluate(MEASURE);
        assert.strictEqual(d.position, 'static', 'desktop: the row stays in the page');
        assert.ok(d.marginL === 0 && d.marginR === 0, `desktop: the row does not bleed (${d.marginL}, ${d.marginR})`);
        assert.ok(d.sw <= 1280, `desktop: no sideways scroll (${d.sw})`);
        console.log('party-start-sticky-chrome: on a phone Start the party stays above the app bar and its row spans the screen exactly; on a desktop it stays in the page');
    } finally {
        await browser.close();
        server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
