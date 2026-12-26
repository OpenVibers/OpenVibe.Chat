'use strict';
// The Global overview's one disclosure contract, checked on actual, fully routed Global pages: scripts off must still
// leave an interactive native summary, and a resident frame must not depend on its host to install the overview.
// Signed in and signed out, direct (the plain page for a guest, the app for a member) and framed. No external browser DNS.
// The matrix is split across test/global-overview-*-chrome.test.js so each file stays well inside the runner's 60 s.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const b = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { boot } = require('../helpers');
const { ids } = require('openvibe-contracts');

const widths = [390, 599, 600, 899, 900, 1280];
const themes = { paper: 'light', vibe: 'dark' };
const selectors = { summary: '.oc-insight--spark > summary', banner: '[data-oc-ticker]', panel: '.oc-insight--spark .oc-insight-pop' };

async function frameView(page, base) {
    let id;
    await b.eventually(async () => {
        const { frameTree } = await page.send('Page.getFrameTree');
        id = frameTree.childFrames?.find(({ frame }) => frame.url === base + '/')?.frame.id;
        assert.ok(id, 'the static host loaded the actual embedded Global page');
    }, { timeout: 8000 });
    const { executionContextId: contextId } = await page.send('Page.createIsolatedWorld', { frameId: id, worldName: 'global-overview-check' });
    return async (expression) => {
        const r = await page.send('Runtime.evaluate', { contextId, expression, returnByValue: true, awaitPromise: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        return r.result.value;
    };
}
const inspect = '(' + function (s) {
    const summary = document.querySelector(s.summary), banner = document.querySelector(s.banner), panel = document.querySelector(s.panel);
    const visible = el => Boolean(el?.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
    return {
        summary: visible(summary), banner: visible(banner), open: Boolean(summary?.parentElement.open),
        text: visible(panel) ? panel.innerText : '', focused: Object.keys(s).find(k => document.activeElement === document.querySelector(s[k])),
        bannerHeight: banner?.getBoundingClientRect().height, hasOverview: Boolean(panel),
        bannerControlsPanel: Boolean(panel && document.getElementById(banner?.getAttribute('aria-controls')) === panel),
        expanded: banner?.getAttribute('aria-expanded'),
        title: document.querySelector('#oc-h')?.innerText.trim(),
        embedded: document.body.classList.contains('oc-embedded'), scripted: document.documentElement.classList.contains('oc-js'),
        app: Boolean(document.querySelector('.oc-global-toolbar')),
        width: innerWidth,
    };
}.toString() + ')(' + JSON.stringify(selectors) + ')';

async function key(page, name, vk) {
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code: name, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
        ...(name === 'Enter' ? { text: '\r' } : {}) });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code: name, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
}
// A real pointer press on the banner's leading icon (clear of a desktop overview, which sits at the right). The
// frame fills the host page from its top-left corner, so its coordinates are the page's.
async function tapBanner(page, view) {
    const at = await view('(function () { const r = document.querySelector("[data-oc-ticker]").getBoundingClientRect(); return { x: r.left + 20, y: r.top + r.height / 2 }; })()');
    for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: 'left', clickCount: 1 });
}

const contents = { empty: /Quiet right now/, quiet: /A new topic in Global/, ready: /The room discussed soup/ };

/**
 * Runs the cells of `steps` in order on one chat and one Chrome. Each step is { state, js }: state 'empty' (nothing
 * stored), 'quiet' (a timeline moment, no overview) or 'ready' (that moment and an overview); js lists the script modes
 * (true: the chat's scripts, false: no page JavaScript). The stored state only grows, so empty steps come first.
 */
function runGlobalOverviewCells(label, steps) {
    if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) {
        console.log(label + ': skipped (no Chrome)');
        process.exit(0);
    }
    run(label, steps).then(() => process.exit(0), err => { console.error(err); process.exit(1); });
}

