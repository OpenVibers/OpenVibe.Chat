'use strict';
// Real GET /vibe renderer and Shared conversation markup; a fixture supplies only the guest identity.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const h = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');
const { renderPage } = require('../server/web/layout');
const { mountVibePages } = require('../server/web/vibe-pages');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('Vibe embed height: skipped (no Chrome)'); process.exit(0); }

const app = express();
app.use('/web', express.static(path.join(__dirname, '../public/web')));
app.get('/shared/:file', (req, res) => shared.isBrowserFile(req.params.file) ? res.sendFile(shared.path(req.params.file)) : res.sendStatus(404));
mountVibePages(app, {
    viewerOf: async () => ({ kind: 'anonymous' }),
    page: (req, res, status, o) => {
        const embedded = req.query.fixture !== 'standalone';
        res.type('html').status(status).send(renderPage({ ...o, config: { web: { baseUrl: 'https://openvibe.chat' } },
            embedded, embedOrigins: ['https://openvibe.live'] }));
    },
    needUser: (req, res) => res.sendStatus(401), sameSite: (req, res) => res.sendStatus(403),
    formLimit: (req, res) => res.sendStatus(403), notice: () => '',
});
function metrics(page) {
    return page.evaluate('(' + (() => {
        const bottom = (selector) => document.querySelector(selector).getBoundingClientRect().bottom;
        const scroller = document.querySelector('.ovt-scroll');
        return { full: document.scrollingElement.scrollHeight, viewport: innerHeight, shell: bottom('.oc-app'),
            composer: bottom('#vb-composer'), dock: bottom('.ovt-dock'), scrollTop: scroller.scrollTop,
            canScroll: scroller.scrollHeight > scroller.clientHeight, footer: !!document.getElementById('ov-footer'),
            nav: !!document.querySelector('.openvibe-navbar') };
    }).toString() + ')()');
}
(async () => {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
    const url = 'http://127.0.0.1:' + server.address().port;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-vibe-embed-'));
    let browser;
    try {
        browser = await h.launch({ tmpDir: tmp, args: ['--disable-dev-shm-usage', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        for (const [width, height] of [[390, 710], [1280, 755], [390, 410]]) {
            const page = await h.openPage(browser, await browser.newContext(), { width, height });
            await page.goto(url + '/vibe', { maxMs: 5000, quietMs: 120 });
            await h.eventually(async () => assert.ok(await page.evaluate('!!document.querySelector(".oc-embedded #vb-composer") && !![...document.styleSheets].find(s => s.href?.includes("vibe.css"))')));
            const before = await metrics(page);
            assert.equal(before.viewport, height);
            assert.equal(before.shell, height, 'the embedded shell is the frame height, without a phantom navbar');
            assert.equal(before.dock, height);
            assert.ok(height - before.composer <= 16 && before.composer <= height, 'visible composer is against the bottom');
            assert.equal(before.full, height, 'no embedded document scroll');
            assert.ok(!before.footer && !before.nav, 'no duplicate site chrome');
            // A long thread keeps the composer in place while its transcript scrolls.
            await page.evaluate('(' + (() => {
                document.querySelector('.ovt').classList.remove('is-start');
                const thread = document.querySelector('.ovt-thread');
                for (let i = 0; i < 38; i++) {
                    const item = document.createElement('li');
                    item.textContent = 'A longer local transcript line ' + i;
                    thread.append(item);
                }
                document.querySelector('.ovt-scroll').scrollTop = 160;
            }).toString() + ')()');
            const thread = await metrics(page);
            assert.ok(thread.canScroll && thread.scrollTop > 0, 'thread scrolls internally');
            assert.deepEqual([thread.composer, thread.full], [before.composer, height], 'scrolling does not move the composer or the page');
            await page.close();
            console.log('Vibe embed height: ' + width + 'x' + height);
        }
        // Answer settings open from the bottom-anchored start composer stay inside the frame, in both themes.
        for (const theme of ['dark', 'light']) for (const [width, height] of [[390, 410], [390, 710], [1280, 755], [1280, 410]]) {
            const page = await h.openPage(browser, await browser.newContext(), { width, height });
            await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
            await page.goto(url + '/vibe', { maxMs: 5000, quietMs: 120 });
            await h.eventually(async () => assert.ok(await page.evaluate('!!document.querySelector(".oc-embedded .ovt.is-start .vb-model-settings") && !![...document.styleSheets].find(s => s.href?.includes("vibe.css"))')));
            await page.evaluate('document.querySelector(".vb-model-settings > summary").click()');
            const where = width + 'x' + height + ' ' + theme;
            await h.eventually(async () => {
                const pop = JSON.parse(await page.evaluate('(' + (() => {
                    const el = document.querySelector('.vb-model-settings-pop');
                    const r = el.getBoundingClientRect();
                    const x = (r.left + r.right) / 2;
                    const hit = (y) => el.contains(document.elementFromPoint(x, y));
                    el.scrollTop = el.scrollHeight;
                    const last = el.querySelector('.vb-model-floor').getBoundingClientRect();
                    const reached = last.bottom <= r.bottom + 1 && last.top >= r.top - 1;
                    el.scrollTop = 0;
                    return JSON.stringify({ open: document.querySelector('.vb-model-settings').open, rect: [r.left, r.top, r.right, r.bottom],
                        vw: document.documentElement.clientWidth, vh: innerHeight, top: hit(r.top + 2), bottom: hit(r.bottom - 2), reached });
                }).toString() + ')()'));
                const [left, top, right, bottom] = pop.rect;
                assert.ok(pop.open, where + ': settings open');
                assert.ok(top >= 0 && bottom <= pop.vh, where + ': settings fit the frame vertically ' + JSON.stringify(pop.rect));
                assert.ok(left >= 0 && right <= pop.vw, where + ': settings fit the frame horizontally ' + JSON.stringify(pop.rect));
                assert.ok(pop.top && pop.bottom, where + ': nothing covers or clips the settings');
                assert.ok(pop.reached, where + ': every setting can be scrolled to');
            });
            await page.close();
            console.log('Vibe embed settings: ' + where);
        }
    } finally {
        try { await browser?.close(); } finally { fs.rmSync(tmp, { recursive: true, force: true }); server.close(); }
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
