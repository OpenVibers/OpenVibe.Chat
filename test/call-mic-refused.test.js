'use strict';
/**
 * A speaker who refuses the microphone (CHAT-UX-02): the call still joins through the TURN-only ICE lookup, the page
 * says so, and everyone else in the call sees that person muted. A 1:1 call seats its people unmuted, so without the
 * client saying so the other person saw a live speaker with no microphone at all. A server's voice channel (a room's
 * call, where a browser's socket starts as a listener and signs in) shows the same.
 *
 * Signed-in, on a 1:1 call page (the callee answering a real ring) and on a server's voice channel, cold then warm,
 * beside a real /ws/call socket for the other person; Leave in both orders (this person first, then the other person
 * first), and each left call leaves no tile, no track and no seat behind. 390 and 1280 px, Paper and Vibe, keyboard only.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const b = require('openvibe-shared/browser-harness');
const { ids } = require('openvibe-contracts');
const { boot } = require('./helpers');
const fast = require('./helpers/browser');

if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) {
    console.log('call-mic-refused: skipped (no Chrome)');
    process.exit(0);
}

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-call-mic-refused-'));
    let browser = null, page = null, warm = null, h = null, other = null;
    try {
        const port = await fast.freePort();
        const browserP = b.launch({ tmpDir: tmp, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
        fast.cacheSharedMinify();
        const bootP = boot({ env: { PORT: String(port), ALLOWED_ORIGINS: `http://127.0.0.1:${port}`, CHAT_CALLS: '1', CALL_RING_TIMEOUT_MS: '60000' } });
        const started = await fast.bootWithBrowser(browserP, bootP, async (browser) => {
            const page = await fast.openPage(browser, null, { width: 390, height: 844 });
            return { page, warm: await fast.warmPage(page) };
        });
        browser = started.browser; page = started.page; warm = started.warm; h = started.booted;
        await warm.ready;
        await warm.close(); warm = null;

        process.env.TURN_URL = 'turn:127.0.0.1:3478';
        process.env.TURN_USERNAME = 'test';
        process.env.TURN_CREDENTIAL = 'test';

        const tag = Date.now() % 100000;
        const person = (name) => h.addUser(`${name}${tag}`, { subject: ids.newId('user') });
        const ann = person('micown'), bea = person('micbea');
        for (const u of [ann, bea]) {
            await h.ctx.upsertUser(h.live.users.get(u.id));
            h.netModules.subjects.add(u.subject_id);
        }
        await h.ctx.sync();
        const servers = require('../server/rooms/servers');
        const callServer = require('../server/calls/call-server');
        const { slug } = await servers.create(h.live.users.get(ann.id), { name: `Mic Club ${tag}` });
        await servers.join(await servers.bySlug(slug), h.live.users.get(bea.id));
        const conv = await require('../server/chat/dm').getOrCreateDirect(ann.id, bea.id);
        const themes = require('openvibe-shared/builtin-themes').BUILTIN_THEMES;

        // The other person: a real /ws/call socket that records what it is told about everyone else.
        function otherSocket(channel) {
            return new Promise((resolve, reject) => {
                const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/call?channelId=${encodeURIComponent(channel)}`, {
                    headers: { origin: h.base, authorization: `Bearer ${ann.token}`, 'cf-connecting-ip': '203.0.113.41' },
                });
                ws.seen = new Map();   // peerId → { muted, left }
                ws.closed = new Promise((r) => ws.on('close', () => r(true)));
                ws.on('message', (d) => {
                    let m; try { m = JSON.parse(String(d)); } catch { return; }
                    if (m.type === 'welcome') resolve(ws);
                    else if (m.type === 'peer-joined') ws.seen.set(m.peerId, { muted: !!m.muted, left: false });
                    else if (m.type === 'peer-muted' && ws.seen.has(m.peerId)) ws.seen.get(m.peerId).muted = !!m.muted;
                    else if (m.type === 'peer-left' && ws.seen.has(m.peerId)) ws.seen.get(m.peerId).left = true;
                    else if (m.type === 'error') reject(new Error(m.message));
                });
                ws.on('error', reject);
                ws.on('unexpected-response', (req, res) => reject(new Error(`upgrade refused ${res.statusCode}`)));
            });
        }
        const beaPeer = (channel) => {
            for (const [pid, info] of callServer.rooms.get(channel) || []) if (info.user && info.user.id === bea.id) return pid;
            return null;
        };
        const until = async (fn, label) => {
            const end = Date.now() + 8500;
            while (Date.now() < end) { if (fn()) return; await new Promise((r) => setTimeout(r, 50)); }
            assert.fail(label);
        };
        async function wait(expr, label) {
            if (!await fast.waitFor(page, expr, { timeout: 8500 })) {
                assert.fail(`${label}: ${JSON.stringify(await page.evaluate('({status:document.getElementById("oc-call-status")?.textContent,focus:document.activeElement?.id,mic:window.micProbe})'))}`);
            }
        }
        async function press(id) {
            await page.evaluate(`document.getElementById(${JSON.stringify(id)}).focus()`);
            assert.strictEqual(await page.evaluate('document.activeElement && document.activeElement.id'), id, `${id} takes focus before the key`);
            await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', text: ' ', windowsVirtualKeyCode: 32 });
            await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
        }
        const refusedText = 'No microphone: you will listen until you allow it and join again.';
        const status = (s) => `document.getElementById('oc-call-status').textContent === ${JSON.stringify(s)}`;
        const tiles = (n) => `document.querySelectorAll('#oc-call-people .oc-tile').length === ${n}`;

        // Join with the microphone refused: the page says so, Leave has the focus, Mute is not offered, and the other
        // person sees this one muted, never a live speaker.
        async function joinRefused(label, channel) {
            const asked = await page.evaluate('micProbe.asked');
            await press('oc-call-join');
            await wait(`${status(refusedText)} && !document.getElementById('oc-call-leave').hidden && ${tiles(2)}`, `${label}: refused microphone joins as a listener`);
            assert.strictEqual(await page.evaluate('micProbe.asked'), asked + 1, `${label}: the microphone was asked for once`);
            await wait("document.activeElement === document.getElementById('oc-call-leave')", `${label}: focus on Leave`);
            assert.ok(await page.evaluate("(() => { const r = document.activeElement.getBoundingClientRect(); return r.width >= 44 && r.height >= 44; })()"), `${label}: Leave is a 44 px target`);
            assert.ok(await page.evaluate("document.getElementById('oc-call-mute').hidden"), `${label}: no Mute without a microphone`);
            assert.ok(await page.evaluate("[...document.querySelectorAll('#oc-call-people .oc-tile.is-me .oc-tile-state')].some((n) => n.textContent === '(muted)')"), `${label}: own tile says muted`);
            const peer = beaPeer(channel);
            assert.ok(peer, `${label}: seated in the call`);
            await until(() => other.seen.has(peer) && other.seen.get(peer).muted === true, `${label}: the other person sees this one muted (${JSON.stringify(other.seen.get(peer) || null)})`);
            assert.strictEqual(callServer.rooms.get(channel).get(peer).muted, true, `${label}: the server holds this person muted`);
            const wide = await page.evaluate('[document.documentElement.scrollWidth, document.documentElement.clientWidth]');
            assert.ok(wide[0] <= wide[1], `${label}: no sideways scroll ${JSON.stringify(wide)}`);
            return peer;
        }
        async function leftClean(label, channel) {
            await wait(`${status('You left the call.')} && document.activeElement === document.getElementById('oc-call-join')`, `${label}: left, focus back on Join`);
            await until(() => !beaPeer(channel), `${label}: no seat left behind`);
            assert.ok(await page.evaluate("!document.querySelector('#oc-call-people .oc-tile')"), `${label}: no tile left behind`);
        }

        async function shown(label, theme) {
            await wait("!!document.getElementById('oc-call-join') && !document.getElementById('oc-call-join').hidden", `${label}: Join shown`);
            assert.strictEqual(await page.evaluate('document.documentElement.getAttribute("data-theme")'), theme);
        }
        // Cold: this person leaves first, and the other person is told and keeps the call. Warm (the same page): the
        // other person leaves first; this one stays, still muted, then leaves.
        async function bothOrders(at, channel) {
            const first = await joinRefused(`${at} cold`, channel);
            await press('oc-call-leave');
            await leftClean(`${at} cold, this person leaves first`, channel);
            await until(() => other.seen.get(first).left, `${at}: the other person is told this one left`);
            assert.strictEqual(other.readyState, WebSocket.OPEN, `${at}: the other person stays in the call`);

            const second = await joinRefused(`${at} warm`, channel);
            assert.notStrictEqual(second, first, `${at}: a fresh seat on the warm join`);
            other.close(); await other.closed; other = null;
            await wait(`${tiles(1)} && ${status(refusedText)} && !document.getElementById('oc-call-leave').hidden`, `${at}: the other person's tile goes, the call stays`);
            assert.strictEqual(callServer.rooms.get(channel).get(second).muted, true, `${at}: still muted after the other person left`);
            await press('oc-call-leave');
            await leftClean(`${at} warm, the other person leaves first`, channel);
        }

        await page.send('Network.setCookie', { name: 'ov_token', value: bea.token, url: h.base });
        for (const [width, theme] of [[390, 'paper'], [390, 'vibe'], [1280, 'paper'], [1280, 'vibe']]) {
            await page.setViewport(width, 844);
            const cfg = JSON.stringify(themes.find((t) => t.id === theme));
            const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
                const theme=${cfg};
                localStorage.setItem('ov_theme',JSON.stringify({id:theme.id,variables:theme.variables,at:Date.now()}));
                localStorage.setItem('ov_display',JSON.stringify({seasonal:'off',scheme:'manual',motion:'off',at:Date.now()}));
                const probe=window.micProbe={asked:0,tracks:0};
                const media=navigator.mediaDevices, acquire=media.getUserMedia.bind(media);
                media.getUserMedia=async (opts)=>{
                    if(opts&&opts.audio){probe.asked++;throw new DOMException('Synthetic microphone refused','NotAllowedError');}
                    const s=await acquire(opts);probe.tracks+=s.getTracks().length;return s;
                };
            })()` });
            // The 1:1 call: ann rings bea from their conversation, joins, and bea answers on the call page.
            const rang = await fetch(`${h.base}/messages/${conv}/call`, { method: 'POST', redirect: 'manual', headers: { cookie: `ov_token=${ann.token}`, 'content-type': 'application/x-www-form-urlencoded' }, body: '' });
            const loc = rang.headers.get('location') || '';
            assert.ok(rang.status === 303 && /^\/call\/user-/.test(loc), `the ring opens a call page (${rang.status} ${loc})`);
            const direct = decodeURIComponent(/^\/call\/([^?]+)/.exec(loc)[1]);
            other = await otherSocket(direct);
            assert.ok(await page.goto(`${h.base}/call/${encodeURIComponent(direct)}`));
            await shown(`${width} ${theme}`, theme);
            assert.strictEqual(await page.evaluate('window.__OV_PAGE.chat.call.channel'), direct);
            await bothOrders(`${width} ${theme} 1:1`, direct);

            // A server's voice channel: a room's call.
            assert.ok(await page.goto(`${h.base}/s/${slug}/lounge`));
            await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
            await shown(`${width} ${theme}`, theme);
            const lounge = await page.evaluate('window.__OV_PAGE.chat.call.channel');
            other = await otherSocket(lounge);
            await bothOrders(`${width} ${theme} voice channel`, lounge);
            const at = `${width} ${theme}`;

            assert.strictEqual(await page.evaluate('micProbe.tracks'), 0, `${at}: no microphone or camera was opened`);
            console.log(`call-mic-refused: ${at}, 1:1 call and voice channel, cold and warm, Leave in both orders, the other person sees muted`);
        }
    } finally {
        delete process.env.TURN_URL; delete process.env.TURN_USERNAME; delete process.env.TURN_CREDENTIAL;
        try { if (other) other.terminate(); } catch { /* */ }
        try { if (warm) await warm.close(); } catch { /* */ }
        try { if (page) await page.close().catch(() => {}); } catch { /* */ }
        try { if (browser) await browser.close(); } catch { /* */ }
        try { if (h) await h.close(); } catch { /* */ }
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
    }
    console.log('call-mic-refused: passed');
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
