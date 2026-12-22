'use strict';
/**
 * A call's own page (a server's voice channel, a call room, a 1:1 call): Join and Leave hide themselves once
 * pressed, so the keyboard must land on the control that takes their place, never on the page (CHAT-UX-02).
 * Signed-in member, cold then warm, through the real /ws/call welcome and the TURN-only ICE lookup; a join
 * with no relay keeps focus on Join beside the visible refusal. 390 and 1280 px, Paper and Vibe.
 *
 * The focused control is on screen and not under anything (the tiles of a full call push Leave below the fold at
 * 390 px), in a call alone and in one with four others (real /ws/call sockets). When the other end ends the call,
 * kicks this person or another tab replaces this one while the focus is on Full screen, Devices or the devices
 * sheet (all hidden with the call bar), the focus comes back to Join; focus in the composer stays there.
 * People arriving and leaving while the focus is on Leave or Mute keep it on screen (early and late arrivals, departures);
 * a scroll the person made, and the composer's focus, are left alone.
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
    console.log('call-page-focus: skipped (no Chrome)');
    process.exit(0);
}

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-call-page-focus-'));
    let browser = null, page = null, warm = null, h = null;
    const remotes = new Map();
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

        const tag = Date.now() % 100000;
        const person = (name) => h.addUser(`${name}${tag}`, { subject: ids.newId('user') });
        const ann = person('focus'), bea = person('bea'), cat = person('cat'), dan = person('dan'), eve = person('eve');
        for (const u of [ann, bea, cat, dan, eve]) {
            await h.ctx.upsertUser(h.live.users.get(u.id));
            h.netModules.subjects.add(u.subject_id);
        }
        await h.ctx.sync();
        const servers = require('../server/rooms/servers');
        const callServer = require('../server/calls/call-server');
        const { slug } = await servers.create(h.live.users.get(ann.id), { name: `Focus Club ${tag}` });
        const server = await servers.bySlug(slug);
        for (const u of [bea, cat, dan, eve]) await servers.join(server, h.live.users.get(u.id));
        const themes = require('openvibe-shared/builtin-themes').BUILTIN_THEMES;

        // The others in the call: real /ws/call sockets (the owner, who can end the call and kick, and three members).
        function callSocket(user, channel, ip) {
            return new Promise((resolve, reject) => {
                const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/call?channelId=${encodeURIComponent(channel)}`, {
                    headers: { origin: h.base, authorization: `Bearer ${user.token}`, 'cf-connecting-ip': ip },
                });
                ws.closed = new Promise((r) => ws.on('close', () => r(true)));
                ws.on('message', (d) => {
                    let m; try { m = JSON.parse(String(d)); } catch { return; }
                    if (m.type === 'welcome') resolve(ws);
                    else if (m.type === 'error') reject(new Error(`${user.username}: ${m.message}`));
                });
                ws.on('error', reject);
                ws.on('unexpected-response', (req, res) => reject(new Error(`upgrade refused ${res.statusCode}`)));
            });
        }
        async function populate(channel) {
            for (const [u, ip] of [[ann, '203.0.113.31'], [cat, '203.0.113.32'], [dan, '203.0.113.33'], [eve, '203.0.113.34']]) {
                const ws = remotes.get(u.id);
                if (ws && ws.readyState === WebSocket.OPEN) continue;
                remotes.set(u.id, await callSocket(u, channel, ip));
            }
        }
        async function arrive(user, channel) {
            const ip = { [ann.id]: '203.0.113.31', [cat.id]: '203.0.113.32', [dan.id]: '203.0.113.33', [eve.id]: '203.0.113.34' }[user.id];
            remotes.set(user.id, await callSocket(user, channel, ip));
        }
        async function depart(user) {
            const ws = remotes.get(user.id);
            remotes.delete(user.id);
            if (ws) { ws.close(); await ws.closed; }
        }
        async function emptyRemotes() {
            for (const u of [ann, cat, dan, eve]) await depart(u);
        }
        const beaPeer = (channel) => {
            for (const [pid, info] of callServer.rooms.get(channel) || []) if (info.user && info.user.id === bea.id) return pid;
            return null;
        };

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
        const tilesAre = (n) => wait(`document.querySelectorAll('#oc-call-people .oc-tile').length === ${n}`, `${n} tiles`);
        const status = (s) => `document.getElementById('oc-call-status').textContent === ${JSON.stringify(s)}`;
        const settled = () => page.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
        // On screen, inside the window, and the topmost thing at its centre (not under the composer or the tiles).
        async function onScreen(id, label) {
            const seen = await page.evaluate(`(() => {
                const n = document.getElementById(${JSON.stringify(id)});
                const r = n.getBoundingClientRect();
                if (!r.width || !r.height || r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth) return 'off screen ' + JSON.stringify({ top: r.top, bottom: r.bottom, h: innerHeight });
                const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                return hit === n || n.contains(hit) ? 'ok' : 'covered by ' + (hit ? hit.id || hit.className || hit.tagName : 'nothing');
            })()`);
            assert.strictEqual(seen, 'ok', `${label}: the focused ${id} is visible`);
        }
        async function joinCall(label) {
            await press('oc-call-join');
            await wait(`${status('You are in the call.')} && !document.getElementById('oc-call-leave').hidden`, `${label} join settles`);
            await wait("document.activeElement === document.getElementById('oc-call-leave')", `${label} join hands focus to Leave`);
            assert.ok(await page.evaluate("(() => { const r = document.activeElement.getBoundingClientRect(); return r.width >= 44 && r.height >= 44 && getComputedStyle(document.activeElement).outlineStyle !== 'none'; })()"), 'focused Leave is a visible 44 px target');
            await onScreen('oc-call-leave', label);
        }
        async function backOnJoin(label) {
            await wait("document.activeElement === document.getElementById('oc-call-join') && !document.getElementById('oc-call-join').disabled", `${label}: focus back on Join`);
            await onScreen('oc-call-join', label);
        }
        // Focus on Full screen (pressed: the stage fills the screen), on Devices, or in the devices sheet.
        async function focusOn(source) {
            if (source === 'full') {
                await press('oc-call-full');
                await wait("/\\bis-full\\b/.test(document.getElementById('oc-call').className)", 'the stage fills the screen');
            } else if (source === 'devices') {
                await page.evaluate("document.getElementById('oc-call-devices-btn').focus()");
            } else {
                await press('oc-call-devices-btn');
                await wait("!!document.querySelector('#oc-call-devices:not([hidden]) .oc-sheet-close')", 'the devices sheet opens');
                await page.evaluate("document.querySelector('#oc-call-devices .oc-sheet-close').focus()");
            }
            await wait(`document.activeElement === ${source === 'full' ? "document.getElementById('oc-call-full')" : source === 'devices' ? "document.getElementById('oc-call-devices-btn')" : "document.querySelector('#oc-call-devices .oc-sheet-close')"}`, `focus on ${source}`);
        }
        // The other end: the owner ends the call or kicks this person, or this person's other tab takes the seat.
        async function remote(cause, channel) {
            if (cause === 'end') {
                remotes.get(ann.id).send(JSON.stringify({ type: 'end-call' }));
                await wait(status('The call ended.'), 'the call ended');
                await Promise.all([...remotes.values()].map((ws) => ws.closed));
            } else if (cause === 'kick') {
                const target = beaPeer(channel);
                assert.ok(target, 'this person is in the call');
                remotes.get(ann.id).send(JSON.stringify({ type: 'kick', targetPeerId: target }));
                await wait(status('You were removed from the call.'), 'kicked');
                callServer.kickCooldown.clear();
            } else {
                const other = await callSocket(bea, channel, '203.0.113.35');
                await wait(status('You joined this call from another tab.'), 'replaced');
                other.close(); await other.closed;
            }
        }

        await page.send('Network.setCookie', { name: 'ov_token', value: bea.token, url: h.base });
        const sources = ['full', 'devices', 'sheet'], causes = ['end', 'kick', 'replaced'];
        let round = 0;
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

            const channel = await page.evaluate('window.__OV_PAGE.chat.call.channel');
            const at = `${width} ${theme}`;

            turn(true);
            for (const pass of ['cold', 'warm']) {
                await joinCall(`${at} ${pass}`);
                await press('oc-call-leave');
                await wait(status('You left the call.'), `${pass} leave settles`);
                await backOnJoin(`${at} ${pass} leave`);
            }
            turn(false);
            await press('oc-call-join');
            await wait("document.getElementById('oc-call-status').textContent.includes('relay is not reachable')", 'no TURN refusal shown');
            await backOnJoin(`${at} no-TURN refusal`);
            turn(true);

            // People come and go while the focus sits on a control: Leave (just handed focus by Join), then Mute.
            await emptyRemotes();
            await joinCall(`${at} alone`);
            await tilesAre(1);
            const others = [ann, cat, dan, eve];
            for (let i = 0; i < others.length; i++) {
                await arrive(others[i], channel);
                await tilesAre(i + 2);
                await settled();
                assert.strictEqual(await focused(), 'oc-call-leave', `${at}: arrival ${i + 1} keeps the focus on Leave`);
                await onScreen('oc-call-leave', `${at} arrival ${i + 1} of 4`);
            }
            for (let i = others.length - 1; i >= 0; i--) {
                await depart(others[i]);
                await tilesAre(i + 1);
                await settled();
                assert.strictEqual(await focused(), 'oc-call-leave', `${at}: departure keeps the focus on Leave`);
                await onScreen('oc-call-leave', `${at} departure to ${i + 1} in`);
            }
            await page.evaluate("document.getElementById('oc-call-mute').focus()");
            for (let i = 0; i < others.length; i++) {
                await arrive(others[i], channel);
                await tilesAre(i + 2);
                await settled();
                assert.strictEqual(await focused(), 'oc-call-mute', `${at}: arrival keeps the focus on Mute`);
                await onScreen('oc-call-mute', `${at} Mute, arrival ${i + 1} of 4`);
            }
            // A deliberate scroll away from the focused control is kept: people leaving and arriving do not pull it back.
            await page.evaluate('window.scrollTo(0, 0)');
            await settled();
            const parked = await page.evaluate('window.scrollY');
            await depart(eve); await tilesAre(4);
            await arrive(eve, channel); await tilesAre(5);
            await settled();
            assert.strictEqual(await page.evaluate('window.scrollY'), parked, `${at}: a scroll the person made stays`);
            assert.strictEqual(await focused(), 'oc-call-mute', `${at}: the focus stays on Mute`);
            // The composer keeps its focus, and the page where it was, while the tiles change.
            await page.evaluate("document.getElementById('oc-input').focus()");
            await settled();
            const typing = await page.evaluate('window.scrollY');
            await depart(cat); await tilesAre(4);
            await arrive(cat, channel); await tilesAre(5);
            await settled();
            assert.strictEqual(await focused(), 'oc-input', `${at}: the composer keeps its focus as people come and go`);
            assert.strictEqual(await page.evaluate('window.scrollY'), typing, `${at}: the page stays where the composer put it`);
            await press('oc-call-leave');
            await wait(status('You left the call.'), 'alone/arrivals leave settles');
            await backOnJoin(`${at} after arrivals`);

            // A full call: five tiles above the control bar.
            await populate(channel);
            await joinCall(`${at} populated`);
            assert.strictEqual(await page.evaluate("document.querySelectorAll('#oc-call-people .oc-tile').length"), 5, 'five tiles');
            await press('oc-call-leave');
            await wait(status('You left the call.'), 'populated leave settles');
            await backOnJoin(`${at} populated leave`);

            // The other end takes the call away while the focus is on a control that hides with the call bar.
            for (let i = 0; i < sources.length; i++) {
                const source = sources[i], cause = causes[(i + round) % causes.length];
                await populate(channel);
                await joinCall(`${at} ${source}/${cause}`);
                await focusOn(source);
                await remote(cause, channel);
                await backOnJoin(`${at} ${cause} from ${source}`);
                await wait("!/\\bis-full\\b/.test(document.getElementById('oc-call').className) && !document.fullscreenElement", 'the stage left full screen');
            }

            // The composer keeps its focus: Escape closing the devices sheet, then the other end ending the call.
            const cause = causes[round % causes.length];
            await populate(channel);
            await joinCall(`${at} composer`);
            await press('oc-call-devices-btn');
            await wait("!!document.querySelector('#oc-call-devices:not([hidden]) .oc-sheet-close')", 'the devices sheet opens');
            await page.evaluate("document.getElementById('oc-input').focus()");
            await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
            await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
            await wait("document.getElementById('oc-call-devices').hidden", 'Escape closes the sheet');
            await settled();
            assert.strictEqual(await focused(), 'oc-input', 'Escape for the sheet leaves the composer focused');
            await press('oc-call-devices-btn');
            await wait("!!document.querySelector('#oc-call-devices:not([hidden]) .oc-sheet-close')", 'the devices sheet opens again');
            await page.evaluate("document.getElementById('oc-input').focus()");
            await remote(cause, channel);
            await settled();
            assert.strictEqual(await focused(), 'oc-input', `${at} ${cause}: the composer keeps its focus`);

            assert.ok(await page.evaluate('document.documentElement.scrollWidth === innerWidth'), 'no sideways scroll');
            round++;
            console.log(`call-page-focus: ${at}, sparse and populated Join→Leave→Join, no-TURN refusal, remote ${causes.join('/')} from ${sources.join('/')}, composer kept`);
        }
    } finally {
        for (const ws of remotes.values()) { try { ws.terminate(); } catch { /* */ } }
        try { if (warm) await warm.close(); } catch { /* */ }
        try { if (page) await page.close().catch(() => {}); } catch { /* */ }
        try { if (browser) await browser.close(); } catch { /* */ }
        try { if (h) await h.close(); } catch { /* */ }
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
    }
    console.log('call-page-focus: passed');
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
