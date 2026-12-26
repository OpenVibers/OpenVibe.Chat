'use strict';
// The colours are right at the first paint (the owner, 12-25: the page flashes). theme-loader.js loads deferred, and
// before it only Shared's critical script painted, and only a picked theme (ov_theme). In a real Chrome, with every
// outside script held back on the second visit (only the page's own inline scripts run: what the first paint shows),
// the page paints the same --accent and --bg-primary, and the same body ground, as the finished page of the first visit:
//   - a visitor on the default look (or the season's);
//   - a visitor who picked a theme (Paper, a light one);
//   - a visitor who picked Paper with light and dark on Auto, on a dark device: the loader paints Paper's dark half,
//     not the ov_theme the critical script knows;
//   - a browser from before this change, which kept only ov_theme and no painted look (ov_paint): Paper still.
// An embedded frame is left to embed-app.js (the host's look) and carries no look-boot.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const h = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');
const { BOOT } = require('openvibe-shared/look-boot');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { renderPage, legalPages, inlineScriptHashes } = require('../server/web/layout');

const config = { web: { baseUrl: 'https://openvibe.chat' } };
const page = (o = {}) => renderPage({ title: 'Global chat', path: '/', robots: 'noindex, follow', shell: true, body: '<p>Global chat</p>', config, ...o });

// The markup: look-boot after the critical ov_theme script (so the painted look wins) and before any stylesheet and
// the theme loader; the page's policy allows it either way; a frame has none.
const html = page();
const boot = html.indexOf(BOOT);
assert.ok(boot > 0, 'the page carries look-boot');
assert.ok(boot > html.indexOf("localStorage.getItem('ov_theme')"), 'after the critical ov_theme script');
assert.ok(boot < html.indexOf('rel="stylesheet"') && boot < html.indexOf('theme-loader.js'), 'before any stylesheet and the theme loader');
assert.ok(inlineScriptHashes(html).includes(`'sha256-${crypto.createHash('sha256').update(BOOT, 'utf8').digest('base64')}'`), 'the hash policy names look-boot');
assert.ok(page({ nonce: 'abc' }).includes(`<script nonce="abc">${BOOT}</script>`), 'a nonce page gives look-boot its nonce');
assert.ok(!page({ embedded: true }).includes(BOOT), 'an embedded frame keeps the host look (embed-app.js)');
assert.match(fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'pages.js'), 'utf8'), /router\.get\(require\('openvibe-shared\/legal'\)\.PATHS, legalPages\(\)\)/, 'Chat serves its legal pages through legalPages');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('look-boot-chrome: skipped (no Chrome)'); process.exit(0); }

let loaderHits = 0;
const app = express();
app.use((req, res, next) => { if (req.path.endsWith('/theme-loader.js')) loaderHits++; next(); });
app.use('/web', express.static(path.join(__dirname, '../public/web')));
app.get('/shared/:file', (req, res) => shared.isBrowserFile(req.params.file) ? res.sendFile(shared.path(req.params.file)) : res.sendStatus(404));
app.get('/', (req, res) => res.type('html').send(page()));
// The legal pages (Shared's page, server/web/pages.js mounts the same handler) carry it too.
app.get(require('openvibe-shared/legal').PATHS, legalPages());

const READ = `(() => {
    const s = getComputedStyle(document.documentElement);
    return { accent: s.getPropertyValue('--accent').trim(), bg: s.getPropertyValue('--bg-primary').trim(),
        ocAccent: s.getPropertyValue('--oc-accent').trim(), body: getComputedStyle(document.body).backgroundColor };
})()`;
const HOLD = ['*.js', '*.js?*'];
const paper = BUILTIN_THEMES.find((t) => t.id === 'paper');
assert.ok(paper && paper.variables['--accent'], 'Paper is a built-in theme');
const PICK = `localStorage.setItem('ov_theme', ${JSON.stringify(JSON.stringify({ id: paper.id, variables: paper.variables, at: Date.now() }))});`;
const AUTO = `localStorage.setItem('ov_display', ${JSON.stringify(JSON.stringify({ scheme: 'auto', at: Date.now() }))});`;

(async () => {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
    const base = 'http://127.0.0.1:' + server.address().port;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-look-boot-'));
    let browser;
    // One visit in a tab of this context (its localStorage carries over): `held` blocks every script file.
    const visit = async (context, width, url, { held = false, dark = false, before = '' } = {}) => {
        const p = await h.openPage(browser, context, { width, height: 844, block: held ? HOLD : null });
        try {
            if (dark) await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
            const hits = loaderHits;
            await p.goto(url, { maxMs: 8000, quietMs: 200 });
            if (held) assert.equal(loaderHits, hits, 'the theme loader was held back');
            if (before) await p.evaluate(before);
            return await p.evaluate(READ);
        } finally { await p.close(); }
    };
    try {
        browser = await h.launch({ tmpDir: tmp, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        for (const [width, url] of [[390, base + '/'], [1280, base + '/'], [390, base + '/terms']]) {
            for (const [label, setup, dark] of [['default look', '', false], ['picked Paper', PICK, false], ['picked Paper on Auto, dark device', PICK + AUTO, true]]) {
                const context = await browser.newContext();
                if (setup) await visit(context, width, url, { held: true, before: setup, dark });
                const first = await visit(context, width, url, { dark });
                assert.ok(first.accent && first.bg, `${url} ${width} ${label}: the finished page has a theme (${JSON.stringify(first)})`);
                if (setup === PICK) assert.equal(first.accent.toLowerCase(), paper.variables['--accent'].toLowerCase(), `${width}: the finished page wears Paper`);
                if (dark) assert.notEqual(first.bg.toLowerCase(), paper.variables['--bg-primary'].toLowerCase(), `${width}: Auto on a dark device paints Paper's dark half`);
                const second = await visit(context, width, url, { held: true, dark });
                assert.deepEqual(second, first, `${url} ${width} ${label}: the first paint is the finished page's`);
                await context.dispose();
            }
            // A browser from before this change: only ov_theme, no ov_paint yet; it paints the picked theme as before.
            const context = await browser.newContext();
            await visit(context, width, url, { held: true, before: PICK + "localStorage.removeItem('ov_paint');" });
            const old = await visit(context, width, url, { held: true });
            assert.equal(old.accent.toLowerCase(), paper.variables['--accent'].toLowerCase(), `${width}: ov_theme alone, Paper's accent first`);
            assert.equal(old.bg.toLowerCase(), paper.variables['--bg-primary'].toLowerCase(), `${width}: ov_theme alone, Paper's ground first`);
            await context.dispose();
        }
        console.log('look-boot-chrome: with every outside script held back, the second visit paints the finished --accent and --bg-primary (default, picked, picked on Auto), and ov_theme alone still paints, at 390 and 1280 and on /terms');
    } finally {
        if (browser) await browser.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