async function run(label, steps) {
    let h, chrome;
    // Run alone (node <file>), the chat would open the checkout's dev database and see earlier runs' overviews.
    const scratch = globalThis.__ovChatTestDbReady || globalThis.__ovChatTestDb ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'ov-overview-'));
    const standaloneDb = scratch ? { CHAT_PGLITE_DIR: path.join(scratch, 'db'), DATABASE_URL: '', DATABASE_DIRECT_URL: '' } : {};
    const host = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0}iframe{display:block;border:0;width:100%;height:100vh}</style><iframe title="Chat" src="' + h.base + '/"></iframe>');
    });
    try {
        await new Promise(resolve => host.listen(0, '127.0.0.1', resolve));
        const parent = 'http://127.0.0.1:' + host.address().port;
        const booking = http.createServer();
        await new Promise(resolve => booking.listen(0, '127.0.0.1', resolve));
        const chatPort = booking.address().port;
        await new Promise(resolve => booking.close(resolve));
        h = await boot({ env: { ...standaloneDb, ALLOWED_ORIGINS: parent, PORT: String(chatPort), CHAT_WEB_URL: 'http://127.0.0.1:' + chatPort, LIVE_TIMEOUT_MS: '15000' } });
        const me = h.addUser('overviewtest', { display_name: 'Overview Tester', subject: ids.newId('user') });
        h.netModules.subjects.add(me.subject_id);
        await h.ctx.upsertUser(h.live.users.get(me.id));
        chrome = await b.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
        let cells = 0;
        const seeded = new Set();
        for (const { state, js: scriptModes } of steps) {
            const content = contents[state];
            if ((state === 'quiet' || state === 'ready') && !seeded.has('quiet')) {
                await h.db.addChatTimelineEvents('global', 0, [{ ts: now, label: 'A new topic in Global' }]);
                seeded.add('quiet');
            }
            if (state === 'ready' && !seeded.has('ready')) {
                await h.db.upsertChatAiSummary({
                    scope: 'global', window: 'global', overview: 'The room discussed soup.',
                    people: 2, window_message_count: 3, window_end: now,
                });
                seeded.add('ready');
            }
            assert.ok(!(state === 'empty' && seeded.size), label + ': empty cells run before anything is stored');
            for (const js of scriptModes) for (const [theme, scheme] of Object.entries(themes)) for (const who of ['member', 'guest']) {
                const useBanner = js && state !== 'empty';
                const vars = BUILTIN_THEMES.find(x => x.id === theme).variables;
                const ctx = await chrome.newContext();
                let page;
                try {
                    page = await b.openPage(chrome, ctx, { width: 390, height: 844, js });
                    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
                    if (who === 'member') assert.ok((await page.send('Network.setCookie', { name: 'ov_token', value: me.token, url: h.base })).success);
                    if (js) await page.send('Page.addScriptToEvaluateOnNewDocument', { source: 'try { localStorage.setItem("ov_theme",' +
                        JSON.stringify(JSON.stringify({ id: theme, variables: vars })) + '); } catch(e) {}' });
                    for (const framed of [false, true]) {
                        if (framed) assert.ok((await page.send('Network.setCookie', { name: 'ov_embed', value: encodeURIComponent(parent), url: h.base, secure: true })).success);
                        await page.goto(framed ? parent : h.base, { maxMs: 15000, quietMs: 60 });
                        const view = framed ? await frameView(page, h.base) : page.evaluate;
                        const context = [state, who, framed ? 'frame' : 'direct', js ? 'JS' : 'native', theme].join('/');
                        await b.eventually(async () => {
                            const ready = await view(inspect);
                            assert.equal(ready.embedded, framed, context + ' embed mode');
                            assert.equal(ready.scripted, js, context + ' script mode');
                            assert.ok(ready.title, 'real Global heading');
                            assert.equal(ready.app, who === 'member' || framed, context + ' a member and a frame get the app, a guest on Chat the plain page');
                            assert.ok(ready.hasOverview, context + ' mounted overview panel');
                            assert.equal(ready.banner, useBanner, 'the actual chat script reveals a banner when present');
                        }, { timeout: 20000 });
                        // Without page JavaScript the actual theme loader is disabled, too. Apply only the
                        // real Shared CSS palette through DevTools, without enabling app scripts.
                        if (!js) await view('(function(vars) { for (const [k,v] of Object.entries(vars)) document.documentElement.style.setProperty(k,v); })(' + JSON.stringify(vars) + ')');
                        for (const width of state === 'empty' ? [390] : widths) {
                            const cell = [state, who, framed ? 'frame' : 'direct', js ? 'JS' : 'native', width, theme].join('/');
                            await view('document.querySelector(' + JSON.stringify(selectors.summary) + ').closest(".oc-room-title, .oc-chan-head").scrollIntoView({ block: "start" })');
                            await page.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: false });
                            const start = await view(inspect);
                            assert.equal(start.width, width, cell + ' CSS viewport');
                            assert.equal(start.title, width < 600 ? 'Global' : 'Global chat', cell + ' heading breakpoint');
                            assert.equal(start.summary, !useBanner || width >= 900, cell + ' native overview opener stays until replacement is active');
                            assert.equal(start.banner, useBanner, cell + ' no dead banner before script binds');
                            if (useBanner) {
                                if (width < 900) assert.ok(start.bannerHeight >= 44, cell + ' banner must be at least 44px tall (got ' + start.bannerHeight + ')');
                                assert.ok(start.bannerControlsPanel, cell + ' banner identifies the panel it controls');
                                assert.equal(start.expanded, 'false', cell + ' banner announces the collapsed panel');
                            }
                            const target = useBanner ? 'banner' : 'summary';
                            const checkExpanded = async (value) => b.eventually(async () => {
                                assert.equal((await view(inspect)).expanded, String(value), cell + ' banner reflects the current disclosure state');
                            });
                            const focus = async (name) => view('document.querySelector(' + JSON.stringify(selectors[name]) + ').focus()');
                            await focus(target);
                            await key(page, 'Enter', 13);
                            const open = await view(inspect);
                            assert.equal(open.open, true, cell + ' keyboard opens overview');
                            assert.match(open.text, content, cell + ' actual overview is visible');
                            assert.equal(open.focused, useBanner ? 'panel' : 'summary', cell + ' overlay keyboard focus');
                            if (useBanner) await checkExpanded(true);
                            await (js ? key(page, 'Escape', 27) : key(page, 'Enter', 13));
                            const closed = await view(inspect);
                            assert.equal(closed.open, false, cell + ' keyboard closes overview');
                            assert.equal(closed.focused, target, cell + ' focus returns to the actual opener');
                            if (useBanner) await checkExpanded(false);
                            if (useBanner && width >= 900) {
                                await focus('summary');
                                await key(page, 'Enter', 13);
                                assert.equal((await view(inspect)).open, true, cell + ' desktop sparkle opens the same panel');
                                await checkExpanded(true);
                                if (width === 900) await page.send('Emulation.setDeviceMetricsOverride', { width: 899, height: 844, deviceScaleFactor: 1, mobile: false });
                                await key(page, 'Escape', 27);
                                const afterSpark = await view(inspect);
                                assert.equal(afterSpark.open, false, cell + ' Escape closes desktop sparkle');
                                assert.equal(afterSpark.focused, width === 900 ? 'banner' : 'summary', cell + ' focus returns to a visible opener');
                                await checkExpanded(false);
                            }
                            if (useBanner) {
                                // The banner is a toggle: activating it again closes what it opened, by keyboard and pointer.
                                await focus('banner');
                                await key(page, 'Enter', 13);
                                assert.equal((await view(inspect)).open, true, cell + ' banner opens by keyboard');
                                await focus('banner');
                                await key(page, 'Enter', 13);
                                const toggled = await view(inspect);
                                assert.equal(toggled.open, false, cell + ' activating the banner again closes the overview');
                                assert.equal(toggled.focused, 'banner', cell + ' focus stays on the banner that closed it');
                                await checkExpanded(false);
                                await tapBanner(page, view);
                                assert.equal((await view(inspect)).open, true, cell + ' banner opens by pointer');
                                await checkExpanded(true);
                                await tapBanner(page, view);
                                assert.equal((await view(inspect)).open, false, cell + ' a second press on the banner closes the overview');
                                await checkExpanded(false);
                                // Tab out of the open overview closes it and lands on its opener, never behind the sheet.
                                await focus('banner');
                                await key(page, 'Enter', 13);
                                await key(page, 'Tab', 9);
                                const tabbed = await view(inspect);
                                assert.equal(tabbed.open, false, cell + ' Tab out of the overview closes it');
                                assert.equal(tabbed.focused, 'banner', cell + ' Tab out of the overview returns to the banner');
                                await checkExpanded(false);
                            }
                            if (useBanner && width === 900) {
                                // Opened from the desktop sparkle, then narrowed past both breakpoints: the sparkle goes,
                                // focus moves into the still-open sheet, and the next Tab closes it onto the banner.
                                await page.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 844, deviceScaleFactor: 1, mobile: false });
                                await b.eventually(async () => assert.equal((await view(inspect)).summary, true, cell + ' sparkle back at 900'));
                                await focus('summary');
                                await key(page, 'Enter', 13);
                                assert.equal((await view(inspect)).focused, 'summary', cell + ' sparkle holds focus while open');
                                await page.send('Emulation.setDeviceMetricsOverride', { width: 599, height: 844, deviceScaleFactor: 1, mobile: false });
                                await b.eventually(async () => {
                                    const narrowed = await view(inspect);
                                    assert.equal(narrowed.width, 599, cell + ' narrowed');
                                    assert.equal(narrowed.summary, false, cell + ' sparkle hidden at 599');
                                    assert.equal(narrowed.open, true, cell + ' overview stays open across the resize');
                                    assert.equal(narrowed.focused, 'panel', cell + ' focus moves from the hidden sparkle into the open sheet');
                                });
                                await key(page, 'Tab', 9);
                                const after = await view(inspect);
                                assert.equal(after.open, false, cell + ' the next Tab closes the sheet instead of going behind it');
                                assert.equal(after.focused, 'banner', cell + ' the next Tab lands on the visible opener');
                                await checkExpanded(false);
                            }
                            cells++;
                        }
                    }
                } finally { try { if (page) await page.close(); } finally { await ctx.dispose(); } }
            }
        }
        assert.ok(cells > 0, label + ': ran no cells');
        console.log(label + ': ' + cells + ' actual Global viewport, member/guest, direct/frame, scripts/no scripts, Paper/Vibe cells');
    } finally {
        if (chrome) await chrome.close();
        if (h) await h.close();
        if (host.listening) await new Promise(resolve => host.close(resolve));
        if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
    }
}

module.exports = { runGlobalOverviewCells };
