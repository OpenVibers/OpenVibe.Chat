'use strict';
/**
 * The sidebar's voice Join is a Join/Leave toggle (call.js strip mode). A double click is two clicks: before this
 * check the second one left the call the first had just started ("You left the call.", no call socket), and a double
 * click on Leave joined again and opened the microphone. The second click of a double click is now ignored, so a
 * double click acts once. The sidebar at 1280 px is where it showed: the button stays put while the strip opens in
 * the conversation. Real Chrome input (clickCount 1 then 2), fake media, the real /ws/call welcome.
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
    console.log('voice-join-double-click: skipped (no Chrome)');
    process.exit(0);
}

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-voice-dbl-'));
    let browser = null, page = null, warm = null, h = null;
    try {
        const port = await fast.freePort();
        const browserP = b.launch({ tmpDir: tmp, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
        fast.cacheSharedMinify();
        const bootP = boot({ env: { PORT: String(port), ALLOWED_ORIGINS: `http://127.0.0.1:${port}`, CHAT_CALLS: '1' } });
        const started = await fast.bootWithBrowser(browserP, bootP, async (browser) => {
            const page = await fast.openPage(browser, null, { width: 1280, height: 900 });
            return { page, warm: await fast.warmPage(page) };
        });
        browser = started.browser; page = started.page; warm = started.warm; h = started.booted;
        await warm.ready;
        await warm.close(); warm = null;
        process.env.TURN_URL = 'turn:127.0.0.1:3478';
        process.env.TURN_USERNAME = 'test';
        process.env.TURN_CREDENTIAL = 'test';

        const ann = h.addUser(`dbl${Date.now() % 100000}`, { subject: ids.newId('user') });
        await h.ctx.upsertUser(h.live.users.get(ann.id));
        h.netModules.subjects.add(ann.subject_id);
        await h.ctx.sync();
        const servers = require('../server/rooms/servers');
        const made = await servers.create(h.live.users.get(ann.id), { name: `Double Click Club ${Date.now() % 100000}` });

        await page.send('Network.setCookie', { name: 'ov_token', value: ann.token, url: h.base });
        await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
            const probe = window.voiceProbe = { sockets: 0, tracks: [] };
            const WS = window.WebSocket;
            window.WebSocket = class extends WS {
                constructor(url, ...args) { super(url, ...args); if (new URL(url, location.href).pathname === '/ws/call') probe.sockets++; }
            };
            const media = navigator.mediaDevices, acquire = media.getUserMedia.bind(media);
            media.getUserMedia = async (opts) => { const s = await acquire(opts); probe.tracks.push(...s.getTracks()); return s; };
        })()` });
        assert.ok(await page.goto(`${h.base}/s/${made.slug}/general`));
        const wait = async (expr, label) => {
            if (!await fast.waitFor(page, expr, { timeout: 8500 })) {
                assert.fail(label + ': ' + JSON.stringify(await page.evaluate('({status: document.getElementById("oc-call-status")?.textContent, sockets: voiceProbe.sockets, strip: document.getElementById("oc-call-strip")?.hidden})')));
            }
        };
        await wait("!!document.querySelector('#oc-call-strip .oc-call')", 'strip ready');
        const status = (s) => `document.getElementById('oc-call-status').textContent === ${JSON.stringify(s)}`;
        // A real double click on the voice bar's button: press/release with clickCount 1, then 2.
        async function doubleClick(label) {
            const xy = await page.evaluate(`(() => {
                const el = [...document.querySelectorAll('.oc-side [data-oc-voice-join]')].find((x) => x.getAttribute('aria-label') === ${JSON.stringify(label)});
                if (!el) return null;
                el.scrollIntoView({ block: 'center' });
                const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2, hit = document.elementFromPoint(x, y);
                return hit === el || el.contains(hit) ? { x, y } : null;
            })()`);
            assert.ok(xy, `physical hit: ${label}`);
            for (const clickCount of [1, 2]) {
                await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...xy, button: 'left', clickCount });
                await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...xy, button: 'left', clickCount });
            }
        }

        await doubleClick('Join Lounge');
        await wait(`${status('You are in the call.')} && !document.getElementById('oc-call-strip').hidden`, 'a double click on Join joins');
        await new Promise((r) => setTimeout(r, 400));
        assert.ok(await page.evaluate(status('You are in the call.')), 'still in the call after the double click');
        assert.strictEqual(await page.evaluate('voiceProbe.sockets'), 1, 'one call socket for one double click');

        await doubleClick('Leave Lounge');
        await wait("document.getElementById('oc-call-strip').hidden && voiceProbe.tracks.every((t) => t.readyState === 'ended')", 'a double click on Leave leaves');
        await new Promise((r) => setTimeout(r, 400));
        assert.ok(await page.evaluate("document.getElementById('oc-call-strip').hidden"), 'the call stays left');
        assert.strictEqual(await page.evaluate('voiceProbe.sockets'), 1, 'a double click on Leave opens no new call');
        assert.ok(await page.evaluate('voiceProbe.tracks.every((t) => t.readyState === "ended")'), 'the microphone stays off');

        // A single click still toggles both ways, and the keyboard (detail 0) still works.
        await page.evaluate(`[...document.querySelectorAll('.oc-voice-bar [data-oc-voice-join]')][0].click()`);
        await wait(status('You are in the call.'), 'a plain click joins');
        await page.evaluate(`[...document.querySelectorAll('.oc-voice-bar [data-oc-voice-join]')][0].click()`);
        await wait("document.getElementById('oc-call-strip').hidden", 'a plain click leaves');
    } finally {
        delete process.env.TURN_URL; delete process.env.TURN_USERNAME; delete process.env.TURN_CREDENTIAL;
        try { if (warm) await warm.close(); } catch { /* */ }
        try { if (page) await page.close().catch(() => {}); } catch { /* */ }
        try { if (browser) await browser.close(); } catch { /* */ }
        try { if (h) await h.close(); } catch { /* */ }
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
    }
    console.log('voice-join-double-click: passed');
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
