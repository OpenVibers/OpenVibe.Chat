'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const b = require('openvibe-shared/browser-harness');
const { needChrome, until, route, cookie, pageErrors } = require('./helpers/chrome-input');
needChrome('agent-run card Chrome');

const id = 'tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2A3';
const url = `https://openvibe.network/api/frame/agent-runs/actor/${id}`;
const shared = path.dirname(require.resolve('openvibe-shared/agent-session'));
const server = http.createServer((req, res) => {
    const file = req.url === '/shared/agent-session.js' ? path.join(shared, 'agent-session.js')
        : req.url === '/shared/agent-session.css' ? path.join(shared, 'agent-session.css')
            : req.url === '/agent-run-card.js' ? path.join(__dirname, '../public/web/agent-run-card.js') : null;
    if (file) { res.writeHead(200, { 'content-type': file.endsWith('.css') ? 'text/css' : 'application/javascript' }); return fs.createReadStream(file).pipe(res); }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" href="data:,"><script src="/agent-run-card.js" defer></script></head><body><div class="oc-agent-run" data-ov-run-url="${url}" data-ov-events-url="${url}/events" data-ov-run-title="Read the sources"><a href="https://openvibe.actor/tasks/${id}">Read the sources</a></div></body></html>`);
});

(async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const browser = await b.launch();
    try {
        const base = `http://127.0.0.1:${server.address().port}/`;
        const page = await b.openPage(browser, await browser.newContext(), { width: 390, height: 800 });
        const seen = [];
        await route(page, ['https://openvibe.network/api/frame/agent-runs/actor/*'], (r) => {
            seen.push({ url: r.url, auth: r.headers.authorization, last: r.headers['last-event-id'] });
            const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization,last-event-id' };
            if (!r.url.endsWith('/events')) return { headers: { ...cors, 'content-type': 'application/json' }, body: { title: 'Read the sources', status: 'running' } };
            return { headers: { ...cors, 'content-type': 'text/event-stream' }, body: 'id: 1\nevent: STEP_STARTED\ndata: {"type":"STEP_STARTED","stepName":"read","metadata":{"ov":{"title":"Read the sources"}}}\n\n' };
        });
        await cookie(page, 'ov_token', 'test-bearer', base);
        await page.goto(base, { quietMs: 100, minMs: 0 });
        await until(page, `(() => { const c = document.querySelector('.ovas--card'); return c && c.getClientRects().length > 0; })()`, { label: 'the card' });
        await until(page, `[...document.querySelectorAll('body *')].some((e) => e.children.length === 0 && e.textContent.includes('Read the sources') && e.getClientRects().length)`, { label: 'the run title shown' });
        await b.eventually(async () => assert.ok(seen.some((r) => r.url.endsWith('/events') && r.auth === 'Bearer test-bearer' && r.last === '0'), JSON.stringify(seen)));
        assert.deepEqual(pageErrors(page), []);
        assert.equal(await page.evaluate('document.documentElement.scrollWidth'), 390);
        await page.close();
        console.log('agent-run card Chrome: owner stream rendered at 390 px, Last-Event-ID 0, no page errors');
    } finally { await browser.close(); server.close(); }
})().catch((e) => { console.error(e); server.close(); process.exitCode = 1; });
