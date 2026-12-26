'use strict';
// The colours are right at the first paint (the owner, 12-25: the page flashes). theme-loader.js loads deferred, and
// before it only Shared's critical script painted, and only a picked theme (ov_theme). In a real Chrome, with every
// outside script held back on the second visit (only the page's own inline scripts run: what the first paint shows),
// the page paints the same --accent and --bg-primary, and the same body ground, as the finished page of the first visit:
//   - a visitor on the default look (or the season's);
//   - a visitor who picked a theme (Paper, a light one);
//   - a visitor who picked Paper with light and dark on Auto, on a dark device: the loader paints Paper's dark half,
//     not the ov_theme the critical script knows;
//   - a browser from before this change, which kept only ov_theme and no painted look (ov_paint): Paper still;
//   - a visitor who picked Paper here and then follows a link from an older OpenVibe tab (?ov_look= with older dates):
//     Paper, the choice theme-loader.js keeps, not the link's old colours (review of #1143).
// An embedded frame is left to embed-app.js (the host's look) and carries no look-boot.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const vm = require('node:vm');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const h = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');
const { KEYS } = require('openvibe-shared/look-boot');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { renderPage, legalPages, inlineScriptHashes } = require('../server/web/layout');

const config = { web: { baseUrl: 'https://openvibe.chat' } };
const page = (o = {}) => renderPage({ title: 'Global chat', path: '/', robots: 'noindex, follow', shell: true, body: '<p>Global chat</p>', config, ...o });

// The markup: look-boot after the critical ov_theme script (so the painted look wins) and before any stylesheet and
// the theme loader; the page's policy allows it either way; a frame has none.
const html = page();
// Chat's look-boot: the inline script that reads ov_paint (Shared's, taking a link's look only when it is newer).
const BOOT = html.split('<script>').map((x) => x.split('</script>')[0]).find((x) => x.includes("getItem('ov_paint')") && x.includes('ov_look')) || '';
const boot = BOOT ? html.indexOf(BOOT) : -1;
assert.ok(boot > 0, 'the page carries look-boot');
assert.ok(boot > html.indexOf("localStorage.getItem('ov_theme')"), 'after the critical ov_theme script');
assert.ok(boot < html.indexOf('rel="stylesheet"') && boot < html.indexOf('theme-loader.js'), 'before any stylesheet and the theme loader');
assert.ok(inlineScriptHashes(html).includes(`'sha256-${crypto.createHash('sha256').update(BOOT, 'utf8').digest('base64')}'`), 'the hash policy names look-boot');
assert.ok(page({ nonce: 'abc' }).includes(`<script nonce="abc">${BOOT}</script>`), 'a nonce page gives look-boot its nonce');
assert.ok(!page({ embedded: true }).includes(BOOT), 'an embedded frame keeps the host look (embed-app.js)');

// What look-boot paints when a link from another OpenVibe page carries a look (?ov_look=, read after an OpenVibe page):
// the link's look only when it is newer than this browser's choice, as theme-loader.js's adoptLook keeps it; otherwise
// this browser's last paint. Run in a bare context, so it is checked without a Chrome too.
const paintOf = ({ link = null, local = {}, referrer = 'https://openvibe.live/' } = {}) => {
    const props = {};
    const root = { style: { setProperty: (k, v) => { props[k] = v; } }, setAttribute() {} };
    const store = { ov_paint: JSON.stringify({ k: KEYS.map((k) => (k === '--accent' ? '#abc' : '')), a: {}, at: 1 }), ...local };
    const token = link && Buffer.from(JSON.stringify({ v: 1, d: {}, t: 'paper', c: 0, ...link, p: { k: KEYS.map((k) => (k === '--accent' ? '#123' : '')), a: {} } })).toString('base64url');
    vm.runInNewContext(BOOT, {
        document: { documentElement: root, referrer }, location: { search: token ? `?ov_look=${token}` : '' },
        localStorage: { getItem: (k) => (k in store ? store[k] : null) }, atob: (x) => Buffer.from(x, 'base64').toString('latin1'), URL,
    });
    return props['--accent'] || null;
};
const NOW = Date.now(), HOUR = 3600e3;
const picked = (at) => JSON.stringify({ id: 'paper', variables: {}, at });
assert.equal(paintOf(), '#abc', 'no link: this browser\'s last paint');
assert.equal(paintOf({ link: { ta: NOW - HOUR, da: NOW - HOUR }, local: { ov_theme: picked(NOW), ov_display: JSON.stringify({ at: NOW }) } }), '#abc',
    'a link from an older tab: the theme just picked here, not the link\'s');
assert.equal(paintOf({ link: { ta: NOW - HOUR, da: 0 }, local: { ov_theme: picked(NOW) } }), '#abc', 'an older theme on the link, no display dates');
assert.equal(paintOf({ link: { ta: NOW - HOUR, da: NOW }, local: { ov_theme: picked(NOW - 1000) } }), '#abc', 'a newer display does not bring an older theme');
assert.equal(paintOf({ link: { ta: NOW, da: NOW }, local: { ov_theme: picked(NOW), ov_display: JSON.stringify({ at: NOW }) } }), '#abc', 'the same dates: kept here, as the loader does');
assert.equal(paintOf({ link: { ta: NOW, da: 0 }, local: { ov_theme: picked(NOW - HOUR) } }), '#123', 'a newer link: the link\'s look');
assert.equal(paintOf({ link: { ta: NOW, da: 0 } }), '#123', 'a newer link, nothing picked here: the link\'s look');
assert.equal(paintOf({ link: { ta: NOW + 10 * HOUR, da: 0 }, local: { ov_theme: picked(NOW + 5 * HOUR) } }), '#abc', 'a date from the future counts as now, as the loader clamps it');
assert.equal(paintOf({ link: { ta: NOW, da: 0 }, referrer: 'https://example.com/' }), '#abc', 'a link not from an OpenVibe page is not read');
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
            // Paper picked here, then a link from an older OpenVibe tab (its theme and display older, its paint #123): the
            // first paint is Paper's, which the loader keeps, not the link's.
            {
                const context = await browser.newContext();
                await visit(context, width, url, { held: true, before: PICK });
                const first = await visit(context, width, url);
                const old = Date.now() - 86400e3;
                const look = Buffer.from(JSON.stringify({ v: 1, d: {}, da: old, t: 'default', c: 0, ta: old, p: { k: KEYS.map(() => '#123'), a: {} } })).toString('base64url');
                const linked = url + (url.includes('?') ? '&' : '?') + 'ov_look=' + look;
                const p = await h.openPage(browser, context, { width, height: 844, block: HOLD });
                try {
                    const hits = loaderHits;
                    p.state.doc = null; p.state.loading = true;
                    await p.send('Page.navigate', { url: linked, referrer: 'https://openvibe.live/', referrerPolicy: 'unsafeUrl' });
                    await p.settle({ maxMs: 8000, quietMs: 200 });
                    assert.equal(loaderHits, hits, 'the theme loader was held back');
                    assert.equal(await p.evaluate('document.referrer'), 'https://openvibe.live/', 'the visit came from an OpenVibe page');
                    const linkedPaint = await p.evaluate(READ);
                    assert.deepEqual(linkedPaint, first, `${url} ${width}: a link from an older tab keeps the newer choice made here`);
                } finally { await p.close(); }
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
        console.log('look-boot-chrome: with every outside script held back, the second visit paints the finished --accent and --bg-primary (default, picked, picked on Auto), ov_theme alone still paints, and a link from an older tab keeps the newer choice, at 390 and 1280 and on /terms');
    } finally {
        if (browser) await browser.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
