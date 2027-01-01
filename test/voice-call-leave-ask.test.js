'use strict';
/**
 * A call lives in its page: before this check, a person in a call joined from the strip who opened another text
 * channel lost the call without a word (the page change tore it down). Now a link that would end the call asks first,
 * in the page (#1283): Stay in the call (or Escape) keeps it, Leave and open ends it and follows the link, a double
 * click leaves once, and a call that ends by itself while asking takes the question with it. A reload or Back get the
 * browser's own question (beforeunload) only while in a call. Both mounts: the strip on a text channel and a voice
 * channel's own page. 390 and 1280 px, light and dark, real Chrome input, fake media, the real /ws/call.
 *
 * Changed on purpose (#1300): with a strip call, another text channel of the same server opens in place (its text pane,
 * server-text-pane.js) and the call goes on, so that link no longer asks: it opens at once, in the same call. The
 * question is now checked on a link that still ends the call, the voice channel's own page, after that switch.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const b = require('openvibe-shared/browser-harness');
const { ids } = require('openvibe-contracts');
const { boot } = require('./helpers');
const fast = require('./helpers/browser');

if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) {
    console.log('voice-call-leave-ask: skipped (no Chrome)');
    process.exit(0);
}

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-voice-ask-'));
    let browser = null, page = null, warm = null, h = null;
    try {
        const port = await fast.freePort();
        const browserP = b.launch({ tmpDir: tmp, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
        fast.cacheSharedMinify();
        const bootP = boot({ env: { PORT: String(port), ALLOWED_ORIGINS: `http://127.0.0.1:${port}`, CHAT_CALLS: '1' } });
        const started = await fast.bootWithBrowser(browserP, bootP, async (browser) => {
            const page = await fast.openPage(browser, null, { width: 1280, height: 844 });
            return { page, warm: await fast.warmPage(page) };
        });
        browser = started.browser; page = started.page; warm = started.warm; h = started.booted;
        await warm.ready;
        await warm.close(); warm = null;
        process.env.TURN_URL = 'turn:127.0.0.1:3478';
        process.env.TURN_USERNAME = 'test';
        process.env.TURN_CREDENTIAL = 'test';

        const ann = h.addUser(`ask${Date.now() % 100000}`, { subject: ids.newId('user') });
        await h.ctx.upsertUser(h.live.users.get(ann.id));
        h.netModules.subjects.add(ann.subject_id);
        await h.ctx.sync();
        const servers = require('../server/rooms/servers');
        const made = await servers.create(h.live.users.get(ann.id), { name: `Stay Club ${Date.now() % 100000}` });
        const slug = made.slug;
        await servers.createChannel(await servers.bySlug(slug), h.live.users.get(ann.id), { name: 'random', kind: 'text' });
        const themes = require('openvibe-shared/builtin-themes').BUILTIN_THEMES;
        await page.send('Network.setCookie', { name: 'ov_token', value: ann.token, url: h.base });
        let dialogs = 0;
        // A browser dialog (beforeunload) would hold the navigation: count it and let it go, so the test says so.
        browser.on(page.sessionId, 'Page.javascriptDialogOpening', () => { dialogs++; page.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {}); });

        // The wait runs inside the page; a link that opens another page replaces that page under it (Chrome answers
        // "Inspected target navigated or closed"), so the wait asks the new page again within the same 8.5 s.
        async function wait(expr, label) {
            const end = Date.now() + 8500;
            let met = false;
            for (;;) {
                try { met = await fast.waitFor(page, expr, { timeout: Math.max(0, end - Date.now()) }); break; } catch (e) {
                    if (!/navigated or closed|context was destroyed|Cannot find context/i.test(e.message) || Date.now() >= end) throw e;
                }
            }
            if (!met) {
                assert.fail(label + ': ' + JSON.stringify(await page.evaluate('({path: location.pathname, status: document.getElementById("oc-call-status")?.textContent, ask: !!document.querySelector(".oc-call-leave-ask"), sockets: window.voiceProbe?.sockets})')));
            }
        }
        async function hit(js, label, clicks = [1]) {
            const xy = await page.evaluate(`(() => {
                const el = ${js};
                if (!el) return null;
                el.scrollIntoView({ block: 'center', inline: 'nearest' });
                const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2, at = document.elementFromPoint(x, y);
                return at === el || el.contains(at) ? { x, y } : null;
            })()`);
            assert.ok(xy, `physical hit: ${label}`);
            for (const clickCount of clicks) {
                await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...xy, button: 'left', clickCount });
                await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...xy, button: 'left', clickCount });
            }
        }
        async function key(k, code, vk) {
            await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, ...(k === ' ' ? { text: ' ' } : {}) });
            await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk });
        }
        const inCall = "document.getElementById('oc-call-status').textContent === 'You are in the call.'";
        const asking = "!!document.querySelector('dialog.oc-call-leave-ask[open]')";
        const link = (to) => `[...document.querySelectorAll('a.oc-chan[href="/s/${slug}/${to}"]')].find((a) => a.getClientRects().length)`;
        const blocksUnload = "(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; })()";
        async function open(width, theme, to) {
            await page.setViewport(width, 844);
            const cfg = JSON.stringify(themes.find((t) => t.id === theme));
            const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
                const theme = ${cfg};
                localStorage.setItem('ov_theme', JSON.stringify({ id: theme.id, variables: theme.variables, at: Date.now() }));
                localStorage.setItem('ov_display', JSON.stringify({ seasonal: 'off', scheme: 'manual', motion: 'off', at: Date.now() }));
                const probe = window.voiceProbe = { sockets: 0, open: [] };
                const WS = window.WebSocket;
                window.WebSocket = class extends WS {
                    constructor(url, ...args) { super(url, ...args); if (new URL(url, location.href).pathname === '/ws/call') { probe.sockets++; probe.open.push(this); } }
                };
            })()` });
            assert.ok(await page.goto(`${h.base}/s/${slug}/${to}`));
            await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
            await wait("!!document.getElementById('oc-call-join')", `${width} ${theme}: call ready`);
            assert.strictEqual(await page.evaluate('document.documentElement.getAttribute("data-theme")'), theme);
        }
        async function showSide(width, to = 'lounge') {
            if (width < 700 && !await page.evaluate(`(() => { const a = ${link(to)}; if (!a) return false; const r = a.getBoundingClientRect(); return r.right > 0 && r.left < innerWidth; })()`)) { await hit("document.querySelector('.oc-tolist')", 'All chats'); await wait(`!!(${link(to)})`, 'the sidebar shows'); }
        }
        const inPane = (to) => `location.pathname === '/s/${slug}/${to}' && !!document.querySelector('iframe.oc-text-pane-frame:not([hidden])')?.contentDocument?.querySelector('[data-oc-text-pane="/s/${slug}/${to}"]')`;
        async function askShape(label, words) {
            await wait(asking, `${label}: the link asks first`);
            assert.strictEqual(await page.evaluate("document.querySelector('.oc-call-leave-ask p').textContent"), words, `${label}: plain words`);
            assert.strictEqual(await page.evaluate('document.activeElement && document.activeElement.textContent'), 'Stay in the call', `${label}: Stay has the focus`);
            const sizes = await page.evaluate("[...document.querySelectorAll('.oc-call-leave-ask button')].map((x) => { const r = x.getBoundingClientRect(); return [r.width, r.height, r.right <= innerWidth, r.left >= 0]; })");
            assert.strictEqual(sizes.length, 2, `${label}: two choices`);
            for (const s of sizes) assert.ok(s[0] >= 44 && s[1] >= 44 && s[2] && s[3], `${label}: 44 px targets in the window ${JSON.stringify(sizes)}`);
            const wide = await page.evaluate('[document.documentElement.scrollWidth, document.documentElement.clientWidth]');
            assert.ok(wide[0] <= wide[1], `${label}: no sideways scroll ${JSON.stringify(wide)}`);
            const colors = await page.evaluate("(() => { const d = getComputedStyle(document.querySelector('.oc-call-leave-ask')); return [d.color, d.backgroundColor]; })()");
            assert.notStrictEqual(colors[0], colors[1], `${label}: the words show on the panel`);
        }

        for (const [width, theme] of [[390, 'paper'], [1280, 'vibe'], [390, 'vibe'], [1280, 'paper']]) {
            const at = `${width} ${theme}`;
            await open(width, theme, 'general');
            assert.strictEqual(await page.evaluate(blocksUnload), false, `${at}: no question on unload before a call`);
            await hit("document.querySelector('.oc-voice-bar [data-oc-voice-join]')", 'Join Lounge');
            await wait(inCall, `${at}: joined from the strip`);
            assert.strictEqual(await page.evaluate(blocksUnload), true, `${at}: a reload or Back asks while in a call`);

            // Another text channel of this server keeps the call (#1300): it opens in place, with no question.
            await showSide(width, 'random');
            const quiet = dialogs;
            await hit(link('random'), 'the random text channel');
            await wait(inPane('random'), `${at}: another text channel opens in place`);
            assert.ok(await page.evaluate(`!${asking} && ${inCall} && voiceProbe.sockets === 1 && voiceProbe.open[0].readyState === 1 && document.querySelector('.oc-chan-title-text').textContent === 'random'`), `${at}: no question, and the same call goes on`);
            assert.strictEqual(dialogs, quiet, `${at}: no browser question either`);
            assert.strictEqual(await page.evaluate(blocksUnload), true, `${at}: a reload or Back still asks in the call`);

            // A link that ends the call (the voice channel's own page) still asks first. Stay keeps the call and the page.
            await showSide(width);
            await hit(link('lounge'), 'the Lounge voice channel page');
            await askShape(`${at} strip`, 'Opening this page ends your call in Lounge.');
            await key(' ', 'Space', 32);
            await wait(`!${asking}`, `${at}: Stay closes the question`);
            assert.ok(await page.evaluate(`${inPane('random')} && ${inCall} && voiceProbe.sockets === 1 && voiceProbe.open[0].readyState === 1`), `${at}: Stay keeps the page and the call`);

            // Escape is Stay too.
            await showSide(width);
            await hit(link('lounge'), 'the Lounge voice channel page');
            await wait(asking, `${at}: asks again`);
            await key('Escape', 'Escape', 27);
            await wait(`!${asking}`, `${at}: Escape closes the question`);
            assert.ok(await page.evaluate(`${inPane('random')} && ${inCall} && voiceProbe.open[0].readyState === 1`), `${at}: Escape keeps the call`);

            // A click that comes right after the question closes, before its close event has run, asks again (CI
            // 12-31/01-01: that click was taken by the closed question and did nothing). Stay and the click in one task.
            await showSide(width);
            await hit(link('lounge'), 'the Lounge voice channel page');
            await wait(asking, `${at}: asks before the quick click`);
            assert.ok(await page.evaluate(`(() => {
                const old = document.querySelector('dialog.oc-call-leave-ask[open]');
                [...old.querySelectorAll('button')].find((x) => x.textContent === 'Stay in the call').click();
                if (old.open) return false;
                ${link('lounge')}.click();
                const now = document.querySelector('dialog.oc-call-leave-ask[open]');
                return !!now && now !== old;
            })()`), `${at}: a click just after Stay asks again`);
            await wait(`document.querySelectorAll('.oc-call-leave-ask').length === 1 && document.activeElement && document.activeElement.textContent === 'Stay in the call'`, `${at}: the new question keeps the focus`);
            await key('Escape', 'Escape', 27);
            await wait(`!${asking}`, `${at}: Escape closes the new question`);
            assert.ok(await page.evaluate(`${inPane('random')} && ${inCall}`), `${at}: the quick click keeps the call`);

            if (theme === 'paper') {
                // The call ends by itself while asking: the question goes with it, and the page stays.
                await showSide(width);
                await hit(link('lounge'), 'the Lounge voice channel page');
                await wait(asking, `${at}: asks before the drop`);
                await page.evaluate('voiceProbe.open[0].close()');
                await wait(`!${asking} && document.getElementById('oc-call-strip').hidden === false && /disconnected/.test(document.getElementById('oc-call-status').textContent)`, `${at}: a dropped call takes the question with it`);
                assert.strictEqual(await page.evaluate('location.pathname'), `/s/${slug}/random`, `${at}: a dropped call opens nothing`);
                assert.strictEqual(await page.evaluate(blocksUnload), false, `${at}: no unload question once the call is gone`);
                // Out of a call a link opens at once.
                await showSide(width);
                await hit(link('lounge'), 'the Lounge voice channel page');
                await wait(`location.pathname === '/s/${slug}/lounge'`, `${at}: out of a call the link opens at once`);
                continue;
            }

            // Leave and open, double clicked: the call ends once and the link opens, with no browser question.
            await showSide(width);
            await hit(link('lounge'), 'the Lounge voice channel page');
            await wait(asking, `${at}: asks before leaving`);
            const before = dialogs;
            await hit("[...document.querySelectorAll('.oc-call-leave-ask button')].find((x) => x.textContent === 'Leave and open')", 'Leave and open', [1, 2]);
            await wait(`location.pathname === '/s/${slug}/lounge'`, `${at}: Leave and open follows the link`);
            assert.strictEqual(dialogs, before, `${at}: no browser question after Leave and open`);
        }

        // A voice channel's own page asks the same.
        await open(1280, 'vibe', 'lounge');
        await page.evaluate("document.getElementById('oc-call-join').focus()");
        await key(' ', 'Space', 32);
        await wait(inCall, 'joined on the voice channel page');
        await hit(link('general'), 'the general text channel');
        await askShape('voice page', 'Opening this page ends your call.');
        await hit("[...document.querySelectorAll('.oc-call-leave-ask button')].find((x) => x.textContent === 'Leave and open')", 'Leave and open');
        await wait(`location.pathname === '/s/${slug}/general'`, 'voice page: Leave and open follows the link');
    } finally {
        delete process.env.TURN_URL; delete process.env.TURN_USERNAME; delete process.env.TURN_CREDENTIAL;
        try { if (warm) await warm.close(); } catch { /* */ }
        try { if (page) await page.close().catch(() => {}); } catch { /* */ }
        try { if (browser) await browser.close(); } catch { /* */ }
        try { if (h) await h.close(); } catch { /* */ }
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
    }
    console.log('voice-call-leave-ask: passed');
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
