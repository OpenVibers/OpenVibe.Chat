'use strict';
/**
 * A call's own page after a refused join (CHAT-UX-02): a signed-in member on a private server's voice channel is
 * force-muted, has the camera turned off by the owner and is removed; joining again inside the minute is refused.
 * Once the minute is over, the next join starts clean: Mute works, the camera turns on, the server and the other
 * person see an unmuted speaker, and Leave leaves nothing behind. Then a join with no TURN relay is refused without
 * a call socket, and the join after it (relay back) has a working camera and Leave and none of the refusal left.
 * Real /ws/call (the owner is a real socket), the TURN-only ICE lookup, fake media; 390 and 1280 px, Paper and Vibe.
 * On main the join after the refusal kept the old call's forced mute and camera-off: Mute stuck on "Unmute", the
 * camera button disabled, though the server had seated a free speaker.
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
    console.log('call-rejoin-clean: skipped (no Chrome)');
    process.exit(0);
}

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-call-rejoin-'));
    let browser = null, page = null, warm = null, h = null, owner = null;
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
        const ann = person('focus'), bea = person('bea');
        for (const u of [ann, bea]) {
            await h.ctx.upsertUser(h.live.users.get(u.id));
            h.netModules.subjects.add(u.subject_id);
        }
        await h.ctx.sync();
        const servers = require('../server/rooms/servers');
        const callServer = require('../server/calls/call-server');
        // A private server: its call admits no one signed out, so this person is a speaker from the welcome on (no
        // listener step in between that would reset the page's state by chance).
        const { slug } = await servers.create(h.live.users.get(ann.id), { name: `Rejoin Club ${tag}`, visibility: 'private' });
        const invite = await servers.createInvite(await servers.bySlug(slug), h.live.users.get(ann.id), { max_uses: 1 });
        await servers.join(await servers.bySlug(slug), h.live.users.get(bea.id), { invite: invite.code });
        const themes = require('openvibe-shared/builtin-themes').BUILTIN_THEMES;

        const turn = (on) => {
            for (const [k, v] of [['TURN_URL', 'turn:127.0.0.1:3478'], ['TURN_USERNAME', 'test'], ['TURN_CREDENTIAL', 'test']]) {
                if (on) process.env[k] = v; else delete process.env[k];
            }
        };
        // The owner: a real /ws/call socket that moderates, and records what it is told about this person.
        function ownerSocket(channel) {
            return new Promise((resolve, reject) => {
                const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/call?channelId=${encodeURIComponent(channel)}`, {
                    headers: { origin: h.base, authorization: `Bearer ${ann.token}`, 'cf-connecting-ip': '203.0.113.41' },
                });
                ws.seen = [];
                ws.on('message', (d) => {
                    let m; try { m = JSON.parse(String(d)); } catch { return; }
                    ws.seen.push(m);
                    if (m.type === 'welcome') resolve(ws);
                    else if (m.type === 'error') reject(new Error(m.message));
                });
                ws.on('error', reject);
            });
        }
        const beaSeat = (channel) => {
            for (const [pid, info] of callServer.rooms.get(channel) || []) if (info.user && info.user.id === bea.id) return { pid, info };
            return null;
        };
        async function until(fn, label) {
            const end = Date.now() + 8500;
            while (Date.now() < end) { if (await fn()) return; await new Promise((r) => setTimeout(r, 50)); }
            assert.fail(label);
        }
        const snapshot = () => page.evaluate(`(() => {
            const g = (id) => document.getElementById(id);
            const btn = (id) => g(id) ? { hidden: g(id).hidden, disabled: g(id).disabled, text: g(id).textContent, pressed: g(id).getAttribute('aria-pressed') } : null;
            return { status: g('oc-call-status').textContent, focus: document.activeElement && (document.activeElement.id || document.activeElement.tagName),
                join: btn('oc-call-join'), mute: btn('oc-call-mute'), cam: btn('oc-call-cam'), leave: btn('oc-call-leave'),
                tiles: document.querySelectorAll('#oc-call-people .oc-tile').length, sockets: callProbe.sockets };
        })()`);
        async function wait(expr, label) {
            if (!await fast.waitFor(page, expr, { timeout: 8500 })) assert.fail(`${label}: ${JSON.stringify(await snapshot())}`);
        }
        async function press(id) {
            await page.evaluate(`document.getElementById(${JSON.stringify(id)}).focus()`);
            assert.strictEqual(await page.evaluate('document.activeElement && document.activeElement.id'), id, `${id} takes focus before the key`);
            await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', text: ' ', windowsVirtualKeyCode: 32 });
            await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
        }
        const status = (s) => `document.getElementById('oc-call-status').textContent === ${JSON.stringify(s)}`;
        const shown = (id) => `(!document.getElementById('${id}').hidden && document.getElementById('${id}').getClientRects().length > 0)`;
        const usable = (id) => `(${shown(id)} && !document.getElementById('${id}').disabled)`;

        // A join that works: Mute offered and free, the camera turns on for the server and the owner, two tiles, then
        // Leave stops every track and leaves no seat, tile or control bar.
        async function cleanCall(channel, label) {
            await press('oc-call-join');
            await wait(`${status('You are in the call.')} && ${usable('oc-call-leave')} && ${usable('oc-call-mute')} && ${usable('oc-call-cam')}`, `${label}: Mute, camera and Leave usable`);
            await wait("document.querySelectorAll('#oc-call-people .oc-tile').length === 2", `${label}: this person and the owner, no old tiles`);
            const mic = await page.evaluate(`(() => { const m = document.getElementById('oc-call-mute');
                return { text: m.textContent, pressed: m.getAttribute('aria-pressed'), state: document.querySelector('#oc-call-people .oc-tile.is-me .oc-tile-state').textContent }; })()`);
            assert.deepStrictEqual(mic, { text: 'Mute', pressed: 'false', state: '' }, `${label}: no mute carried over from the last call`);
            const sent = owner.seen.length;
            await press('oc-call-cam');
            await wait(`document.getElementById('oc-call-cam').getAttribute('aria-pressed') === 'true' && !!document.querySelector('#oc-call-people .oc-tile.is-me video')`, `${label}: the camera turns on`);
            await until(() => { const s = beaSeat(channel); return s && s.info.cameraOff === false; }, `${label}: the server sees the camera on`);
            const seat = beaSeat(channel).info;
            assert.deepStrictEqual({ muted: seat.muted, forceMuted: seat.forceMuted, forceCameraOff: seat.forceCameraOff }, { muted: false, forceMuted: false, forceCameraOff: false }, `${label}: the server seats an unmuted speaker`);
            await until(() => owner.seen.slice(sent).some((m) => m.type === 'peer-camera' && m.cameraOff === false), `${label}: the owner sees the camera on`);
            assert.ok(!owner.seen.slice(sent).some((m) => m.type === 'peer-muted' && m.muted === true), `${label}: the owner never sees a carried-over mute`);
            assert.ok(await page.evaluate(`[...document.querySelectorAll('.oc-call-bar button:not([hidden])')].every((n) => { const r = n.getBoundingClientRect(); return r.width >= 44 && r.height >= 44; })`), `${label}: 44 px controls`);
            assert.ok(await page.evaluate('document.documentElement.scrollWidth === innerWidth'), `${label}: no sideways scroll`);
            await press('oc-call-leave');
            await wait(`${status('You left the call.')} && ${usable('oc-call-join')} && document.activeElement === document.getElementById('oc-call-join')`, `${label}: Leave works and focus is back on Join`);
            await wait("document.querySelectorAll('#oc-call-people .oc-tile').length === 0 && document.querySelector('.oc-call-bar').hidden && callProbe.tracks.every((t) => t.readyState === 'ended')", `${label}: nothing left after Leave`);
            await until(() => !beaSeat(channel), `${label}: no seat left on the server`);
        }

        await page.send('Network.setCookie', { name: 'ov_token', value: bea.token, url: h.base });
        for (const [width, theme] of [[390, 'paper'], [390, 'vibe'], [1280, 'paper'], [1280, 'vibe']]) {
            const at = `${width} ${theme}`;
            await page.setViewport(width, 844);
            const cfg = JSON.stringify(themes.find((t) => t.id === theme));
            const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
                const theme=${cfg};
                localStorage.setItem('ov_theme',JSON.stringify({id:theme.id,variables:theme.variables,at:Date.now()}));
                localStorage.setItem('ov_display',JSON.stringify({seasonal:'off',scheme:'manual',motion:'off',at:Date.now()}));
                const probe=window.callProbe={sockets:0,tracks:[]};
                const WS=window.WebSocket;
                window.WebSocket=class extends WS{constructor(url,...a){super(url,...a);if(new URL(url,location.href).pathname==='/ws/call')probe.sockets++;}};
                const md=navigator.mediaDevices,real=md.getUserMedia.bind(md);
                md.getUserMedia=async (o)=>{const s=await real(o);probe.tracks.push(...s.getTracks());return s;};
            })()` });
            assert.ok(await page.goto(`${h.base}/s/${slug}/lounge`));
            await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
            await wait(`${usable('oc-call-join')}`, `${at}: Join shown`);
            assert.strictEqual(await page.evaluate('document.documentElement.getAttribute("data-theme")'), theme);
            const channel = await page.evaluate('window.__OV_PAGE.chat.call.channel');
            turn(true);
            owner = await ownerSocket(channel);

            // In the call, the owner mutes this person, turns their camera off, then removes them.
            await press('oc-call-join');
            await wait(`${status('You are in the call.')} && ${shown('oc-call-mute')} && ${shown('oc-call-cam')}`, `${at}: first join`);
            const { pid } = beaSeat(channel);
            owner.send(JSON.stringify({ type: 'force-mute', targetPeerId: pid, forceMuted: true }));
            owner.send(JSON.stringify({ type: 'force-camera-off', targetPeerId: pid, forceCameraOff: true }));
            await wait("document.getElementById('oc-call-mute').disabled && document.getElementById('oc-call-cam').disabled", `${at}: the owner's mute and camera-off reach the page`);
            owner.send(JSON.stringify({ type: 'kick', targetPeerId: pid }));
            await wait(status('You were removed from the call.'), `${at}: removed`);

            // Inside the minute: refused, and the page offers Join again with nothing of the call left.
            await press('oc-call-join');
            await wait(`${status('You were removed from this channel; try again in a minute')} && ${usable('oc-call-join')}`, `${at}: the join is refused`);
            assert.ok(await page.evaluate("document.getElementById('oc-call-leave').hidden && document.querySelector('.oc-call-bar').hidden && !document.querySelector('#oc-call-people .oc-tile')"), `${at}: a refusal shows no call controls or tiles`);
            assert.ok(!beaSeat(channel), `${at}: a refusal takes no seat`);

            // The minute passes: the next join is a new call, not the one the owner muted.
            for (const k of callServer.kickCooldown.keys()) callServer.kickCooldown.set(k, Date.now() - 1);
            await cleanCall(channel, `${at} after the refusal`);

            // No relay: refused before any call socket opens; the join after it (relay back) is clean too.
            turn(false);
            const before = await page.evaluate('callProbe.sockets');
            await press('oc-call-join');
            await wait(`document.getElementById('oc-call-status').textContent.includes('relay is not reachable') && ${usable('oc-call-join')}`, `${at}: no-TURN refusal`);
            assert.strictEqual(await page.evaluate('callProbe.sockets'), before, `${at}: no TURN opens no call socket`);
            turn(true);
            await cleanCall(channel, `${at} after no TURN`);
            assert.ok(!(await page.evaluate("document.getElementById('oc-call-status').textContent")).includes('relay'), `${at}: the relay refusal is gone`);

            owner.close(); owner = null;
            console.log(`call-rejoin-clean: ${at}, removed → refused → clean join, no TURN → clean join`);
        }
    } finally {
        try { if (owner) owner.terminate(); } catch { /* */ }
        try { if (warm) await warm.close(); } catch { /* */ }
        try { if (page) await page.close().catch(() => {}); } catch { /* */ }
        try { if (browser) await browser.close(); } catch { /* */ }
        try { if (h) await h.close(); } catch { /* */ }
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
    }
    console.log('call-rejoin-clean: passed');
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
