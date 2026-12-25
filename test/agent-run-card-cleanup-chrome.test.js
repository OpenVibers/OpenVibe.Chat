'use strict';
// Removing previews, pruning old messages and replacing Vibe replies detach whole subtrees.
// A finished card and a quiet reader may never see another chunk to trigger cleanup.
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('agent-run cleanup: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }

const shared = path.dirname(require.resolve('openvibe-shared/agent-session'));
const card = (n) => {
    const url = 'https://openvibe.network/api/frame/codes-runs/tsk_' + '0'.repeat(25) + n;
    return '<div id="c' + n + '" class="oc-agent-run" data-ov-run-url="' + url + '" data-ov-events-url="' + url + '/events"><a href="/run/' + n + '">Open</a></div>';
};
let idleOpen = false;
const server = http.createServer((req, res) => {
    const file = req.url === '/shared/agent-session.js' ? path.join(shared, 'agent-session.js')
        : req.url === '/shared/agent-session.css' ? path.join(shared, 'agent-session.css')
            : req.url === '/card.js' ? path.join(__dirname, '../public/web/agent-run-card.js') : null;
    if (file) { res.writeHead(200, { 'content-type': file.endsWith('.css') ? 'text/css' : 'application/javascript' }); return fs.createReadStream(file).pipe(res); }
    if (req.url.endsWith('/events')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (req.url.endsWith('1/events')) {
            idleOpen = true; res.on('close', () => { idleOpen = false; });
            return res.write('id: 1\ndata: {"type":"STEP_STARTED","stepName":"Waiting"}\n\n');
        }
        if (req.url.endsWith('2/events')) return res.end(); // schedules a retry
        return res.end('id: 1\ndata: {"type":"RUN_FINISHED","result":"Done"}\n\n');
    }
    if (req.url.startsWith('/api/')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"status":"running"}'); }
    res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'ov_token=fixture; Path=/', 'content-security-policy': "connect-src 'self'" });
    res.end('<!doctype html><link rel="icon" href="data:,"><script>const local = window.fetch.bind(window); window.fetch = (url, opts) => local(new URL(url).pathname, opts);</script>' +
        '<script src="/card.js" defer></script><main>' + card(0) + card(1) + card(2) + '</main><aside>' + card(3) + '</aside>');
});

(async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const browser = await h.launch();
    try {
        const page = await h.openPage(browser, await browser.newContext(), { width: 390, height: 800, probe: true });
        await page.goto('http://127.0.0.1:' + server.address().port + '/', { quietMs: 40, minMs: 30 });
        await h.eventually(async () => {
            assert.ok(idleOpen);
            assert.deepEqual(await page.evaluate('[document.querySelectorAll(".ovas-done").length, __ovProbe().intervals, __ovProbe().timeouts]'), [2, 4, 1]);
        });
        // Moving a still-connected card within one turn must not tear it down.
        await page.evaluate('document.body.append(document.querySelector("aside")); document.querySelector("main").remove(); true');
        await h.eventually(async () => {
            assert.deepEqual(await page.evaluate('[__ovProbe().intervals, __ovProbe().timeouts, !!document.querySelector("#c3 .ovas-done")]'), [1, 0, true]);
            assert.ok(!idleOpen, 'the idle SSE connection closed without waiting for another event');
        });
        await page.evaluate('document.getElementById("c3").remove(); true');
        await h.eventually(async () => assert.equal(await page.evaluate('__ovProbe().intervals'), 0));
        assert.deepEqual(page.state.errors.filter((e) => !/ERR_ABORTED/.test(e.text)), []);
        console.log('agent-run cleanup: finished, idle and retrying cards released; moved card retained');
    } finally { await browser.close(); server.close(); }
})().catch((err) => { console.error(err); server.close(); process.exit(1); });
