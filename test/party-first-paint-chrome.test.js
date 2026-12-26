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
// A kept paint record's colours in theme-loader.js's token order (THEME_KEYS): --bg-primary 0, --text-primary 6, --accent 9.
const kOf = (at) => Array.from({ length: 32 }, (_, i) => at[i] || '');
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
        // A selected theme beside a kept look of a season that is over: look-boot leaves the season for the loader, so
        // the theme the visitor picked paints at first paint (a kept record alone must not hold it back).
        const season = await browser.newContext();
        const PICKED = { ...LIGHT, at: Date.now() - 3600_000 };
        await seed(season, 390, { ov_theme: PICKED, ov_paint: { k: kOf({ 0: '#202020', 9: '#c2410c' }), a: { 'data-ov-season': 'winter' }, ts: '', u: Date.now() - 86_400_000, at: Date.now() - 86_400_000 } });
        const over = await visit(season, 390, HOLD);
        assert.equal(over.accent, LIGHT.variables['--accent'], 'an expired seasonal ov_paint: the selected theme still paints (--accent)');
        assert.equal(over.bg, LIGHT.variables['--bg-primary'], 'an expired seasonal ov_paint: the selected theme still paints (--bg-primary)');

        // A link from another OpenVibe tab (?ov_look=, read only after an OpenVibe page). theme-loader.js adopts its
        // theme only when the link's choice is newer than the one kept here, so the first paint does the same: an older
        // tab's #112233 does not paint over the newer light look kept here, and a newer tab's look does paint.
        const token = (ta) => Buffer.from(JSON.stringify({ v: 1, d: {}, da: 0, t: 'link-theme', c: 1, ta,
            p: { k: kOf({ 0: '#112233', 6: '#eeeeee', 9: '#123123' }), a: {}, ts: '', u: 0, at: ta } })).toString('base64url');
        const viaLink = async (context, ta) => {
            const p = await h.openPage(browser, context, { width: 390, height: 844, block: HOLD });
            p.state.loading = true;
            await p.send('Page.navigate', { url: `${url}?ov_look=${token(ta)}`, referrer: 'https://openvibe.live/', referrerPolicy: 'unsafeUrl' });
            await p.settle({ maxMs: 8000, quietMs: 150 });
            const s = await p.evaluate(`(() => { const s = getComputedStyle(document.documentElement);
                return { accent: s.getPropertyValue('--accent').trim(), bg: s.getPropertyValue('--bg-primary').trim(), referrer: document.referrer }; })()`);
            await p.close();
            return s;
        };
        const tabs = await browser.newContext();
        await seed(tabs, 390, { ov_theme: { ...LIGHT, at: Date.now() } });
        await visit(tabs, 390, null);
        const keptLight = await (async () => {
            const q = await h.openPage(browser, tabs, { width: 390, height: 844, block: HOLD });
            await q.goto(url, { maxMs: 5000, quietMs: 80 });
            const r = await q.evaluate(`localStorage.getItem('ov_paint')`);
            await q.close();
            return JSON.parse(r);
        })();
        await seed(tabs, 390, { ov_theme: { ...LIGHT, at: Date.now() }, ov_paint: keptLight });
        const older = await viaLink(tabs, Date.now() - 86_400_000);
        assert.match(older.referrer, /openvibe\.live/, 'the link arrives from an OpenVibe page');
        assert.equal(older.accent, LIGHT.variables['--accent'], 'an older tab\'s link does not paint over the newer look kept here (--accent)');
        assert.equal(older.bg, LIGHT.variables['--bg-primary'], 'an older tab\'s link does not paint over the newer look kept here (--bg-primary)');
        // Kept only ov_theme (no ov_paint yet): the older link is not shown, the newer selected theme is.
        await seed(tabs, 390, { ov_theme: { ...LIGHT, at: Date.now() } });
        const olderNoPaint = await viaLink(tabs, Date.now() - 86_400_000);
        assert.equal(olderNoPaint.accent, LIGHT.variables['--accent'], 'an older link beside ov_theme only: the newer selected theme paints');
        // A newer tab's link is the look the loader is about to adopt, and it paints, with no kept ov_theme painting over it.
        await seed(tabs, 390, { ov_theme: { ...LIGHT, at: Date.now() - 86_400_000 } });
        const newer = await viaLink(tabs, Date.now());
        assert.equal(newer.bg, '#112233', 'a newer tab\'s link paints its look (--bg-primary)');
        assert.equal(newer.accent, '#123123', 'a newer tab\'s link paints its look (--accent)');
        // The display travels the same way (adoptLook takes the link's display only when its date is later), and the
        // display decides colours too: a season stands in for the default theme unless `seasonal` is off. A visitor on
        // the default theme who turned seasons off here, arriving from a tab whose older display still has them on,
        // gets this page's own look at first paint, not the other tab's season.
        const shows = await browser.newContext();
        await seed(shows, 390, { ov_display: { seasonal: 'off', at: Date.now() } });
        const own = await visit(shows, 390, null);
        const keptOwn = await (async () => {
            const q = await h.openPage(browser, shows, { width: 390, height: 844, block: HOLD });
            await q.goto(url, { maxMs: 5000, quietMs: 80 });
            const r = await q.evaluate(`localStorage.getItem('ov_paint')`);
            await q.close();
            return JSON.parse(r);
        })();
        const seasonToken = (da, d) => Buffer.from(JSON.stringify({ v: 1, d, da, t: 'vibe', c: 0, ta: 0,
            p: { k: kOf({ 0: '#112233', 6: '#eeeeee', 9: '#123123' }), a: { 'data-ov-season': 'winter' }, ts: '', u: Date.now() + 86_400_000, at: da } })).toString('base64url');
        const viaToken = async (context, tok) => {
            const p = await h.openPage(browser, context, { width: 390, height: 844, block: HOLD });
            p.state.loading = true;
            await p.send('Page.navigate', { url: `${url}?ov_look=${tok}`, referrer: 'https://openvibe.live/', referrerPolicy: 'unsafeUrl' });
            await p.settle({ maxMs: 8000, quietMs: 150 });
            const s = await p.evaluate(`(() => { const s = getComputedStyle(document.documentElement);
                return { accent: s.getPropertyValue('--accent').trim(), bg: s.getPropertyValue('--bg-primary').trim(), referrer: document.referrer }; })()`);
            await p.close();
            return s;
        };
        await seed(shows, 390, { ov_display: { seasonal: 'off', at: Date.now() }, ov_paint: keptOwn });
        const olderDisplay = await viaToken(shows, seasonToken(Date.now() - 86_400_000, { seasonal: 'on' }));
        assert.match(olderDisplay.referrer, /openvibe\.live/, 'the season link arrives from an OpenVibe page');
        assert.equal(olderDisplay.accent, own.accent, 'an older display\'s season does not paint over the newer display kept here (--accent)');
        assert.equal(olderDisplay.bg, own.bg, 'an older display\'s season does not paint over the newer display kept here (--bg-primary)');
        // A newer display from the link is the one the loader adopts: its look paints.
        await seed(shows, 390, { ov_display: { seasonal: 'off', at: Date.now() - 86_400_000 }, ov_paint: keptOwn });
        const newerDisplay = await viaToken(shows, seasonToken(Date.now(), { seasonal: 'on' }));
        assert.equal(newerDisplay.bg, '#112233', 'a newer display from the link paints its look (--bg-primary)');
        // The theme and the display are weighed each on its own (adoptLook). Vibe on both sites, the theme picked here
        // later, seasons turned off on the other site later: the loader keeps Vibe and takes seasons off, which is the
        // link's paint (#123), not the winter (#abc) this browser kept from before.
        const WINTER = { k: kOf({ 0: '#0a0a1a', 6: '#eeeeee', 9: '#abc' }), a: { 'data-ov-season': 'winter' }, ts: '', u: Date.now() + 86_400_000, at: Date.now() - 86_400_000 };
        const linkLook = (o) => Buffer.from(JSON.stringify({ v: 1, d: o.d, da: o.da, t: o.t, c: 0, ta: o.ta,
            p: { k: kOf(o.k), a: o.a || {}, ts: '', u: o.a ? Date.now() + 86_400_000 : 0, at: Date.now() } })).toString('base64url');
        const VIBE = { id: 'vibe', slug: 'vibe', variables: { '--bg-primary': '#0f1020', '--accent': '#7c5cff', '--text-primary': '#eeeeee' } };
        const mixed = await browser.newContext();
        await seed(mixed, 390, { ov_theme: { ...VIBE, at: Date.now() }, ov_display: { seasonal: 'on', at: Date.now() - 86_400_000 }, ov_paint: WINTER });
        const offThere = await viaToken(mixed, linkLook({ t: 'vibe', ta: Date.now() - 3600_000, d: { seasonal: 'off' }, da: Date.now() - 60_000, k: { 0: '#0f1020', 6: '#eeeeee', 9: '#123' } }));
        assert.equal(offThere.accent, '#123', 'one theme, the link\'s display newer: the link\'s paint, not the kept winter (--accent)');
        assert.equal(offThere.bg, '#0f1020', 'one theme, the link\'s display newer: the link\'s paint, not the kept winter (--bg-primary)');
        // Two themes (light picked here later, another on the link): no record is that look; the theme picked here
        // paints, not the kept winter the link's display turned off, nor the link's theme.
        await seed(mixed, 390, { ov_theme: { ...LIGHT, at: Date.now() }, ov_display: { seasonal: 'on', at: Date.now() - 86_400_000 }, ov_paint: WINTER });
        const otherTheme = await viaToken(mixed, linkLook({ t: 'ember', ta: Date.now() - 3600_000, d: { seasonal: 'off' }, da: Date.now() - 60_000, k: { 0: '#221100', 6: '#eeeeee', 9: '#ff7700' } }));
        assert.equal(otherTheme.accent, LIGHT.variables['--accent'], 'two themes, the link\'s display newer: the theme picked here paints (--accent)');
        assert.equal(otherTheme.bg, LIGHT.variables['--bg-primary'], 'two themes, the link\'s display newer: the theme picked here paints (--bg-primary)');
        // The other way round: Vibe re-picked on the other site later, seasons turned off here later. The loader keeps
        // Vibe and this site's display, which is the paint kept here (#123), not the link's winter (#abc).
        await seed(mixed, 390, { ov_theme: { ...VIBE, at: Date.now() - 86_400_000 }, ov_display: { seasonal: 'off', at: Date.now() - 60_000 },
            ov_paint: { k: kOf({ 0: '#0f1020', 6: '#eeeeee', 9: '#123' }), a: {}, ts: '', u: 0, at: Date.now() - 60_000 } });
        const offHere = await viaToken(mixed, linkLook({ t: 'vibe', ta: Date.now() - 3600_000, d: { seasonal: 'on' }, da: Date.now() - 86_400_000, k: { 0: '#0a0a1a', 6: '#eeeeee', 9: '#abc' }, a: { 'data-ov-season': 'winter' } }));
        assert.equal(offHere.accent, '#123', 'one theme, the link\'s theme newer, here\'s display newer: the paint kept here (--accent)');
        assert.equal(offHere.bg, '#0f1020', 'one theme, the link\'s theme newer, here\'s display newer: the paint kept here (--bg-primary)');
        console.log('party-first-paint-chrome: the second visit with every outside script held back paints the finished --accent and --bg-primary (default and light, 390 and 1280); ov_theme-only browsers still get their theme, and a stale one never paints over the kept look; an expired seasonal ov_paint leaves the selected theme to paint; an older tab\'s link never paints over a newer look kept here, a newer one does; nor does an older tab\'s display (its season) over a newer one kept here; theme and display are weighed each on its own (one theme: the paint of the newer display; two themes: the theme picked here)');
    } finally {
        if (browser) await browser.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
