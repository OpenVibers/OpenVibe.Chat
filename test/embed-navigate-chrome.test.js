'use strict';
// Chat#903: an embedded Live link asks a capable host to navigate, and stays a normal link on an older host.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('embed-navigate-chrome: skipped (no Chrome)'); process.exit(0); }
const embed = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'embed-app.js'), 'utf8');
const parent = (older) => `<!doctype html><html><body><iframe id="f" src="/embed.html?older=${older}" style="width:300px;height:120px"></iframe><script>
window.got = null; addEventListener('message', function (e) { if (e.data && e.data.type === 'ov-chat-hello' && !${older}) e.source.postMessage({ type: 'ov-chat-capabilities', navigate: true }, location.origin); if (e.data && e.data.type === 'ov-chat-navigate') window.got = e.data.href; });
</script></body></html>`;
const embedPage = `<!doctype html><html data-embed-origins="http://127.0.0.1"><body><a id="live" href="https://openvibe.live/@alex/irl" style="display:block;width:150px;height:44px">Alex is live</a><script>${embed}</script><script>document.addEventListener('click', function (e) { window.notPrevented = !e.defaultPrevented; if (!e.defaultPrevented) e.preventDefault(); });</script></body></html>`;
const server = http.createServer((req, res) => {
    if (req.url === '/embed-app.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(embed); }
    if (req.url.startsWith('/embed.html')) {
        const host = `http://127.0.0.1:${server.address().port}`;
        res.writeHead(200, { 'content-type': 'text/html' }); return res.end(embedPage.replace('data-embed-origins="http://127.0.0.1"', `data-embed-origins="${host}"`));
    }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(parent(req.url.includes('older=1')));
});
(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-nav-'));
    const b = await h.launch({ tmpDir: tmp });
    try {
        for (const older of [false, true]) {
            const p = await h.openPage(b, await b.newContext(), { width: 390, height: 844 });
            await p.goto(`http://127.0.0.1:${server.address().port}/?older=${older ? 1 : 0}`, { maxMs: 8000 });
            await p.evaluate(`new Promise((resolve, reject) => { const t0=Date.now(); const w=()=>{ const f=document.querySelector('#f'); const a=f && f.contentDocument && f.contentDocument.querySelector('#live'); if (a) return resolve(true); if (Date.now()-t0>8000) return reject(new Error('no embedded link')); setTimeout(w,50); }; w(); })`);
            const pt = JSON.parse(await p.evaluate(`(() => { const f=document.querySelector('#f'), a=f.contentDocument.querySelector('#live'); const fr=f.getBoundingClientRect(), ar=a.getBoundingClientRect(); return JSON.stringify({x:fr.left+ar.left+ar.width/2,y:fr.top+ar.top+ar.height/2}); })()`));
            await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
            await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
            await new Promise((r) => setTimeout(r, 200));
            const out = JSON.parse(await p.evaluate(`JSON.stringify({ got: window.got, notPrevented: document.querySelector('#f').contentWindow.notPrevented })`));
            if (older) { assert.strictEqual(out.got, null, 'an older host gets no navigation message'); assert.strictEqual(out.notPrevented, true, 'the link keeps its native behaviour'); }
            else { assert.strictEqual(out.got, 'https://openvibe.live/@alex/irl'); assert.strictEqual(out.notPrevented, false, 'a capable host takes the link'); }
            await p.close();
        }
        console.log('embed-navigate-chrome: capable host navigates, older host keeps the native link');
    } finally { await b.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
