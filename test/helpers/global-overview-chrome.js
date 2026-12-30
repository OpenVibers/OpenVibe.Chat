'use strict';
// The Global overview's one contract, checked on actual, fully routed Global pages: with scripts the banner (Global's
// quiet line under the head, insight-block dayStrip) and the desktop sparkle open the one Global overview & timeline
// dialog (public/web/global-timeline.js) and the inline panel stays shut behind it; scripts off, the quiet line still
// reads and an interactive native summary stays at every width; a resident frame must not depend on its host to install
// the overview.
// Signed in and signed out, direct (the plain page for a guest, the app for a member) and framed. No external browser DNS.
// The matrix is split across test/global-overview-*-chrome.test.js (FILES below) so each file stays well inside the
// runner's 60 s; test/global-overview-chrome-split.test.js checks that the files together still run every cell once.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const b = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { ids } = require('openvibe-contracts');

const widths = [390, 599, 600, 899, 900, 1280];
const themes = { paper: 'light', vibe: 'dark' };
const STATES = ['empty', 'quiet', 'ready'];

/**
 * Which part of the matrix each test file runs. A step is { state, js }: state 'empty' (nothing stored), 'quiet' (a
 * timeline moment, no overview) or 'ready' (that moment and an overview); js lists the script modes (true: the chat's
 * scripts, false: no page JavaScript). The stored state only grows, so empty steps come first. themes: the built-in
 * themes the file draws in (default both).
 * A scripted cell with a quiet line (the banner) is the costly one: it opens and closes the dialog up to five ways. A
 * file of 48 of them (one state, both themes) took 33-38 s alone on a busy 8-core machine and ran into the 60 s limit
 * on CI's 4 cores, so a file holds at most MAX_BANNER_CELLS (one theme of one state): 21-27 s on the same machine. The
 * native and empty cells only open a summary.
 */
const FILES = {
    'global-overview-fallback-chrome': { steps: [{ state: 'empty', js: [true] }, { state: 'ready', js: [false] }] },
    'global-overview-quiet-paper-chrome': { steps: [{ state: 'quiet', js: [true] }], themes: ['paper'] },
    'global-overview-quiet-vibe-chrome': { steps: [{ state: 'quiet', js: [true] }], themes: ['vibe'] },
    'global-overview-ready-paper-chrome': { steps: [{ state: 'ready', js: [true] }], themes: ['paper'] },
    'global-overview-ready-vibe-chrome': { steps: [{ state: 'ready', js: [true] }], themes: ['vibe'] },
};
const MAX_BANNER_CELLS = 24;

const cellName = (state, who, framed, js, width, theme) => [state, who, framed ? 'frame' : 'direct', js ? 'JS' : 'native', width, theme].join('/');
/** Every cell a plan runs, in the order run() runs them. */
function cellsOf({ steps, themes: only = Object.keys(themes) }) {
    const out = [];
    for (const { state, js: scriptModes } of steps) {
        for (const js of scriptModes) for (const theme of Object.keys(themes).filter(t => only.includes(t))) for (const who of ['member', 'guest']) {
            for (const framed of [false, true]) for (const width of state === 'empty' ? [390] : widths) out.push(cellName(state, who, framed, js, width, theme));
        }
    }
    return out;
}
const isBannerCell = (cell) => { const [state, , , mode] = cell.split('/'); return state !== 'empty' && mode === 'JS'; };
const selectors = { summary: '.oc-insight--spark > summary', banner: '[data-oc-ticker]', panel: '.oc-insight--spark .oc-insight-pop', dialog: '#oc-global-timeline' };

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
    const dialog = document.querySelector(s.dialog);
    const visible = el => Boolean(el?.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
    const active = document.activeElement;
    return {
        summary: visible(summary), banner: visible(banner), inlineOpen: Boolean(summary?.parentElement.open), dialogOpen: Boolean(dialog?.open),
        inlineText: visible(panel) ? panel.innerText : '', dialogText: dialog?.open ? dialog.innerText : '',
        focused: Object.keys(s).find(k => active === document.querySelector(s[k])) || (dialog?.contains(active) ? 'dialog' : undefined),
        behind: Boolean(dialog?.open && active && active !== document.body && !dialog.contains(active)),
        bannerHeight: banner?.getBoundingClientRect().height, hasOverview: Boolean(panel), hasDialog: Boolean(dialog),
        bannerControls: banner?.getAttribute('aria-controls'), panelId: panel?.id,
        expanded: banner?.getAttribute('aria-expanded'),
        // The plain page's heading also holds the live dot (main #1194); the title is the text before it.
        title: (() => { const h = document.querySelector('#oc-h'), live = h?.querySelector('.oc-live'); return h?.innerText.replace(live?.innerText || '', '').trim(); })(),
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
// A real pointer press on the banner's leading label (clear of a desktop overview, which sits at the right), near its
// top: on a phone the open sheet may cover the lower part of the line (the plain page's filters sit on a second row
// above it), and a person presses the part they can still see. The frame fills the host page from its top-left corner,
// so its coordinates are the page's.
async function tapBanner(page, view) {
    const at = await view('(function () { const r = document.querySelector("[data-oc-ticker]").getBoundingClientRect(); return { x: r.left + 20, y: r.top + Math.min(10, r.height / 2) }; })()');
    for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: 'left', clickCount: 1 });
}

