'use strict';
// Chat#993 recheck, on the finished bar (Chat#1179): the real server-rendered Shared navbar on a real Chat page, at 390
// and 1280 px. While navbar.js loads (here it never arrives) the printed bar is the scripted bar itself: one 52 px row
// that does not jump when navbar.js takes it over and never scrolls the page sideways; on a phone Chat's links are in its
// drawer behind the menu button, as in the scripted bar. Without JavaScript that bar is hidden and the <noscript> bar
// shows every link, wrapping instead.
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

// A row is a centre line: the bar centres controls of different heights (a 44 px brand, a 34 px menu button) on one
// line, and the browser lays them out in sub-pixels, so centres of one row differ by fractions of a pixel (25.484375 and
// 25.5 on Shared 4.556). Rounding each centre to a whole pixel splits such a row across a .5 boundary; instead a centre
// within 1 px of the row before it belongs to that row, and a wrapped row (tens of pixels lower) starts a new one.
function countRows(centers) {
    const sorted = [...centers].sort((a, b) => a - b);
    let rows = 0, last = -Infinity;
    for (const c of sorted) { if (c - last > 1) rows += 1; last = c; }
    return rows;
}
// subpixel-single-row: the centres read from the review's 390 px loading bar are one row, which whole-pixel buckets
// counted as two; a wrapped bar's centres (rows 34 px apart) still count each row.
assert.equal(countRows([25.484375, 25.4921875, 25.5, 25.5]), 1, 'sub-pixel centres of one row are one row');
assert.equal(new Set([25.484375, 25.4921875, 25.5, 25.5].map(Math.round)).size, 2, 'whole-pixel buckets split that row (the old count)');
assert.equal(countRows([17, 17.5, 51, 51.25, 85]), 3, 'wrapped rows still count apart');
assert.equal(countRows([]), 0);

// sel picks the bar to read: the printed (hydratable) bar while navbar.js loads, the <noscript> bar without JavaScript.
// Only drawn controls count (a link in the closed drawer has no box).
const read = (sel) => `(() => {
    const countRows = ${countRows.toString()};
    const nav = document.querySelector(${JSON.stringify(sel)});
    if (!nav) return null;
    const printed = document.querySelector('#navbar-mount > nav[data-ov-hydrate]');
    const drawn = [...nav.querySelectorAll('a, button')].filter((a) => a.getClientRects().length);
    const own = drawn.filter((a) => a.matches('a[href^="/"]') && !a.matches('.ovnav-brand, #openvibe-login-btn'));
    const burger = nav.querySelector('#openvibe-burger');
    const box = nav.getBoundingClientRect();
    return { height: box.height, drawn: drawn.length, own: own.length, ownInBar: nav.querySelectorAll('a[href^="/"]').length,
        rows: countRows(drawn.map((a) => { const r = a.getBoundingClientRect(); return r.top + r.height / 2; })),
        insideBar: drawn.every((a) => { const r = a.getBoundingClientRect(); return r.top >= box.top - 1 && r.bottom <= box.bottom + 1; }),
        burger: !!(burger && burger.getClientRects().length && burger.getBoundingClientRect().right <= innerWidth + 1 && burger.querySelector('svg')),
        printedShown: !!(printed && printed.getClientRects().length),
        lastReachable: nav.scrollWidth <= nav.clientWidth + 1 || getComputedStyle(nav).overflowX === 'auto',
        lastInside: drawn.every((a) => a.getBoundingClientRect().right <= innerWidth + 1),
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
            // JavaScript on, navbar.js still loading: the printed bar is what a phone sees first.
            const loading = await h.openPage(browser, await browser.newContext(), { width, height: 844, block: ['*navbar.js*'] });
            await loading.goto(url, { maxMs: 5000, quietMs: 120 });
            const s = await loading.evaluate(read('#navbar-mount > nav[data-ov-hydrate]'));
            assert.ok(s && s.printedShown, `${width}: the printed bar is there while navbar.js loads`);
            assert.ok(s.ownInBar >= 4, `${width}: the printed bar carries Chat's links (${s.ownInBar})`);
            assert.equal(s.rows, 1, `${width}: loading bar stays one row`);
            assert.ok(s.insideBar, `${width}: every drawn control sits inside the bar`);
            assert.ok(s.height <= 53, `${width}: loading bar is the scripted bar's 52 px, so the page does not jump when it is replaced (${s.height}px)`);
            assert.ok(s.docWidth <= s.width + 1, `${width}: no sideways page scroll while loading (${s.docWidth} > ${s.width})`);
            assert.ok(s.lastReachable && s.lastInside, `${width}: every drawn control stays on screen in the loading bar`);
            assert.ok(s.burger, `${width}: the menu button is drawn on screen`);
            if (width === 1280) assert.ok(s.own >= 4, `1280: Chat's links show in the bar (${s.own})`);
            await loading.close();

            // No JavaScript: the printed bar is hidden and the <noscript> bar shows, its links wrapping so all show.
            const nojs = await h.openPage(browser, await browser.newContext(), { width, height: 844, js: false });
            await nojs.goto(url, { maxMs: 5000, quietMs: 120 });
            const n = await nojs.evaluate(read('#navbar-mount noscript nav'));
            assert.ok(n, `${width}: no-JS has the fallback bar`);
            assert.equal(n.printedShown, false, `${width}: no-JS hides the printed bar, so one bar shows`);
            assert.ok(n.own >= 4, `${width}: no-JS shows Chat's links (${n.own})`);
            assert.ok(n.docWidth <= n.width + 1, `${width}: no-JS page has no sideways scroll (${n.docWidth} > ${n.width})`);
            assert.equal(n.lastInside, true, `${width}: no-JS shows every link on screen`);
            if (width === 390) assert.ok(n.rows > 1, '390: no-JS links wrap onto a second row');
            await nojs.close();
        }
        console.log('server-nav-load-chrome: the printed navbar keeps one 52 px row with no page overflow while navbar.js loads, and the no-JS bar wraps, at 390 and 1280');
    } finally {
        if (browser) await browser.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
