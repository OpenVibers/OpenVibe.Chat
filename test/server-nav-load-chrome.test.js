'use strict';
// Chat#993 recheck: the real server-rendered Shared navbar on a real Chat page, at 390 and 1280 px. While navbar.js
// loads (here it never arrives) the fallback bar keeps the scripted bar's one-row height, so the page does not jump
// when the real bar replaces it, and it never scrolls the page sideways. Without JavaScript it wraps instead.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const h = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');
const { renderPage } = require('../server/web/layout');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('server-nav-load-chrome: skipped (no Chrome)'); process.exit(0); }

const app = express();
app.use('/web', express.static(path.join(__dirname, '../public/web')));
app.get('/shared/:file', (req, res) => shared.isBrowserFile(req.params.file) ? res.sendFile(shared.path(req.params.file)) : res.sendStatus(404));
app.get('/', (req, res) => res.type('html').send(renderPage({ title: 'Global chat', path: '/', robots: 'noindex, follow', shell: true,
    body: '<p>Global chat</p>', config: { web: { baseUrl: 'https://openvibe.chat' } } })));

const read = `(() => {
    const nav = document.querySelector('#navbar-mount > nav');
    const links = [...nav.querySelectorAll('a')];
    const last = links[links.length - 1];
    return { server: nav.hasAttribute('data-ov-server-nav'), height: nav.getBoundingClientRect().height, links: links.length,
        rows: new Set(links.map((a) => Math.round(a.getBoundingClientRect().top))).size,
        lastReachable: nav.scrollWidth <= nav.clientWidth + 1 || getComputedStyle(nav).overflowX === 'auto',
        lastInside: last.getBoundingClientRect().right <= innerWidth + 1,
        docWidth: document.documentElement.scrollWidth, width: innerWidth };
})()`;

(async () => {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
    const url = 'http://127.0.0.1:' + server.address().port + '/';
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-server-nav-'));
    let browser;
    try {
        browser = await h.launch({ tmpDir: tmp, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        for (const width of [390, 1280]) {
            // JavaScript on, navbar.js still loading: the fallback bar is what a phone sees first.
            const loading = await h.openPage(browser, await browser.newContext(), { width, height: 844, block: ['*navbar.js*'] });
            await loading.goto(url, { maxMs: 5000, quietMs: 120 });
            const s = await loading.evaluate(read);
            assert.equal(s.server, true, `${width}: the server bar is still there while navbar.js loads`);
            assert.ok(s.links >= 4, `${width}: the server bar lists Chat's links (${s.links})`);
            assert.equal(s.rows, 1, `${width}: loading bar stays one row`);
            assert.ok(s.height <= 53, `${width}: loading bar is the scripted bar's 52 px, so the page does not jump when it is replaced (${s.height}px)`);
            assert.ok(s.docWidth <= s.width + 1, `${width}: no sideways page scroll while loading (${s.docWidth} > ${s.width})`);
            assert.ok(s.lastReachable, `${width}: every link stays reachable in the loading bar`);
            await loading.close();

            // No JavaScript: the bar stays, so its links wrap and all show.
            const nojs = await h.openPage(browser, await browser.newContext(), { width, height: 844, js: false });
            await nojs.goto(url, { maxMs: 5000, quietMs: 120 });
            const n = await nojs.evaluate(read);
            assert.equal(n.server, true, `${width}: no-JS keeps the server bar`);
            assert.ok(n.docWidth <= n.width + 1, `${width}: no-JS page has no sideways scroll (${n.docWidth} > ${n.width})`);
            assert.equal(n.lastInside, true, `${width}: no-JS shows every link on screen`);
            if (width === 390) assert.ok(n.rows > 1, '390: no-JS links wrap onto a second row');
            await nojs.close();
        }
        console.log('server-nav-load-chrome: the server navbar keeps one 52 px row with no page overflow while navbar.js loads and wraps without JavaScript, at 390 and 1280');
    } finally {
        if (browser) await browser.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
