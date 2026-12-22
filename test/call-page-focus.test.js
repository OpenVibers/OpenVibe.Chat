'use strict';
/**
 * A call's own page (a server's voice channel, a call room, a 1:1 call): Join and Leave hide themselves once
 * pressed, so the keyboard must land on the control that takes their place, never on the page (CHAT-UX-02).
 * Signed-in speaker, cold then warm, through the real /ws/call welcome and the TURN-only ICE lookup; a join
 * with no relay keeps focus on Join beside the visible refusal. 390 and 1280 px, Paper and Vibe.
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
    console.log('call-page-focus: skipped (no Chrome)');
    process.exit(0);
}

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-call-page-focus-'));
    let browser = null, page = null, warm = null, h = null;
    try {
        const port = await fast.freePort();
        const browserP = b.launch({ tmpDir: tmp, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
        fast.cacheSharedMinify();
        const bootP = boot({ env: { PORT: String(port), ALLOWED_ORIGINS: `http://127.0.0.1:${port}`, CHAT_CALLS: '1' } });
        const started = await fast.bootWithBrowser(browserP, bootP, async (browser) => {
            const page = await fast.openPage(browser, null, { width: 390, height: 844 });
            return { page, warm: await fast.warmPage(page) };
        });
        browser = started.browser; page = started.page; warm = started.warm; h = started.booted;
        await warm.ready;
        await warm.close(); warm = null;

        const ann = h.addUser(`focus${Date.now() % 100000}`, { subject: ids.newId('user') });
        await h.ctx.upsertUser(h.live.users.get(ann.id));
        h.netModules.subjects.add(ann.subject_id);
        await h.ctx.sync();
        const servers = require('../server/rooms/servers');
        const { slug } = await servers.create(h.live.users.get(ann.id), { name: `Focus Club ${Date.now() % 100000}` });
        const themes = require('openvibe-shared/builtin-themes').BUILTIN_THEMES;

        const turn = (on) => {
            for (const [k, v] of [['TURN_URL', 'turn:127.0.0.1:3478'], ['TURN_USERNAME', 'test'], ['TURN_CREDENTIAL', 'test']]) {
                if (on) process.env[k] = v; else delete process.env[k];
            }
        };
        const focused = () => page.evaluate('document.activeElement && document.activeElement.id || document.activeElement && document.activeElement.tagName');
        async function wait(expr, label) {
            if (!await fast.waitFor(page, expr, { timeout: 8500 })) {
                assert.fail(`${label}: ${JSON.stringify(await page.evaluate('({status:document.getElementById("oc-call-status")?.textContent,focus:document.activeElement?.id||document.activeElement?.tagName})'))}`);
            }
        }
        async function press(id) {
            await page.evaluate(`document.getElementById(${JSON.stringify(id)}).focus()`);
            assert.strictEqual(await focused(), id, `${id} takes focus before the key`);
            await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', text: ' ', windowsVirtualKeyCode: 32 });
            await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
        }
        const status = (s) => `document.getElementById('oc-call-status').textContent === ${JSON.stringify(s)}`;

        await page.send('Network.setCookie', { name: 'ov_token', value: ann.token, url: h.base });
        for (const [width, theme] of [[390, 'paper'], [390, 'vibe'], [1280, 'paper'], [1280, 'vibe']]) {
            await page.setViewport(width, 844);
            const cfg = JSON.stringify(themes.find((t) => t.id === theme));
            const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
                const theme=${cfg};
                localStorage.setItem('ov_theme',JSON.stringify({id:theme.id,variables:theme.variables,at:Date.now()}));
                localStorage.setItem('ov_display',JSON.stringify({seasonal:'off',scheme:'manual',motion:'off',at:Date.now()}));
            })()` });
            assert.ok(await page.goto(`${h.base}/s/${slug}/lounge`));
            await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
            await wait("!!document.getElementById('oc-call-join') && !document.getElementById('oc-call-join').hidden", 'Join shown');
            assert.strictEqual(await page.evaluate('document.documentElement.getAttribute("data-theme")'), theme);

            turn(true);
            for (const round of ['cold', 'warm']) {
                await press('oc-call-join');
                await wait(`${status('You are in the call.')} && !document.getElementById('oc-call-leave').hidden`, `${round} join settles`);
                await wait("document.activeElement === document.getElementById('oc-call-leave')", `${round} join hands focus to Leave`);
                assert.ok(await page.evaluate("(() => { const r = document.activeElement.getBoundingClientRect(); return r.width >= 44 && r.height >= 44 && getComputedStyle(document.activeElement).outlineStyle !== 'none'; })()"), 'focused Leave is a visible 44 px target');
                await press('oc-call-leave');
                await wait(status('You left the call.'), `${round} leave settles`);
                await wait("document.activeElement === document.getElementById('oc-call-join')", `${round} leave hands focus back to Join`);
            }
            turn(false);
            await press('oc-call-join');
            await wait("document.getElementById('oc-call-status').textContent.includes('relay is not reachable')", 'no TURN refusal shown');
            await wait("document.activeElement === document.getElementById('oc-call-join') && !document.getElementById('oc-call-join').disabled", 'refusal keeps focus on a usable Join');
            assert.ok(await page.evaluate('document.documentElement.scrollWidth === innerWidth'), 'no sideways scroll');
            console.log(`call-page-focus: ${width} ${theme}, cold/warm Join→Leave→Join and no-TURN refusal`);
        }
    } finally {
        try { if (warm) await warm.close(); } catch { /* */ }
        try { if (page) await page.close().catch(() => {}); } catch { /* */ }
        try { if (browser) await browser.close(); } catch { /* */ }
        try { if (h) await h.close(); } catch { /* */ }
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
    }
    console.log('call-page-focus: passed');
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
