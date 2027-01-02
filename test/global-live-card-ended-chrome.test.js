'use strict';
/**
 * The open Global page turns a go-live card into the past when its stream ends (12-23; global-live-card-ended.test.js
 * has the server's side). Real page and assets, real Live lines through Chat's ingress, at 390 and 1280 px, dark and
 * light. The page's socket is the one thing stood in for (Chat refuses the test page's 127.0.0.1 origin): every frame
 * the server really sends to a Global socket the test holds is handed to it, as it came.
 *   - the card is live (red; its LIVE badge rides on the picture, which this test does not serve) while its stream is;
 *     when the stream ends it is drawn again where it stands: "was live",
 *     no LIVE, its button to the channel, the kicker's time kept, no sideways scroll;
 *   - the recording said a minute later joins it: the button leads to the recording, the recording line never shows;
 *   - a reload draws it ended at once.
 *   node test/global-live-card-ended-chrome.test.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const b = require('openvibe-shared/browser-harness');
const { boot, sqliteNow } = require('./helpers');

function standInSocket() {
    window.WebSocket = class {
        constructor() { window.chatSocket = this; this.readyState = 1; setTimeout(() => this.onopen(), 0); }
        send(text) { if (JSON.parse(text).type === 'join') queueMicrotask(() => this.onmessage({ data: '{"type":"auth"}' })); }
    };
    window.receiveFrame = (text) => window.chatSocket && window.chatSocket.onmessage({ data: text });
}
if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) {
    console.log('global-live-card-ended-chrome: skipped (no Chrome)'); process.exit(0);
}
const LIVE = 'https://openvibe.live';

(async () => {
    const h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    let browser;
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-live-card-'));
    const post = async (body) => {
        const r = await h.http('POST', '/internal/chat/messages', { body, token: h.serviceToken(['chat.message.send']) });
        assert.equal(r.status, 200, r.text);
        return r.body.id;
    };
    try {
        // A real Global socket: what the server broadcasts to Global goes to the open page as it came.
        let page = null;
        const relay = await h.ws();
        relay.on('message', (data) => { if (page) page.evaluate(`receiveFrame(${JSON.stringify(String(data))})`).catch(() => {}); });
        relay.sendJson({ type: 'join' });
        await relay.next((m) => m.type === 'auth');
        browser = await b.launch({ tmpDir: profile, args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'] });
        const blocked = ['https://openvibe.*/*', 'https://*.openvibe.*/*', 'https://cdn*/*', 'https://fonts*/*', 'https://cdnjs.cloudflare.com/*'];
        let n = 0;
        for (const [width, theme] of [[390, 'dark'], [390, 'light'], [1280, 'dark'], [1280, 'light']]) {
            const name = `lamp${++n}fixer`;
            const user = h.addUser(name, { role: 'streamer' });
            const stream = h.addStream(user.id, h.addChannel(user.id), { title: 'Fixing a lamp' });
            Object.assign(h.live.streams.get(stream), { started_at: sqliteNow(-15 * 60e3 - 2000) });
            await h.ctx.sync();
            const meta = { kind: 'live_link', url: `${LIVE}/@${name}`, thumb: `${LIVE}/api/thumbnails/first-${stream}.jpg`, name, username: name, title: 'Fixing a lamp' };
            const card = await post({ key: `live:link:${stream}:global`, user_id: null, username: 'OpenVibe.Live', message_type: 'system', is_global: true,
                message: `\u{1F534} ${name} is live. Share the stream: ${meta.url}`, metadata: meta });
            const c = await browser.newContext();
            try {
                const pg = await b.openPage(browser, c, { width, height: 900, block: blocked });
                await pg.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
                await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + standInSocket.toString() + ')()' });
                await pg.goto(h.base + '/', { maxMs: 12000 });
                page = pg;
                const sel = `#oc-feed .oc-ev-row[data-id="${card}"]`;
                const look = () => pg.evaluate(`(() => { const r = document.querySelector('${sel}'); const a = r && r.querySelector('.oc-ev');
                    return r && { live: !!r.querySelector('.oc-ev-live'), red: a.classList.contains('oc-ev--live'), ended: a.classList.contains('oc-ev--ended'),
                        title: r.querySelector('.oc-ev-title').textContent, kick: r.querySelector('.oc-ev-kick').textContent, href: a.getAttribute('href'),
                        go: r.querySelector('.oc-ev-go')?.textContent || '', at: !!r.querySelector('.oc-ev-at'),
                        overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth) }; })()`);
                await b.eventually(async () => { const s = await look(); assert.ok(s && s.red && !s.ended, JSON.stringify(s)); }, { timeout: 6000 });

                Object.assign(h.live.streams.get(stream), { is_live: 0, ended_at: sqliteNow() });
                await h.ctx.sync();
                await b.eventually(async () => {
                    const s = await look();
                    assert.ok(s && s.ended && !s.live && !s.red, JSON.stringify(s));
                    assert.equal(s.title, name);
                    assert.equal(s.href, meta.url);
                    assert.equal(s.go, '');
                    assert.ok(s.at && /^stream ended/.test(s.kick), 'the kicker keeps its time: ' + s.kick);
                    assert.equal(s.overflow, 0, 'no sideways scroll');
                }, { timeout: 6000 });
                // Twice or late: the newest frame twice, then the older "live" one arriving last, change nothing.
                const frames = relay.all.filter((m) => m.type === 'live-card' && m.message.id === card);
                const older = frames.find((m) => m.message.live_card.live === true), newest = frames[frames.length - 1];
                assert.ok(older && newest && newest.message.live_card.live === false, 'the server said it live, then ended');
                for (const f of [newest, newest, older]) await pg.evaluate(`receiveFrame(${JSON.stringify(JSON.stringify(f))})`);
                assert.equal(await pg.evaluate(`document.querySelectorAll('${sel}').length`), 1);
                const retained = await look();
                assert.deepEqual([retained.title, retained.ended, retained.live, retained.go], [name, true, false, ''], 'a late frame never brings Watch back');

                const rec ={ kind: 'vod_link', url: `${LIVE}/vod/${900 + n}`, vod_id: 900 + n, title: 'Fixing a lamp', name, duration: 900 };
                const line = { user_id: null, username: 'OpenVibe.Live', message_type: 'system', metadata: rec, message: `\u{1F4FC} ${name} saved a broadcast: “Fixing a lamp” (15 min) at ${rec.url}` };
                await post({ ...line, stream_id: stream, channel_user_id: user.id, key: `vod:link:${rec.vod_id}` });
                const vod = await post({ ...line, is_global: true, key: `vod:link:${rec.vod_id}:global` });
                await b.eventually(async () => {
                    const s = await look();
                    assert.equal(s.href, rec.url);
                    assert.equal(s.go, 'Replay');
                }, { timeout: 6000 });
                await new Promise((r) => setTimeout(r, 300));
                assert.equal(await pg.evaluate(`document.querySelectorAll('#oc-feed [data-id="${vod}"]').length`), 0, 'the recording line joined the card');

                await pg.goto(h.base + '/', { maxMs: 12000 });
                await b.eventually(async () => {
                    const s = await look();
                    assert.ok(s && s.ended && !s.live && s.href === rec.url && s.overflow === 0, JSON.stringify(s));
                }, { timeout: 6000 });
                assert.equal(await pg.evaluate(`document.querySelectorAll('#oc-feed [data-id="${vod}"]').length`), 0);
                // OV_LIVE_CARD_SHOTS=<dir>: a picture of the ended card at each size and theme, for a look.
                if (process.env.OV_LIVE_CARD_SHOTS) {
                    await pg.evaluate(`document.querySelector('${sel}').scrollIntoView({ block: 'center' })`);
                    const shot = await pg.send('Page.captureScreenshot', { format: 'png' });
                    fs.writeFileSync(path.join(process.env.OV_LIVE_CARD_SHOTS, `${width}-${theme}.png`), Buffer.from(shot.data, 'base64'));
                }
                console.log(`${width}px ${theme}: the card ends in place, joins its recording, and loads ended`);
            } finally { page = null; await browser.send('Target.disposeBrowserContext', { browserContextId: c.id }); }
        }
    } finally {
        if (browser) await browser.close();
        await h.close();
        fs.rmSync(profile, { recursive: true, force: true });
    }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
