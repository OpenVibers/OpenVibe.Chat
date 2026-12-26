'use strict';
// The colours are right at the first paint (the owner, 12-25: openvibe.party's pages flashed blue, then teal). A real
// Chrome opens an openvibe.party page (Chat's page shell, the party host's name, nonce and policy) twice in one
// browser. On the second visit every outside script is held back, so only the head's inline scripts can paint: the
// --accent and --bg-primary it shows must be the finished first visit's, for the default look, a light look the
// visitor picked, at 390 and 1280 px. A browser from before ov_paint (ov_theme only) is still painted from its theme,
// and a stale ov_theme never paints over the kept look.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const h = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');
const { renderPage, contentSecurityPolicy } = require('../server/web/layout');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('party-first-paint-chrome: skipped (no Chrome)'); process.exit(0); }

const SITE = { name: 'OpenVibe.Party', service: 'party', links: [{ key: 'start', label: 'Start a party', href: '/' }] };
const app = express();
app.use('/web', express.static(path.join(__dirname, '../public/web')));
app.get('/shared/:file', (req, res) => shared.isBrowserFile(req.params.file) ? res.sendFile(shared.path(req.params.file)) : res.sendStatus(404));
app.get('/', (req, res) => {
    const nonce = crypto.randomBytes(16).toString('base64');
    res.set('Content-Security-Policy', contentSecurityPolicy(nonce, 'wss://openvibe.party', true)).type('html')
        .send(renderPage({ title: 'Start a party', path: '/', robots: 'index, follow', site: SITE, nonce, partyHome: true,
            body: '<h1>Watch together</h1><p>Start a party.</p>', config: { web: { baseUrl: 'https://openvibe.party' } } }));
});

const READ = `(() => { const s = getComputedStyle(document.documentElement);
    return { accent: s.getPropertyValue('--accent').trim(), bg: s.getPropertyValue('--bg-primary').trim(), ground: s.backgroundColor,
        paint: !!localStorage.getItem('ov_paint') }; })()`;
const HOLD = ['*.js', '*.js?*'];
const LIGHT = { id: 'picked-light', variables: { '--bg-primary': '#f6f4ee', '--accent': '#0b6e4f', '--text-primary': '#14161a', '--color-scheme': 'light' } };

(async () => {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
    const url = 'http://127.0.0.1:' + server.address().port + '/';
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-party-paint-'));
    let browser;
    // Puts values in this browser's storage for the site with every script held back, so nothing else writes.
    const seed = async (context, width, items) => {
        const p = await h.openPage(browser, context, { width, height: 844, block: HOLD });
        await p.goto(url, { maxMs: 5000, quietMs: 80 });
        await p.evaluate(`localStorage.clear(); ${Object.entries(items).map(([k, v]) => `localStorage.setItem(${JSON.stringify(k)}, ${JSON.stringify(JSON.stringify(v))});`).join('')} 0`);
        await p.close();
    };
    const visit = async (context, width, block) => {
        const p = await h.openPage(browser, context, { width, height: 844, block });
        await p.goto(url, { maxMs: 8000, quietMs: 150 });
        let s = await p.evaluate(READ);
        for (let i = 0; !block && !s.paint && i < 40; i += 1) { await new Promise((r) => setTimeout(r, 50)); s = await p.evaluate(READ); }
        await p.close();
        return s;
    };
    try {
        browser = await h.launch({ tmpDir: tmp, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        for (const width of [390, 1280]) {
            for (const [look, items] of [['the default look', {}], ['a picked light look', { ov_theme: LIGHT }]]) {
                const context = await browser.newContext();
                await seed(context, width, items);
                const first = await visit(context, width, null);
                assert.ok(first.paint, `${width}, ${look}: the finished page keeps what it painted (ov_paint)`);
                assert.ok(first.accent && first.bg, `${width}, ${look}: the finished page has an accent and a ground`);
                const second = await visit(context, width, HOLD);
                assert.equal(second.accent, first.accent, `${width}, ${look}: the second visit paints the finished --accent with no outside script`);
                assert.equal(second.bg, first.bg, `${width}, ${look}: the second visit paints the finished --bg-primary with no outside script`);
                assert.equal(second.ground, first.ground, `${width}, ${look}: and the same page ground`);
                if (items.ov_theme) assert.equal(first.accent, LIGHT.variables['--accent'], `${width}: the picked look is the one painted`);
            }
        }

        // Born before ov_paint: a browser that kept only the theme it picked is still painted from it at first paint.
        const old = await browser.newContext();
        await seed(old, 390, { ov_theme: LIGHT });
        const legacy = await visit(old, 390, HOLD);
        assert.equal(legacy.accent, LIGHT.variables['--accent'], 'ov_theme only: painted from the picked theme');
        assert.equal(legacy.bg, LIGHT.variables['--bg-primary'], 'ov_theme only: its ground too');

        // A stale ov_theme beside the kept look: the kept look is the one that shows.
        const both = await browser.newContext();
        await seed(both, 390, {});
        const finished = await visit(both, 390, null);
        const look = await (async () => {
            const q = await h.openPage(browser, both, { width: 390, height: 844, block: HOLD });
            await q.goto(url, { maxMs: 5000, quietMs: 80 });
            const r = await q.evaluate(`localStorage.getItem('ov_paint')`);
            await q.close();
            return JSON.parse(r);
        })();
        await seed(both, 390, { ov_paint: look, ov_theme: { id: 'stale', variables: { '--bg-primary': '#330000', '--accent': '#ff0000' } } });
        const fresh = await visit(both, 390, HOLD);
        assert.equal(fresh.accent, finished.accent, 'a stale ov_theme does not paint over the kept look (--accent)');
        assert.equal(fresh.bg, finished.bg, 'a stale ov_theme does not paint over the kept look (--bg-primary)');
        console.log('party-first-paint-chrome: the second visit with every outside script held back paints the finished --accent and --bg-primary (default and light, 390 and 1280); ov_theme-only browsers still get their theme, and a stale one never paints over the kept look');
    } finally {
        if (browser) await browser.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
