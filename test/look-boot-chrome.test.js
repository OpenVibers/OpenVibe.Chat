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
//     Paper, the choice theme-loader.js keeps, not the link's old colours (review of #1143);
//   - Paper on both tabs, the theme newer here and the display newer on the link (Auto to Manual, on a dark device):
//     the loader keeps this theme and takes the link's display, so the page finishes in light Paper, and the first
//     paint is that, not the dark Paper painted here last (review of #1143, point 3);
//   - Paper on both tabs, chosen more recently here; the other tab changes its clock and previews Vibe (?ov-try=) and
//     its link carries Paper's id with Vibe's painted colours: the loader here paints Paper, so the first paint is Paper,
//     not Vibe's dark colours (review of #1143, point 3 of the second round).
//   - Chat on Paper with Auto on a dark device; the other tab saves a newer customized Ocean Deep on Manual, previews Paper
//     and follows its link: the loader keeps that custom theme with the link's (Paper's) colours, so the first paint is
//     Paper, not the dark Paper (Hacker) painted here last (review of #1143, point 3 of the third round).
// Merged with main's first paint (#1142): the head starts with one script, Shared's look-boot weighed by main's rule
// for a link's theme and display, then Shared's ov_theme script only when look-boot painted nothing; this PR's check
// that a link's paint is a paint of the theme the loader keeps (a preview is not) sits inside that rule, and Shared's
// legal pages get the same script in place of their own ov_theme script.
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

