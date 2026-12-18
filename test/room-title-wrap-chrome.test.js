'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('room-title-wrap-chrome: skipped (no Chrome)'); process.exit(0); }
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.css'), 'utf8');
const title = 'The very long room name that used to disappear behind an ellipsis without any way to read the rest';
const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/chat.css"><link rel="stylesheet" href="/chat-shell.css"><style>body{margin:0;width:390px}.oc-room-id{width:270px}.oc-side-list{width:190px}</style></head><body><ul class="oc-side-list"><li><a class="oc-chan" href="/r/x"><span class="oc-chan-hash">#</span><span class="oc-chan-name">${title}</span><span class="oc-muted">lock</span><span class="oc-chan-dot">3</span></a></li></ul><div class="oc-chan-head"><h2>${title} <span class="oc-muted">lock</span></h2><p class="oc-chan-topic">A long topic that must remain readable beside the lock</p></div><div class="oc-room-head"><button class="oc-icon-btn">‹</button><div class="oc-room-id"><h1>${title}<span class="oc-room-lock">lock</span></h1><p class="oc-room-sub">A room</p></div></div></body></html>`;
const server = http.createServer((req, res) => { if (req.url === '/chat.css' || req.url === '/chat-shell.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(__dirname, '..', 'public', 'web', req.url.slice(1)), 'utf8')); } res.writeHead(200, { 'content-type': 'text/html' }); res.end(page); });
(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'room-title-'));
    const b = await h.launch({ tmpDir: tmp });
    try {
        const p = await h.openPage(b, await b.newContext(), { width: 390, height: 844 });
        await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 8000 });
        const r = await p.evaluate(`(() => { const s = document.querySelector('.oc-chan-name'); const h = document.querySelector('.oc-room-id h1'); const sb=s.getBoundingClientRect(), hb=h.getBoundingClientRect(); return { sidebar:{w:sb.width,h:sb.height,sw:s.scrollWidth,cw:s.clientWidth,line:parseFloat(getComputedStyle(s).lineHeight)}, heading:{w:hb.width,h:hb.height,sw:h.scrollWidth,cw:h.clientWidth,line:parseFloat(getComputedStyle(h).lineHeight)}, lock:document.querySelector('.oc-chan-head').textContent.includes('lock'), topic:!!document.querySelector('.oc-chan-topic'), doc:document.documentElement.scrollWidth, client:document.documentElement.clientWidth }; })()`);
        for (const [name, x] of [['sidebar', r.sidebar], ['heading', r.heading]]) {
            assert.ok(x.h > x.line * 1.5, `${name} title wraps over more than one line (${x.h}px)`);
            assert.ok(x.sw <= x.cw + 1, `${name} title has no clipped horizontal text (${x.sw} > ${x.cw})`);
        }
        assert.strictEqual(r.lock, true, 'the sidebar lock remains present');
        assert.strictEqual(r.topic, true, 'the room topic remains present');
        assert.strictEqual(r.doc, r.client, 'no horizontal page overflow at 390px');
        await p.close();
        console.log('room-title-wrap-chrome: 390px sidebar and room heading wrap with lock and topic');
    } finally { await b.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
