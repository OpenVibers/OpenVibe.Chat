'use strict';
// The Chrome half of look-boot-chrome.test.js (the colours are right at the first paint; that file says what each visit
// checks). It was one file of about 114 page visits, each settling for at least half a second, and it took 61 s alone
// on a 12-core machine, past the runner's 60 s for one file (main was red at 75878c44). Each target (a width and a
// page) is its own test file now, so each runs well inside the limit and the runner spreads them:
//   look-boot-chrome.test.js         390 px, Global chat (and the checks that need no Chrome)
//   look-boot-wide-chrome.test.js    1280 px, Global chat
//   look-boot-legal-chrome.test.js   390 px, /terms (Shared's legal page)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const h = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');
const { KEYS } = require('openvibe-shared/look-boot');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { renderPage, legalPages } = require('../../server/web/layout');

const config = { web: { baseUrl: 'https://openvibe.chat' } };
const page = (o = {}) => renderPage({ title: 'Global chat', path: '/', robots: 'noindex, follow', shell: true, body: '<p>Global chat</p>', config, ...o });

/** Visit each [width, route] of `targets` in a real Chrome; `label` names the file in its pass and skip lines. */
function run(label, targets) {
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log(`${label}: skipped (no Chrome)`); process.exit(0); }

    let loaderHits = 0;
    const app = express();
    app.use((req, res, next) => { if (req.path.endsWith('/theme-loader.js')) loaderHits++; next(); });
    app.use('/web', express.static(path.join(__dirname, '../../public/web')));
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

    return (async () => {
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
            for (const [width, route] of targets) {
                const url = base + route;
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
            console.log(`${label}: with every outside script held back, the second visit paints the finished --accent and --bg-primary (default, picked, picked on Auto), ov_theme alone still paints, a link from an older tab keeps the newer choice, a link with the newer display paints the finished light Paper, a link from a tab previewing Vibe paints Paper, and a link with a newer custom theme paints its finished Paper, at 390 and 1280 and on /terms`);
        } finally {
            if (browser) await browser.close();
            server.close();
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    })().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { page, run };
