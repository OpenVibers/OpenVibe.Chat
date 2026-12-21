'use strict';
// Actual, fully routed Global pages: scripts off must still leave an interactive native summary,
// and a resident frame must not depend on its host to install the overview. No external browser DNS.
const assert = require('node:assert/strict');
const http = require('node:http');
const b = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { boot } = require('./helpers');
const { ids } = require('openvibe-contracts');

if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) {
    console.log('global-overview-fallback-chrome: skipped (no Chrome)');
    process.exit(0);
}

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
        title: document.querySelector('#oc-h')?.innerText.trim(),
        embedded: document.body.classList.contains('oc-embedded'), scripted: document.documentElement.classList.contains('oc-js'),
        width: innerWidth,
    };
}.toString() + ')(' + JSON.stringify(selectors) + ')';

async function key(page, name, vk) {
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code: name, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
        ...(name === 'Enter' ? { text: '\r' } : {}) });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code: name, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
}

(async () => {
    let h, chrome;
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
        h = await boot({ env: { ALLOWED_ORIGINS: parent, PORT: String(chatPort), CHAT_WEB_URL: 'http://127.0.0.1:' + chatPort } });
        const me = h.addUser('overviewtest', { display_name: 'Overview Tester', subject: ids.newId('user') });
        h.netModules.subjects.add(me.subject_id);
        await h.ctx.upsertUser(h.live.users.get(me.id));
        await h.db.upsertChatAiSummary({
            scope: 'global', window: 'global', overview: 'The room discussed soup.',
            people: 2, window_message_count: 3, window_end: new Date(Date.now() - 3000).toISOString().slice(0, 19).replace('T', ' '),
        });
        chrome = await b.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        let cells = 0;
        for (const js of [false, true]) for (const [theme, scheme] of Object.entries(themes)) {
            const vars = BUILTIN_THEMES.find(x => x.id === theme).variables;
            const ctx = await chrome.newContext();
            let page;
            try {
                page = await b.openPage(chrome, ctx, { width: 390, height: 844, js });
                await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
                assert.ok((await page.send('Network.setCookie', { name: 'ov_token', value: me.token, url: h.base, secure: true })).success);
                if (js) await page.send('Page.addScriptToEvaluateOnNewDocument', { source: 'try { localStorage.setItem("ov_theme",' +
                    JSON.stringify(JSON.stringify({ id: theme, variables: vars })) + '); } catch(e) {}' });
                for (const framed of [false, true]) {
                    if (framed) assert.ok((await page.send('Network.setCookie', { name: 'ov_embed', value: encodeURIComponent(parent), url: h.base, secure: true })).success);
                    await page.goto(framed ? parent : h.base, { maxMs: 3500, quietMs: 60 });
                    const view = framed ? await frameView(page, h.base) : page.evaluate;
                    await b.eventually(async () => {
                        const ready = await view(inspect);
                        assert.equal(ready.embedded, framed);
                        assert.equal(ready.scripted, js);
                        assert.ok(ready.title, 'real Global heading');
                        if (js) assert.equal(ready.banner, true, 'the actual chat script wired the banner');
                    }, { timeout: 5000 });
                    // Without page JavaScript the actual theme loader is disabled, too. Apply only the
                    // real Shared CSS palette through DevTools, without enabling app scripts.
                    if (!js) await view('(function(vars) { for (const [k,v] of Object.entries(vars)) document.documentElement.style.setProperty(k,v); })(' + JSON.stringify(vars) + ')');
                    for (const width of widths) {
                        const cell = [framed ? 'frame' : 'direct', js ? 'JS' : 'native', width, theme].join('/');
                        await page.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: false });
                        const start = await view(inspect);
                        assert.equal(start.width, width, cell + ' CSS viewport');
                        assert.equal(start.title, width < 600 ? 'Global' : 'Global chat', cell + ' heading breakpoint');
                        assert.equal(start.summary, !js || width >= 900, cell + ' native overview opener stays until replacement is active');
                        assert.equal(start.banner, js, cell + ' no dead banner before script binds');
                        const target = !js ? 'summary' : 'banner';
                        const focus = async (name) => view('document.querySelector(' + JSON.stringify(selectors[name]) + ').focus()');
                        await focus(target);
                        await key(page, 'Enter', 13);
                        const open = await view(inspect);
                        assert.equal(open.open, true, cell + ' keyboard opens overview');
                        assert.match(open.text, /The room discussed soup/, cell + ' actual overview is visible');
                        assert.equal(open.focused, js ? 'panel' : 'summary', cell + ' overlay keyboard focus');
                        await (js ? key(page, 'Escape', 27) : key(page, 'Enter', 13));
                        const closed = await view(inspect);
                        assert.equal(closed.open, false, cell + ' keyboard closes overview');
                        assert.equal(closed.focused, target, cell + ' focus returns to the actual opener');
                        if (js && width >= 900) {
                            await focus('summary');
                            await key(page, 'Enter', 13);
                            assert.equal((await view(inspect)).open, true, cell + ' desktop sparkle opens the same panel');
                            await key(page, 'Escape', 27);
                            const afterSpark = await view(inspect);
                            assert.equal(afterSpark.open, false, cell + ' Escape closes desktop sparkle');
                            assert.equal(afterSpark.focused, 'summary', cell + ' focus returns to the sparkle');
                        }
                        cells++;
                    }
                }
            } finally { try { if (page) await page.close(); } finally { await ctx.dispose(); } }
        }
        console.log('global-overview-fallback-chrome: ' + cells + ' actual Global viewport, direct/frame, scripts/no scripts, Paper/Vibe cells');
    } finally {
        if (chrome) await chrome.close();
        if (h) await h.close();
        if (host.listening) await new Promise(resolve => host.close(resolve));
    }
})().then(() => process.exit(0), err => { console.error(err); process.exit(1); });
