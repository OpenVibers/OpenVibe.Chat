'use strict';
// Vibe's ideas on a phone (UI note #475, 12-11; #270, 12-08): every idea shows whole at 390 px. As a row you swipe, the
// third was cut at the screen's edge with nothing saying the row moves on; they wrap onto a second line now, centred,
// each as wide as its words. Real Chrome on the real vibe.css; the markup is the page's own (vibe-pages SUGGESTIONS).
// Skipped (exit 0) without Chrome or with OV_SKIP_BROWSER=1.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'vibe.css'), 'utf8');
assert.ok(!/\.vb-suggest li[^{]*\{[^}]*display: none/.test(css), 'no idea hidden');

const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('vibe chips: skipped (no Chrome)'); process.exit(0); }
// The page's own ideas, read from its source (loading the page module would start the server's requires).
const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'vibe-pages.js'), 'utf8');
const SUGGESTIONS = [...src.slice(src.indexOf('const SUGGESTIONS'), src.indexOf('];', src.indexOf('const SUGGESTIONS'))).matchAll(/title: '([^']+)', prompt: '([^']+)'/g)].map((m) => ({ title: m[1], prompt: m[2] }));
assert.ok(SUGGESTIONS.length >= 3, 'the ideas were read');
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/vibe.css">
<body style="margin:0"><main style="padding:0 16px"><ul class="vb-suggest">${SUGGESTIONS.map((s) => `<li><button type="button" class="vb-chip" data-prompt="${esc(s.prompt)}"><b>${esc(s.title)}</b></button></li>`).join('')}</ul></main>`;
const server = http.createServer((req, res) => {
    if (req.url === '/vibe.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(css); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(page);
});
(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-vibe-chips-'));
    const browser = await h.launch({ tmpDir });
    try {
        for (const width of [360, 390]) {
            const pg = await h.openPage(browser, await browser.newContext(), { width, height: 800 });
            await pg.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 5000 });
            const m = await pg.evaluate(`(() => {
                const ul = document.querySelector('.vb-suggest');
                const chips = [...ul.querySelectorAll('.vb-chip')].map((c) => { const r = c.getBoundingClientRect(); const b = c.querySelector('b'); return { title: b.textContent, left: r.left, right: r.right, cut: b.scrollWidth > b.clientWidth + 1 }; });
                return { chips, ulScroll: ul.scrollWidth - ul.clientWidth, page: document.documentElement.scrollWidth, vw: innerWidth };
            })()`);
            assert.strictEqual(m.chips.length, SUGGESTIONS.length, 'every idea is there');
            for (const c of m.chips) {
                assert.ok(c.left >= 16 - 0.5 && c.right <= m.vw - 16 + 0.5, `${width} px: "${c.title}" is inside the gutters (${Math.round(c.left)}..${Math.round(c.right)})`);
                assert.ok(!c.cut, `${width} px: "${c.title}" shows whole, not cut`);
            }
            assert.ok(m.ulScroll <= 1, `${width} px: the row does not scroll sideways (${m.ulScroll})`);
            assert.strictEqual(m.page, m.vw, `${width} px: the page is as wide as the screen`);
        }
        console.log('vibe chips: every idea shows whole on a phone');
    } finally { await browser.close(); server.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); }
})().catch((err) => { console.error(err); process.exit(1); });
