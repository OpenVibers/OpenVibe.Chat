'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('room-title-wrap-chrome: skipped (no Chrome)'); process.exit(0); }
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.css'), 'utf8');
const title = 'The very long room name that used to disappear behind an ellipsis without any way to read the rest';
const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/chat.css"><style>body{margin:0;width:390px}.oc-room-id{width:270px}</style></head><body><div class="oc-room-head"><button class="oc-icon-btn">‹</button><div class="oc-room-id"><h1>${title}</h1><p class="oc-room-sub">A room</p></div></div></body></html>`;
const server = http.createServer((req, res) => { if (req.url === '/chat.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(css); } res.writeHead(200, { 'content-type': 'text/html' }); res.end(page); });
(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'room-title-'));
    const b = await h.launch({ tmpDir: tmp });
    try {
        const p = await h.openPage(b, await b.newContext(), { width: 390, height: 844 });
        await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 8000 });
        const r = await p.evaluate(`(() => { const h = document.querySelector('.oc-room-id h1'); const b = h.getBoundingClientRect(); return { text: h.innerText, w: b.width, h: b.height, sw: h.scrollWidth, cw: h.clientWidth, line: parseFloat(getComputedStyle(h).lineHeight), doc: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }; })()`);
        assert.strictEqual(r.text, title);
        assert.ok(r.h > r.line * 1.5, `the long title wraps over more than one line (${r.h}px)`);
        assert.ok(r.sw <= r.cw + 1, `the title has no clipped horizontal text (${r.sw} > ${r.cw})`);
        assert.strictEqual(r.doc, r.client, 'no horizontal page overflow at 390px');
        await p.close();
        console.log('room-title-wrap-chrome: 390px room title wraps with no clipping');
    } finally { await b.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
