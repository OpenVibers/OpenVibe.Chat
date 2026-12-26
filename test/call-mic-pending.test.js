'use strict';
/**
 * A speaker whose microphone is not open is muted to everyone else (CHAT-UX-02), not only once the browser refuses it.
 * A 1:1 call seats its people unmuted, so the call page says "muted" as soon as it asks for the microphone:
 *  - the browser's microphone prompt is left unanswered (or the microphone never answers): the other person sees this one
 *    muted the whole time, then unmuted once the microphone opens; a microphone that opens after Leave says nothing;
 *  - the browser cannot open a microphone at all (no getUserMedia): muted, and the page says this person listens.
 * Signed-in, on a 1:1 call page (the callee answering a real ring), beside a real /ws/call socket for the other person.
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
    console.log('call-mic-pending: skipped (no Chrome)');
    process.exit(0);
}

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-call-mic-pending-'));
    let browser = null, page = null, warm = null, h = null, other = null;
    try {
        const port = await fast.freePort();
        const browserP = b.launch({ tmpDir: tmp, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
        fast.cacheSharedMinify();
        const bootP = boot({ env: { PORT: String(port), ALLOWED_ORIGINS: `http://127.0.0.1:${port}`, CHAT_CALLS: '1', CALL_RING_TIMEOUT_MS: '60000' } });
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

        const tag = Date.now() % 100000;
        const person = (name) => h.addUser(`${name}${tag}`, { subject: ids.newId('user') });
        const ann = person('pendann'), bea = person('pendbea');
        for (const u of [ann, bea]) {
            await h.ctx.upsertUser(h.live.users.get(u.id));
            h.netModules.subjects.add(u.subject_id);
        }
        await h.ctx.sync();
        const callServer = require('../server/calls/call-server');
        const conv = await require('../server/chat/dm').getOrCreateDirect(ann.id, bea.id);

        // The other person: a real /ws/call socket that records what it is told about everyone else.
        function otherSocket(channel) {
            return new Promise((resolve, reject) => {
                const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/call?channelId=${encodeURIComponent(channel)}`, {
                    headers: { origin: h.base, authorization: `Bearer ${ann.token}`, 'cf-connecting-ip': '203.0.113.42' },
                });
                ws.seen = new Map();   // peerId → { muted, left }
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
                assert.fail(`${label}: ${JSON.stringify(await page.evaluate('({status:document.getElementById("oc-call-status")?.textContent,mic:window.micProbe})'))}`);
            }
        }
        const status = (s) => `document.getElementById('oc-call-status').textContent === ${JSON.stringify(s)}`;
        const ownTileMuted = "[...document.querySelectorAll('#oc-call-people .oc-tile.is-me .oc-tile-state')].some((n) => n.textContent === '(muted)')";

        await page.send('Network.setCookie', { name: 'ov_token', value: bea.token, url: h.base });
        const rang = await fetch(`${h.base}/messages/${conv}/call`, { method: 'POST', redirect: 'manual', headers: { cookie: `ov_token=${ann.token}`, 'content-type': 'application/x-www-form-urlencoded' }, body: '' });
        const loc = rang.headers.get('location') || '';
        assert.ok(rang.status === 303 && /^\/call\/user-/.test(loc), `the ring opens a call page (${rang.status} ${loc})`);
        const direct = decodeURIComponent(/^\/call\/([^?]+)/.exec(loc)[1]);
        other = await otherSocket(direct);

        async function open(source) {
            const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', { source });
            assert.ok(await page.goto(`${h.base}/call/${encodeURIComponent(direct)}`));
            await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
            await wait("!!document.getElementById('oc-call-join') && !document.getElementById('oc-call-join').hidden", 'Join shown');
        }
        async function joined(label) {
            await page.evaluate("document.getElementById('oc-call-join').click()");
            await wait("!document.getElementById('oc-call-leave').hidden && document.querySelectorAll('#oc-call-people .oc-tile').length === 2", `${label}: in the call`);
            const peer = beaPeer(direct);
            assert.ok(peer, `${label}: seated in the call`);
            return peer;
        }
        async function leave(label) {
            await page.evaluate("document.getElementById('oc-call-leave').click()");
            await wait(status('You left the call.'), `${label}: left`);
            await until(() => !beaPeer(direct), `${label}: no seat left behind`);
        }

        // 1. The microphone prompt is never answered: muted to the other person while it waits, live once it opens.
        const held = `(() => {
            const probe = window.micProbe = { asked: 0, settled: false, stream: null };
            const media = navigator.mediaDevices, acquire = media.getUserMedia.bind(media);
            media.getUserMedia = (opts) => {
                if (!(opts && opts.audio)) return acquire(opts);
                probe.asked++;
                return new Promise((resolve) => {
                    probe.release = () => acquire(opts).then((s) => { probe.stream = s; probe.settled = true; resolve(s); });
                });
            };
        })()`;
        await open(held);
        let peer = await joined('prompt unanswered');
        assert.strictEqual(await page.evaluate('micProbe.asked'), 1, 'prompt unanswered: the microphone was asked for');
        await until(() => other.seen.get(peer) && other.seen.get(peer).muted === true, `prompt unanswered: the other person sees this one muted (${JSON.stringify(other.seen.get(peer) || null)})`);
        assert.strictEqual(callServer.rooms.get(direct).get(peer).muted, true, 'prompt unanswered: the server holds this person muted');
        assert.ok(await page.evaluate(ownTileMuted), 'prompt unanswered: own tile says muted');
        await page.evaluate('micProbe.release()');
        await wait('micProbe.settled && !document.getElementById("oc-call-mute").hidden', 'microphone opened: Mute offered');
        await until(() => other.seen.get(peer).muted === false, `microphone opened: the other person sees this one live (${JSON.stringify(other.seen.get(peer))})`);
        assert.strictEqual(callServer.rooms.get(direct).get(peer).muted, false, 'microphone opened: the server holds this person unmuted');
        await leave('microphone opened');
        assert.ok(other.seen.get(peer).left, 'microphone opened: the other person is told this one left');

        // The prompt answered only after Leave: the late microphone is stopped and nothing is said for the old seat.
        await open(held);
        peer = await joined('answered after Leave');
        await until(() => other.seen.get(peer) && other.seen.get(peer).muted === true, 'answered after Leave: muted while it waits');
        await leave('answered after Leave');
        await page.evaluate('micProbe.release()');
        await wait('micProbe.settled', 'answered after Leave: the late microphone arrived');
        await wait("micProbe.stream.getTracks().every((t) => t.readyState === 'ended')", 'answered after Leave: the late microphone is stopped');
        assert.ok(!beaPeer(direct), 'answered after Leave: no seat comes back');
        assert.strictEqual(other.seen.get(peer).muted, true, 'answered after Leave: the old seat is never shown live');

        // 2. A browser that cannot open a microphone at all: muted to the other person, and the page says it listens.
        await open(`(() => { window.micProbe = { gone: true }; try { navigator.mediaDevices.getUserMedia = undefined; } catch (e) { /* */ } })()`);
        peer = await joined('no microphone in this browser');
        await until(() => other.seen.get(peer) && other.seen.get(peer).muted === true, `no microphone in this browser: the other person sees this one muted (${JSON.stringify(other.seen.get(peer) || null)})`);
        assert.strictEqual(callServer.rooms.get(direct).get(peer).muted, true, 'no microphone in this browser: the server holds this person muted');
        await wait(status('This browser cannot open a microphone: you will listen.'), 'no microphone in this browser: the page says so');
        assert.ok(await page.evaluate("document.getElementById('oc-call-mute').hidden"), 'no microphone in this browser: no Mute');
        assert.ok(await page.evaluate(ownTileMuted), 'no microphone in this browser: own tile says muted');
        await leave('no microphone in this browser');
        console.log('call-mic-pending: an unanswered prompt, a late microphone after Leave and a browser without one all show muted');
    } finally {
        delete process.env.TURN_URL; delete process.env.TURN_USERNAME; delete process.env.TURN_CREDENTIAL;
        try { if (other) other.terminate(); } catch { /* */ }
        try { if (warm) await warm.close(); } catch { /* */ }
        try { if (page) await page.close().catch(() => {}); } catch { /* */ }
        try { if (browser) await browser.close(); } catch { /* */ }
        try { if (h) await h.close(); } catch { /* */ }
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
    }
    console.log('call-mic-pending: passed');
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
