'use strict';
// Chat#894: the real private-room sidebar row and channel header wrap at phone and desktop widths.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('room-title-wrap-chrome: skipped (no Chrome)'); process.exit(0); }
const shell = require('../server/web/shell');
const title = 'The very long room name that used to disappear behind an ellipsis without any way to read the rest';
const topic = 'A long topic that must stay readable beside the lock and the room controls';
const row = shell.sideRooms({ mine: [{ slug: 'private-room', name: title, private: true, unread: 2 }] });
const header = shell.channelHeader({ name: title, topic });
const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/chat.css"><link rel="stylesheet" href="/chat-shell.css"><style>body{margin:0}.oc-side-list{width:190px}</style></head><body>${row}<main>${header}</main></body></html>`;
const server = http.createServer((req, res) => {
    if (req.url === '/chat.css' || req.url === '/chat-shell.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(__dirname, '..', 'public', 'web', req.url.slice(1)), 'utf8')); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
});
(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-room-'));
    const b = await h.launch({ tmpDir: tmp });
    try {
        for (const width of [390, 1280]) {
            const p = await h.openPage(b, await b.newContext(), { width, height: 844 });
            await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 8000 });
            const r = await p.evaluate(`(() => { const s=document.querySelector('.oc-chan-name'), h=document.querySelector('.oc-chan-title'), t=document.querySelector('.oc-chan-topic'), box=(e)=>{const b=e.getBoundingClientRect();return {w:b.width,h:b.height,sw:e.scrollWidth,cw:e.clientWidth,line:parseFloat(getComputedStyle(e).lineHeight)}}; return {sidebar:box(s), heading:box(h), topic:box(t), lock:!!document.querySelector('.oc-chan .oc-muted svg'), controls:document.querySelectorAll('.oc-chan-tools .oc-icon-btn').length, text:document.querySelector('.oc-chan-name').textContent, topicText:t && t.textContent, doc:document.documentElement.scrollWidth, client:document.documentElement.clientWidth, off:[...document.querySelectorAll('*')].filter(e=>e.getBoundingClientRect().right>document.documentElement.clientWidth+1).slice(0,5).map(e=>e.className+':'+Math.round(e.getBoundingClientRect().right))}; })()`);
            assert.strictEqual(r.text, title);
            assert.ok(r.sidebar.h > r.sidebar.line * 1.5, `${width}: sidebar name wraps (${r.sidebar.h}px)`);
            assert.ok(r.sidebar.sw <= r.sidebar.cw + 1, `${width}: sidebar name not clipped`);
            assert.ok(r.heading.sw <= r.heading.cw + 1, `${width}: room heading not clipped`);
            assert.strictEqual(r.lock, true, `${width}: private lock is in the rendered row`);
            assert.strictEqual(r.controls > 0, true, `${width}: room controls are present`);
            assert.ok(r.topicText && r.topicText.includes('long topic'), `${width}: topic is present`);
            assert.strictEqual(r.doc, r.client, `${width}: no horizontal page overflow`);
            await p.close();
        }
        console.log('room-title-wrap-chrome: real private row and header wrap at 390/1280 with lock, topic and controls');
    } finally { await b.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