// What the inline panel (scripts off) and the dialog (scripts on) show in each state. The dialog draws a moment with its
// source line's current text.
const sourceText = 'Who has a good soup recipe for tonight?';
const contents = { empty: /Quiet right now/, quiet: /A new topic in Global/, ready: /The room discussed soup/ };
const dialogContents = { empty: /No moments match/, quiet: /Who has a good soup recipe/, ready: /The room discussed soup[\s\S]*Who has a good soup recipe/ };

/** Runs the cells FILES lists for this test file, in order, on one chat and one Chrome. */
function runGlobalOverviewFile(file) {
    const label = path.basename(file, '.test.js');
    const plan = FILES[label];
    if (!plan) throw new Error(label + ' is not in FILES (test/helpers/global-overview-chrome.js)');
    if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) {
        console.log(label + ': skipped (no Chrome)');
        process.exit(0);
    }
    run(label, plan).then(() => process.exit(0), err => { console.error(err); process.exit(1); });
}

async function run(label, plan) {
    const { steps } = plan;
    const only = plan.themes || Object.keys(themes);
    const { boot } = require('../helpers');
    let h, chrome, launching;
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
        // Chrome starts while the chat boots: neither needs the other until the first page.
        launching = b.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        launching.catch(() => {}); // awaited below; this only keeps a failure during the boot from going unhandled
        // The archive off: the quiet line opens the overview instead of linking to the Full day page
        // (insight-block dayStrip; the archive-on case is test/global-overview-archive-chrome.test.js).
        h = await boot({ env: { ...standaloneDb, ALLOWED_ORIGINS: parent, PORT: String(chatPort), CHAT_WEB_URL: 'http://127.0.0.1:' + chatPort, LIVE_TIMEOUT_MS: '15000', CHAT_ARCHIVE_PAGES: '0' } });
        const me = h.addUser('overviewtest', { display_name: 'Overview Tester', subject: ids.newId('user') });
        h.netModules.subjects.add(me.subject_id);
        await h.ctx.upsertUser(h.live.users.get(me.id));
        chrome = await launching;
        const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
        // Global shows a moment and an overview only while they cite a public Global line (server/chat/global-timeline.js,
        // chat-ai getVerifiedGlobalSummary): the moment cites this line, and the overview is stamped with it.
        const source = async () => {
            const id = Number((await h.db.run(`INSERT INTO chat_messages (user_id, subject_id, username, message, message_type, is_global, timestamp)
                VALUES (?, ?, ?, ?, 'chat', 1, ?)`, [me.id, me.subject_id, me.username, sourceText, now])).lastInsertRowid);
            const [row] = await h.db.getPublicGlobalTimelineSources([id]);
            assert.ok(row, label + ': the seeded line is a public Global source');
            return { id, stamp: require('../../server/ai/chat-ai')._sourceStamp(row) };
        };
        let line;
        const ran = [];
        const seeded = new Set();
        for (const { state, js: scriptModes } of steps) {
            const content = contents[state], dialogContent = dialogContents[state];
            if ((state === 'quiet' || state === 'ready') && !seeded.has('quiet')) {
                line = await source();
                await h.db.addChatTimelineEvents('global', 0, [{ ts: now, label: 'A new topic in Global', kind: 'moment', message_id: line.id }]);
                seeded.add('quiet');
            }
            if (state === 'ready' && !seeded.has('ready')) {
                await h.db.upsertChatAiSummary({
                    scope: 'global', window: 'global', overview: 'The room discussed soup.',
                    people: 2, window_message_count: 3, window_end: now, global_sources_json: JSON.stringify([[line.id, line.stamp]]),
                });
                seeded.add('ready');
            }
            assert.ok(!(state === 'empty' && seeded.size), label + ': empty cells run before anything is stored');
            for (const js of scriptModes) for (const [theme, scheme] of Object.entries(themes).filter(([t]) => only.includes(t))) for (const who of ['member', 'guest']) {
                // A day with a moment or a mood has the quiet line (readable without scripts too); only scripts make it the opener.
                const hasLine = state !== 'empty';
                const useBanner = js && hasLine;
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
                            assert.ok(ready.hasDialog, context + ' the overview & timeline dialog is mounted');
                            assert.equal(ready.banner, hasLine, context + ' the quiet line shows when the day has a moment or a mood');
                        }, { timeout: 20000 });
                        // Without page JavaScript the actual theme loader is disabled, too. Apply only the
                        // real Shared CSS palette through DevTools, without enabling app scripts.
                        if (!js) await view('(function(vars) { for (const [k,v] of Object.entries(vars)) document.documentElement.style.setProperty(k,v); })(' + JSON.stringify(vars) + ')');
                        for (const width of state === 'empty' ? [390] : widths) {
                            const cell = cellName(state, who, framed, js, width, theme);
                            await view('document.querySelector(' + JSON.stringify(selectors.summary) + ').closest(".oc-room-title, .oc-chan-head").scrollIntoView({ block: "start" })');
                            await page.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: false });
                            const start = await view(inspect);
                            assert.equal(start.width, width, cell + ' CSS viewport');
                            assert.equal(start.title, width < 600 ? 'Global' : 'Global chat', cell + ' heading breakpoint');
                            assert.equal(start.summary, !useBanner || width >= 900, cell + ' native overview opener stays until replacement is active');
                            assert.equal(start.banner, hasLine, cell + ' the quiet line reads at every width');
                            if (useBanner) {
                                if (width < 900) assert.ok(start.bannerHeight >= 44, cell + ' banner must be at least 44px tall (got ' + start.bannerHeight + ')');
                                assert.equal(start.bannerControls, selectors.dialog.slice(1), cell + ' banner identifies the dialog it opens');
                                assert.equal(start.expanded, 'false', cell + ' banner announces the closed overview');
                            }
                            const target = useBanner ? 'banner' : 'summary';
                            const checkExpanded = async (value) => b.eventually(async () => {
                                assert.equal((await view(inspect)).expanded, String(value), cell + ' banner reflects whether the overview is open');
                            });
                            const focus = async (name) => view('document.querySelector(' + JSON.stringify(selectors[name]) + ').focus()');
                            // Scripts on: the opener shows the one overview & timeline dialog, never the inline panel as well.
                            const openDialog = async (from) => b.eventually(async () => {
                                const o = await view(inspect);
                                assert.equal(o.dialogOpen, true, cell + ' ' + from + ' opens the overview & timeline dialog');
                                assert.equal(o.inlineOpen, false, cell + ' ' + from + ' leaves the inline overview shut behind the dialog');
                                assert.match(o.dialogText, dialogContent, cell + ' ' + from + ': the actual overview is visible');
                                assert.equal(o.focused, 'dialog', cell + ' ' + from + ': keyboard focus is in the dialog');
                            });
                            const closedOn = async (name, why) => b.eventually(async () => {
                                const c = await view(inspect);
                                assert.equal(c.dialogOpen, false, cell + ' ' + why + ' closes the dialog');
                                assert.equal(c.inlineOpen, false, cell + ' ' + why + ' leaves the inline overview shut');
                                assert.equal(c.focused, name, cell + ' ' + why + ': focus returns to the ' + name);
                            });
                            await focus(target);
                            await key(page, 'Enter', 13);
                            if (js) {
                                await openDialog(target);
                                if (useBanner) await checkExpanded(true);
                                await key(page, 'Escape', 27);
                                await closedOn(target, 'Escape');
                                if (useBanner) await checkExpanded(false);
                            } else {
                                const open = await view(inspect);
                                assert.equal(open.inlineOpen, true, cell + ' keyboard opens the native overview');
                                assert.match(open.inlineText, content, cell + ' actual overview is visible');
                                assert.equal(open.focused, 'summary', cell + ' native summary keeps focus');
                                await key(page, 'Enter', 13);
                                const closed = await view(inspect);
                                assert.equal(closed.inlineOpen, false, cell + ' keyboard closes the native overview');
                                assert.equal(closed.focused, 'summary', cell + ' focus stays on the native summary');
                            }
                            if (useBanner && width >= 900) {
                                await focus('summary');
                                await key(page, 'Enter', 13);
                                await openDialog('the desktop sparkle');
                                await checkExpanded(true);
                                if (width === 900) await page.send('Emulation.setDeviceMetricsOverride', { width: 899, height: 844, deviceScaleFactor: 1, mobile: false });
                                await key(page, 'Escape', 27);
                                // At 899 the sparkle is gone: focus goes to the banner, not nowhere.
                                await closedOn(width === 900 ? 'banner' : 'summary', 'Escape after the sparkle');
                                await checkExpanded(false);
                            }
                            if (useBanner) {
                                // A press where the banner sits, while the dialog is open, lands on its backdrop and closes it.
                                await tapBanner(page, view);
                                await openDialog('a press on the banner');
                                await tapBanner(page, view);
                                await b.eventually(async () => assert.equal((await view(inspect)).dialogOpen, false, cell + ' a second press at the banner closes the dialog'));
                                await checkExpanded(false);
                                // Tab inside the open dialog never reaches the page behind it.
                                await focus('banner');
                                await key(page, 'Enter', 13);
                                await openDialog('the banner by keyboard');
                                for (let i = 0; i < 3; i++) await key(page, 'Tab', 9);
                                const tabbed = await view(inspect);
                                assert.equal(tabbed.dialogOpen, true, cell + ' Tab keeps the dialog open');
                                assert.equal(tabbed.behind, false, cell + ' Tab never lands behind the dialog');
                                await key(page, 'Escape', 27);
                                await closedOn('banner', 'Escape after Tab');
                            }
                            if (useBanner && width > 900) {
                                // (The 900 cell sits at 899 here, where the sparkle is hidden.) Focus that moved on before the dialog's (queued) close event ran stays where it went:
                                // the close hands focus back to the opener only when it is nowhere. Deterministic: the
                                // move happens in the same task as the close, and the answer is read in a close listener
                                // added after the page's own.
                                const kept = await view('(' + function (s) {
                                    const dialog = document.querySelector(s.dialog), banner = document.querySelector(s.banner), summary = document.querySelector(s.summary);
                                    banner.click();
                                    if (!dialog.open) return 'the banner did not open the dialog';
                                    return new Promise(resolve => {
                                        dialog.addEventListener('close', () => {
                                            const a = document.activeElement;
                                            resolve(a === summary ? 'summary' : a === banner ? 'banner' : String(a && a.tagName));
                                        }, { once: true });
                                        dialog.close();
                                        summary.focus();
                                    });
                                }.toString() + ')(' + JSON.stringify(selectors) + ')');
                                assert.equal(kept, 'summary', cell + ' focus moved to the sparkle right after closing stays on the sparkle');
                                await checkExpanded(false);
                            }
                            if (useBanner && width === 900) {
                                // Opened from the desktop sparkle, then narrowed past both breakpoints: the sparkle goes,
                                // the dialog stays open with focus inside, and closing it lands on the banner.
                                await page.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 844, deviceScaleFactor: 1, mobile: false });
                                await b.eventually(async () => assert.equal((await view(inspect)).summary, true, cell + ' sparkle back at 900'));
                                await focus('summary');
                                await key(page, 'Enter', 13);
                                await openDialog('the sparkle at 900');
                                await page.send('Emulation.setDeviceMetricsOverride', { width: 599, height: 844, deviceScaleFactor: 1, mobile: false });
                                await b.eventually(async () => {
                                    const narrowed = await view(inspect);
                                    assert.equal(narrowed.width, 599, cell + ' narrowed');
                                    assert.equal(narrowed.summary, false, cell + ' sparkle hidden at 599');
                                    assert.equal(narrowed.dialogOpen, true, cell + ' dialog stays open across the resize');
                                    assert.equal(narrowed.focused, 'dialog', cell + ' focus stays in the open dialog');
                                });
                                await key(page, 'Escape', 27);
                                await closedOn('banner', 'Escape after the resize');
                                await checkExpanded(false);
                            }
                            ran.push(cell);
                        }
                    }
                } finally { try { if (page) await page.close(); } finally { await ctx.dispose(); } }
            }
        }
        assert.ok(ran.length > 0, label + ': ran no cells');
        assert.deepEqual(ran, cellsOf(plan), label + ': ran exactly the cells FILES plans for it');
        console.log(label + ': ' + ran.length + ' actual Global viewport, member/guest, direct/frame, scripts/no scripts, Paper/Vibe cells');
    } finally {
        if (!chrome && launching) chrome = await launching.catch(() => null);
        if (chrome) await chrome.close();
        if (h) await h.close();
        if (host.listening) await new Promise(resolve => host.close(resolve));
        if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
    }
}

module.exports = { runGlobalOverviewFile, FILES, MAX_BANNER_CELLS, STATES, widths, themes, cellsOf, isBannerCell };