// The markup: one script paints first (look-boot, then the ov_theme script only when look-boot painted nothing), before
// any stylesheet and the theme loader; no other script paints ov_theme over it; the page's policy allows it either way.
const html = page();
const inline = (doc) => doc.split(/<script(?: nonce="[^"]*")?>/).slice(1).map((x) => x.split('</script>')[0]);
// Chat's look-boot: the inline script that reads ov_paint (Shared's, taking a link's look only when the loader keeps it).
const BOOT = inline(html).find((x) => x.includes("getItem('ov_paint')") && x.includes('ov_look')) || '';
const boot = BOOT ? html.indexOf(BOOT) : -1;
assert.ok(boot > 0, 'the page carries look-boot');
assert.ok(BOOT.includes("var r=localStorage.getItem('ov_theme')"), 'with the ov_theme script inside it, for a browser that kept no paint');
assert.deepEqual(inline(html).filter((x) => x.includes("getItem('ov_theme')")), [BOOT], 'and no other script paints ov_theme over the kept look');
assert.ok(boot < html.indexOf('rel="stylesheet"') && boot < html.indexOf('theme-loader.js'), 'before any stylesheet and the theme loader');
assert.ok(inlineScriptHashes(html).includes(`'sha256-${crypto.createHash('sha256').update(BOOT, 'utf8').digest('base64')}'`), 'the hash policy names look-boot');
assert.ok(page({ nonce: 'abc' }).includes(`<script nonce="abc">${BOOT}</script>`), 'a nonce page gives look-boot its nonce');
// Shared's legal pages: the same script in place of their own ov_theme script, before their deferred theme loader.
const legalHtml = (url) => {
    let out = null;
    const res = { send: (b) => { out = b; return res; }, set: () => res, setHeader() {}, type: () => res, status: () => res, end() {} };
    legalPages()({ path: url, url, originalUrl: url, method: 'GET', headers: {}, get: () => '', query: {} }, res, () => {});
    return String(out || '');
};
for (const url of ['/terms', '/privacy', '/dmca']) {
    const doc = legalHtml(url);
    assert.ok(doc.includes(`<script>${BOOT}</script>`), `${url} carries look-boot`);
    assert.deepEqual(inline(doc).filter((x) => x.includes("getItem('ov_theme')")), [BOOT], `${url}: no other script paints ov_theme over it`);
    assert.ok(doc.indexOf(BOOT) < doc.indexOf('/shared/theme-loader.js'), `${url}: before its deferred theme loader`);
}

// What look-boot paints when a link from another OpenVibe page carries a look (?ov_look=, read after an OpenVibe page):
// the link's look only when it is newer than this browser's choice, as theme-loader.js's adoptLook keeps it; otherwise
// this browser's last paint. Run in a bare context, so it is checked without a Chrome too.
// The link's paint names what its tab painted (data-theme): by default the link's own theme; `painted` replaces that.
const paintOf = ({ link = null, local = {}, referrer = 'https://openvibe.live/', painted = null, dark = null, colours = null } = {}) => {
    const props = {};
    const style = { length: 0, setProperty: (k, v) => { if (!(k in props)) style.length += 1; props[k] = v; } };
    const root = { style, setAttribute() {} };
    const store = { ov_paint: JSON.stringify({ k: KEYS.map((k) => (k === '--accent' ? '#abc' : '')), a: {}, at: 1 }), ...local };
    const L = link && { v: 1, d: {}, t: 'paper', c: 0, ...link };
    const token = L && Buffer.from(JSON.stringify({ ...L, p: { k: colours || KEYS.map((k) => (k === '--accent' ? '#123' : '')), a: painted || { 'data-theme': L.t } } })).toString('base64url');
    vm.runInNewContext(BOOT, {
        document: { documentElement: root, referrer }, location: { search: token ? `?ov_look=${token}` : '' },
        localStorage: { getItem: (k) => (k in store ? store[k] : null) }, atob: (x) => Buffer.from(x, 'base64').toString('latin1'), URL,
        ...(dark === null ? {} : { matchMedia: (q) => ({ matches: q === '(prefers-color-scheme: dark)' && dark }) }),
    });
    return props['--accent'] || null;
};
const NOW = Date.now(), HOUR = 3600e3;
// The theme picked here (ov_theme); its accent #def is what Shared's ov_theme script paints when look-boot paints nothing.
const picked = (at) => JSON.stringify({ id: 'paper', variables: { '--accent': '#def' }, at });
assert.equal(paintOf(), '#abc', 'no link: this browser\'s last paint');
assert.equal(paintOf({ link: { ta: NOW - HOUR, da: NOW - HOUR }, local: { ov_theme: picked(NOW), ov_display: JSON.stringify({ at: NOW }) } }), '#abc',
    'a link from an older tab: the theme just picked here, not the link\'s');
assert.equal(paintOf({ link: { ta: NOW - HOUR, da: 0 }, local: { ov_theme: picked(NOW) } }), '#abc', 'an older theme on the link, no display dates');
assert.equal(paintOf({ link: { t: 'default', ta: NOW - HOUR, da: NOW }, local: { ov_theme: picked(NOW - 1000) } }), '#def', 'a newer display does not bring an older, other theme: the theme picked here (main\'s rule, #1142)');
// Mixed dates (review of #1143, point 3): the loader takes the theme and the display each on its own date, so the link's
// paint is the finished page's when what it would lose is the same as what is kept here.
const display = (o, at) => JSON.stringify({ motion: 'auto', text: '100', scheme: 'auto', ...o, at });
assert.equal(paintOf({ link: { ta: NOW - HOUR, da: NOW, d: { scheme: 'manual' } }, local: { ov_theme: picked(NOW), ov_display: display({}, NOW - HOUR) } }), '#123',
    'the same theme, newer here; a newer display on the link: the link\'s paint (this theme, its display)');
assert.equal(paintOf({ link: { t: 'paper', c: 1, ta: NOW - HOUR, da: NOW }, local: { ov_theme: picked(NOW) } }), '#def', 'a custom theme on the link is not the same theme: the theme picked here');
assert.equal(paintOf({ link: { ta: NOW - HOUR, da: NOW }, local: { ov_theme: JSON.stringify({ id: 'paper', variables: { '--accent': '#def' }, custom: true, at: NOW }) } }), '#def', 'nor is a custom one here: the theme picked here');
assert.equal(paintOf({ link: { t: 'default', ta: NOW, da: NOW - HOUR, d: { scheme: 'auto', motion: 'auto' } }, local: { ov_theme: picked(NOW - HOUR), ov_display: display({}, NOW) } }), '#123',
    'a newer theme on the link, the same display newer here: the link\'s paint');
assert.equal(paintOf({ link: { t: 'default', ta: NOW, da: NOW - HOUR, d: { scheme: 'manual' } }, local: { ov_theme: picked(NOW - HOUR), ov_display: display({}, NOW) } }), '#123',
    'a newer theme on the link, another display newer here: the link\'s paint, the theme that will show (main\'s rule, #1142)');
assert.equal(paintOf({ link: { t: 'default', ta: NOW - HOUR, da: NOW, d: { scheme: 'manual' } }, local: { ov_theme: picked(NOW), ov_display: display({}, NOW - HOUR) } }), '#def',
    'another theme newer here, a newer display on the link: the theme picked here, not the stale kept paint (main\'s rule, #1142)');
assert.equal(paintOf({ link: { ta: 0, da: NOW, d: null }, local: { ov_display: display({}, NOW - HOUR) } }), '#123', 'a display date is weighed as main\'s rule weighs it (#1142): the link\'s paint');
assert.equal(paintOf({ link: { ta: NOW, da: NOW }, local: { ov_theme: picked(NOW), ov_display: JSON.stringify({ at: NOW }) } }), '#123', 'the same dates: the link\'s paint of the same theme (main\'s rule, #1142)');
assert.equal(paintOf({ link: { ta: NOW, da: 0 }, local: { ov_theme: picked(NOW - HOUR) } }), '#123', 'a newer link: the link\'s look');
assert.equal(paintOf({ link: { ta: NOW, da: 0 } }), '#123', 'a newer link, nothing picked here: the link\'s look');
assert.equal(paintOf({ link: { ta: NOW + 10 * HOUR, da: 0 }, local: { ov_theme: picked(NOW + 5 * HOUR) } }), '#abc', 'a date from the future counts as now, as the loader clamps it');
assert.equal(paintOf({ link: { ta: NOW, da: 0 }, referrer: 'https://example.com/' }), '#abc', 'a link not from an OpenVibe page is not read');
// A tab previewing a theme (?ov-try=) paints the preview while its link names the saved theme; the loader here paints the
// saved one, so the preview's paint is not taken (review of #1143, point 3 of the second round). Paper saved on both,
// newer here; the link has the newer display (a 24-hour clock) and the preview of Vibe painted.
const clockLink = { ta: NOW - HOUR, da: NOW, d: { scheme: 'manual', clock: '24' } };
const clockHere = { ov_theme: picked(NOW), ov_display: display({ scheme: 'manual', clock: 'auto' }, NOW - HOUR) };
assert.equal(paintOf({ link: clockLink, local: clockHere, painted: { 'data-theme': 'vibe', 'data-theme-mode': 'dark' } }), '#abc', 'a preview of Vibe on the link: this browser\'s Paper');
assert.equal(paintOf({ link: clockLink, local: clockHere, painted: { 'data-theme': 'paper', 'data-theme-mode': 'light' } }), '#123', 'the same link without a preview: the link\'s Paper');
assert.equal(paintOf({ link: clockLink, local: clockHere, painted: {} }), '#123', 'a paint that names no theme is left to main\'s rule (#1142): the same theme, the link\'s newer display');
assert.equal(paintOf({ link: { ta: NOW, da: 0, t: 'paper' }, painted: { 'data-theme': 'vibe' } }), '#abc', 'a newer theme on the link, a preview painted: not taken either');
// On Auto the paint may be the theme's other half in this device's mode, or a season's; a preview is neither.
const autoLink = { ta: NOW, da: NOW, d: { scheme: 'auto' } };
assert.equal(paintOf({ link: autoLink, painted: { 'data-theme': 'hacker', 'data-theme-mode': 'dark' }, dark: true }), '#123', 'Auto on a dark device: Paper\'s dark half');
assert.equal(paintOf({ link: autoLink, painted: { 'data-theme': 'vibe', 'data-theme-mode': 'dark' }, dark: true }), '#abc', 'Auto: a dark preview of another theme');
assert.equal(paintOf({ link: autoLink, painted: { 'data-theme': 'paper', 'data-theme-mode': 'light' }, dark: true }), '#abc', 'Auto: a light paint on a dark device is a preview');
assert.equal(paintOf({ link: autoLink, painted: { 'data-theme': 'paper', 'data-theme-mode': 'light' }, dark: false }), '#123', 'Auto: Paper on a light device');
assert.equal(paintOf({ link: { ...autoLink, t: 'my-theme', c: 1 }, painted: { 'data-theme': 'vibe', 'data-theme-mode': 'dark' }, dark: true }), '#123', 'Auto: a theme without a half gives way to the default\'s');
assert.equal(paintOf({ link: { ...autoLink, t: 'vibe' }, painted: { 'data-theme': 'frost', 'data-ov-season': 'winter', 'data-theme-mode': 'dark' }, dark: true }), '#123', 'a season\'s paint');
assert.equal(paintOf({ link: { ...autoLink, d: { scheme: 'manual' } }, painted: { 'data-theme': 'hacker', 'data-theme-mode': 'dark' } }), '#abc', 'Manual: only the theme itself');
// A newer custom theme on the link (review of #1143, point 3 of the third round): the loader keeps it with the link's
// painted colours as its own (adoptLook, more than eight safe ones), a preview's included, so on Manual, or on Auto when
// its mode is this device's, the link's paint is the finished page's. Paper on Auto here, an hour ago, on a dark device;
// the link has a customized Ocean Deep and Manual a minute ago and the preview of Paper painted.
const fullPaint = KEYS.map((k) => (k === '--accent' ? '#123' : k === '--color-scheme' ? 'light' : '#456'));
const customLink = { t: 'ocean-deep', c: 1, ta: NOW - 60e3, da: NOW - 60e3, d: { scheme: 'manual' } };
const paperAuto = { ov_theme: picked(NOW - HOUR), ov_display: display({}, NOW - HOUR) };
const previewPaper = { 'data-theme': 'paper', 'data-theme-mode': 'light' };
assert.equal(paintOf({ link: customLink, local: paperAuto, painted: previewPaper, colours: fullPaint, dark: true }), '#123', 'a newer custom theme on Manual: the link\'s paint, which the loader keeps as that theme');
assert.equal(paintOf({ link: customLink, local: paperAuto, painted: previewPaper, dark: true }), '#abc', 'too few colours on the link: the loader keeps none, this browser\'s paint');
assert.equal(paintOf({ link: { ...customLink, ta: NOW - 2 * HOUR }, local: paperAuto, painted: previewPaper, colours: fullPaint, dark: true }), '#def', 'an older custom theme on the link, its display newer: the theme picked here (main\'s rule)');
assert.equal(paintOf({ link: { ...customLink, t: 'Not An Id' }, local: paperAuto, painted: previewPaper, colours: fullPaint, dark: true }), '#abc', 'an id the loader refuses: this browser\'s paint');
assert.equal(paintOf({ link: { ...customLink, d: { scheme: 'auto' } }, local: paperAuto, painted: previewPaper, colours: fullPaint, dark: true }), '#123', 'Auto, the dark custom Ocean Deep on a dark device: the link\'s paint');
assert.equal(paintOf({ link: { ...customLink, d: { scheme: 'auto' } }, local: paperAuto, painted: previewPaper, colours: fullPaint, dark: false }), '#abc', 'Auto on a light device: the loader shows Shallows, not the link\'s paint');
assert.equal(paintOf({ link: { ...customLink, t: 'my-theme', d: { scheme: 'auto' } }, local: paperAuto, painted: previewPaper, colours: fullPaint, dark: false }), '#123', 'Auto: a custom theme of no built-in mode is light by its --color-scheme');
assert.equal(paintOf({ link: { ...customLink, da: NOW - 2 * HOUR, d: { scheme: 'manual' } }, local: paperAuto, painted: previewPaper, colours: fullPaint, dark: true }), '#123', 'another display newer here (Auto, a dark device, the dark Ocean Deep): the custom theme the loader keeps, the link\'s paint');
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
const DAY = 86400e3;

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
    // A visit that arrives by a link from an OpenVibe page carrying `look` (?ov_look=).
    // `look` is the record, or a token as Shared's loader made it on a link.
    const visitLinked = async (context, width, url, look, { held = false, dark = false } = {}) => {
        const linked = url + (url.includes('?') ? '&' : '?') + 'ov_look=' + (typeof look === 'string' ? look : Buffer.from(JSON.stringify(look)).toString('base64url'));
        const p = await h.openPage(browser, context, { width, height: 844, block: held ? HOLD : null });
        try {
            if (dark) await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
            const hits = loaderHits;
            p.state.doc = null; p.state.loading = true;
            await p.send('Page.navigate', { url: linked, referrer: 'https://openvibe.live/', referrerPolicy: 'unsafeUrl' });
            await p.settle({ maxMs: 8000, quietMs: 200 });
            if (held) assert.equal(loaderHits, hits, 'the theme loader was held back');
            assert.equal(await p.evaluate('document.referrer'), 'https://openvibe.live/', 'the visit came from an OpenVibe page');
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
                const old = Date.now() - DAY;
                const linkedPaint = await visitLinked(context, width, url, { v: 1, d: {}, da: old, t: 'default', c: 0, ta: old, p: { k: KEYS.map(() => '#123'), a: {} } }, { held: true });
                assert.deepEqual(linkedPaint, first, `${url} ${width}: a link from an older tab keeps the newer choice made here`);
                await context.dispose();
            }
            // Paper on both tabs (review of #1143, point 3): Paper picked here now, light and dark on Auto an hour ago, on a
            // dark device, so this browser last painted dark Paper; the link (Paper a day ago, Manual a minute ago, the
            // light Paper the other tab painted) has the newer display. The loader keeps this theme and takes the link's
            // display: the page finishes in light Paper, and the first paint, with the loader held back, is that.
            {
                const lightCtx = await browser.newContext();
                await visit(lightCtx, width, url, { held: true, before: PICK, dark: true });
                await visit(lightCtx, width, url, { dark: true });
                const lightPaint = await (async () => {
                    const p = await h.openPage(browser, lightCtx, { width, height: 844, block: HOLD });
                    try { await p.goto(url, { maxMs: 8000, quietMs: 200 }); return JSON.parse(await p.evaluate("localStorage.getItem('ov_paint')")); } finally { await p.close(); }
                })();
                await lightCtx.dispose();
                assert.ok(lightPaint && Array.isArray(lightPaint.k), `${width}: the other tab kept its paint`);
                const now = Date.now();
                const setup = `localStorage.setItem('ov_theme', ${JSON.stringify(JSON.stringify({ id: paper.id, variables: paper.variables, at: now }))});`
                    + `localStorage.setItem('ov_display', ${JSON.stringify(JSON.stringify({ motion: 'auto', text: '100', seasonal: 'on', scheme: 'auto', at: now - 3600e3 }))});`;
                const look = { v: 1, d: { scheme: 'manual' }, da: now - 60e3, t: paper.id, c: 0, ta: now - DAY, p: lightPaint };
                const arrive = async (held) => {
                    const context = await browser.newContext();
                    try {
                        await visit(context, width, url, { held: true, before: setup, dark: true });
                        const here = await visit(context, width, url, { dark: true });
                        assert.notEqual(here.bg.toLowerCase(), paper.variables['--bg-primary'].toLowerCase(), `${width}: this browser painted dark Paper`);
                        return await visitLinked(context, width, url, look, { held, dark: true });
                    } finally { await context.dispose(); }
                };
                const finished = await arrive(false);
                assert.equal(finished.bg.toLowerCase(), paper.variables['--bg-primary'].toLowerCase(), `${url} ${width}: the page finishes in light Paper`);
                const firstPaint = await arrive(true);
                assert.deepEqual(firstPaint, finished, `${url} ${width}: Paper on both, the newer display on the link: the first paint is the finished page's`);
            }
            // Paper on both tabs, chosen more recently here (review of #1143, point 3 of the second round): the other tab sets
            // a 24-hour clock, previews Vibe (?ov-try=vibe) and follows its link here. Shared's loader puts on that link
            // Paper's id with Vibe's painted colours; the loader here keeps Paper, and the first paint is Paper too.
            {
                const now = Date.now();
                const source = await browser.newContext();
                const linkOut = await (async () => {
                    await visit(source, width, url, { held: true, before: `localStorage.setItem('ov_theme', ${JSON.stringify(JSON.stringify({ id: paper.id, variables: paper.variables, at: now - DAY }))});`
                        + `localStorage.setItem('ov_display', ${JSON.stringify(JSON.stringify({ scheme: 'manual', clock: '24', at: now - 60e3 }))});` });
                    const p = await h.openPage(browser, source, { width, height: 844 });
                    try {
                        await p.goto(url + (url.includes('?') ? '&' : '?') + 'ov-try=vibe', { maxMs: 8000, quietMs: 200 });
                        return await p.evaluate(`(() => {
                            const a = document.createElement('a'); a.href = 'https://openvibe.live/'; a.textContent = 'Live'; document.body.appendChild(a);
                            a.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
                            return { trying: document.documentElement.getAttribute('data-ov-trying'), bg: getComputedStyle(document.documentElement).getPropertyValue('--bg-primary').trim(), look: new URL(a.href).searchParams.get('ov_look') };
                        })()`);
                    } finally { await p.close(); }
                })();
                await source.dispose();
                assert.equal(linkOut.trying, 'vibe', `${width}: the other tab previews Vibe`);
                assert.notEqual(linkOut.bg.toLowerCase(), paper.variables['--bg-primary'].toLowerCase(), `${width}: the preview paints Vibe, not Paper`);
                const sent = JSON.parse(Buffer.from(linkOut.look, 'base64url').toString('utf8'));
                assert.equal(sent.t, paper.id, `${width}: the link names the saved Paper`);
                const arrive = async (held) => {
                    const context = await browser.newContext();
                    try {
                        await visit(context, width, url, { held: true, before: `localStorage.setItem('ov_theme', ${JSON.stringify(JSON.stringify({ id: paper.id, variables: paper.variables, at: now }))});`
                            + `localStorage.setItem('ov_display', ${JSON.stringify(JSON.stringify({ scheme: 'manual', at: now - 3600e3 }))});` });
                        await visit(context, width, url);
                        return await visitLinked(context, width, url, linkOut.look, { held });
                    } finally { await context.dispose(); }
                };
                const finished = await arrive(false);
                assert.equal(finished.bg.toLowerCase(), paper.variables['--bg-primary'].toLowerCase(), `${url} ${width}: the page finishes in Paper`);
                const firstPaint = await arrive(true);
                assert.deepEqual(firstPaint, finished, `${url} ${width}: a preview on the other tab: the first paint is the finished Paper`);
            }
            // A newer custom theme on the link (review of #1143, point 3 of the third round): Chat left on Paper with Auto on a
            // dark device (it last painted Paper's dark half, Hacker); the other tab saves a customized Ocean Deep and Manual,
            // previews Paper and follows its link here. The loader here keeps that custom theme with the link's painted
            // colours, Paper's, so the page finishes in Paper, and the first paint is Paper too, not the Hacker kept here.
            {
                const now = Date.now();
                const ocean = BUILTIN_THEMES.find((t) => t.id === 'ocean-deep');
                assert.ok(ocean && ocean.variables['--accent'], 'Ocean Deep is a built-in theme');
                const source = await browser.newContext();
                const linkOut = await (async () => {
                    await visit(source, width, url, { held: true, dark: true, before: `localStorage.setItem('ov_theme', ${JSON.stringify(JSON.stringify({ id: ocean.id, slug: ocean.id, variables: { ...ocean.variables, '--accent': '#ff7a00' }, custom: true, at: now - 60e3 }))});`
                        + `localStorage.setItem('ov_display', ${JSON.stringify(JSON.stringify({ scheme: 'manual', at: now - 60e3 }))});` });
                    const p = await h.openPage(browser, source, { width, height: 844 });
                    try {
                        await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
                        await p.goto(url + (url.includes('?') ? '&' : '?') + 'ov-try=paper', { maxMs: 8000, quietMs: 200 });
                        return await p.evaluate(`(() => {
                            const a = document.createElement('a'); a.href = 'https://openvibe.live/'; a.textContent = 'Live'; document.body.appendChild(a);
                            a.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
                            return { trying: document.documentElement.getAttribute('data-ov-trying'), look: new URL(a.href).searchParams.get('ov_look') };
                        })()`);
                    } finally { await p.close(); }
                })();
                await source.dispose();
                assert.equal(linkOut.trying, 'paper', `${width}: the other tab previews Paper`);
                const sent = JSON.parse(Buffer.from(linkOut.look, 'base64url').toString('utf8'));
                assert.equal(sent.t, ocean.id, `${width}: the link names the saved Ocean Deep`);
                assert.equal(sent.c, 1, `${width}: a custom one`);
                const arrive = async (held) => {
                    const context = await browser.newContext();
                    try {
                        await visit(context, width, url, { held: true, dark: true, before: `localStorage.setItem('ov_theme', ${JSON.stringify(JSON.stringify({ id: paper.id, variables: paper.variables, at: now - 3600e3 }))});`
                            + `localStorage.setItem('ov_display', ${JSON.stringify(JSON.stringify({ scheme: 'auto', at: now - 3600e3 }))});` });
                        const here = await visit(context, width, url, { dark: true });
                        assert.notEqual(here.bg.toLowerCase(), paper.variables['--bg-primary'].toLowerCase(), `${width}: this browser painted Paper's dark half`);
                        return await visitLinked(context, width, url, linkOut.look, { held, dark: true });
                    } finally { await context.dispose(); }
                };
                const finished = await arrive(false);
                assert.equal(finished.bg.toLowerCase(), paper.variables['--bg-primary'].toLowerCase(), `${url} ${width}: the page finishes in Paper`);
                const firstPaint = await arrive(true);
                assert.deepEqual(firstPaint, finished, `${url} ${width}: a newer custom theme on the link: the first paint is the finished Paper`);
            }
            // A browser from before this change: only ov_theme, no ov_paint yet; it paints the picked theme as before.
            const context = await browser.newContext();
            await visit(context, width, url, { held: true, before: PICK + "localStorage.removeItem('ov_paint');" });
            const old = await visit(context, width, url, { held: true });
            assert.equal(old.accent.toLowerCase(), paper.variables['--accent'].toLowerCase(), `${width}: ov_theme alone, Paper's accent first`);
            assert.equal(old.bg.toLowerCase(), paper.variables['--bg-primary'].toLowerCase(), `${width}: ov_theme alone, Paper's ground first`);
            await context.dispose();
        }
        console.log('look-boot-chrome: with every outside script held back, the second visit paints the finished --accent and --bg-primary (default, picked, picked on Auto), ov_theme alone still paints, a link from an older tab keeps the newer choice, a link with the newer display paints the finished light Paper, a link from a tab previewing Vibe paints Paper, and a link with a newer custom theme paints its finished Paper, at 390 and 1280 and on /terms');
    } finally {
        if (browser) await browser.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
