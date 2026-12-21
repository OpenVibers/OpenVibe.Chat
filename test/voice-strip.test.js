'use strict';
/**
 * Voice channels inside the chat (Chat voice BUILD): a text channel page carries a Voice section in the
 * sidebar (who is in each configured voice room, Join in one tap) and a call strip mount; joining from
 * the sidebar mounts the call in the strip without leaving the text channel; leaving unmounts it. A
 * server with no voice room shows neither. The join/leave half runs in headless Chrome with fake media
 * (skipped where Chrome is unavailable, like the other *-chrome suites).
 */
const assert = require('assert');
const fs = require('node:fs');
let chromium = null;
try { ({ chromium } = require('/home/workstation/openvibe/work/OpenVibe.Games/node_modules/playwright')); } catch { /* optional browser harness */ }
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('voice-strip');
let h, ann, slug, browser = null;

const page = async (path) => {
    const r = await fetch(`${h.base}${path}`, { headers: { cookie: `ov_token=${ann.token}` } });
    return { status: r.status, text: await r.text() };
};

t('boot (CHAT_CALLS=1)', async () => {
    h = await boot({ env: { CHAT_CALLS: '1' } });
    ann = h.addUser(`ann${Date.now() % 100000}`, { subject: ids.newId('user'), role: 'global_mod' });
    await h.ctx.upsertUser(h.live.users.get(ann.id));
    // Directly, not over HTTP: this suite is about the page, and the module path is what the route calls.
    const servers = require('../server/rooms/servers');
    const made = await servers.create(h.live.users.get(ann.id), { name: `Voice Strip Club ${Date.now() % 100000}` });
    slug = made.slug;
});

t('a text channel page carries the voice strip and join buttons', async () => {
    const r = await page(`/s/${slug}/general`);
    assert.strictEqual(r.status, 200);
    assert.match(r.text, /data-oc-voice-join="room-[^"]+"/, 'the configured voice room offers Join in the sidebar');
    assert.match(r.text, /id="oc-call-strip"/, 'the call strip mount is on the text page');
    assert.match(r.text, /voiceChannels/, 'the page config carries the joinable voice rooms');
});

t('without a voice room, the page shows neither strip nor join buttons', async () => {
    const servers = require('../server/rooms/servers');
    const rival = await servers.create(h.live.users.get(ann.id), { name: `No Voice Club ${Date.now() % 100000}` });
    const server = await servers.bySlug(rival.slug);
    const chans = await servers.channels(server, h.live.users.get(ann.id));
    const lounge = chans.find((c) => c.kind === 'voice');
    assert.ok(lounge, 'the server starts with a voice channel');
    const room = await require('../server/rooms/rooms').bySlug(lounge.room);
    await servers.deleteChannel(server, h.live.users.get(ann.id), room);
    const r = await page(`/s/${rival.slug}/general`);
    assert.strictEqual(r.status, 200);
    assert.ok(!/data-oc-voice-join/.test(r.text), 'no voice room, no join buttons');
    assert.ok(!/id="oc-call-strip"/.test(r.text), 'no voice room, no strip');
});


t('joining from the sidebar mounts the call strip in the text channel; leaving unmounts it', async () => {
    if (!chromium || !fs.existsSync('/usr/bin/google-chrome')) { console.log('voice strip Chrome: skipped (Chrome unavailable)'); return; }
    process.env.TURN_URL = 'turn:127.0.0.1:3478';
    process.env.TURN_USERNAME = 'test';
    process.env.TURN_CREDENTIAL = 'test';
    // The call socket's origin guard allows first-party origins, not the random in-process port: proxy the
    // browser's /ws/call through Playwright's WebSocket routing with an allowlisted Origin (the session
    // token still travels in the auth-update message, as in a real browser).
    const WebSocket = require('ws');
    browser = await chromium.launch({
        executablePath: '/usr/bin/google-chrome',
        args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
    });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await ctx.addCookies([{ name: 'ov_token', value: ann.token, url: h.base }]);
    const pg = await ctx.newPage();
    await pg.routeWebSocket(/\/ws\/call/, (ws) => {
        const url = new URL(ws.url());
        const real = new WebSocket(`ws://127.0.0.1:${h.port}${url.pathname}${url.search}`, { headers: { Origin: new URL(require('../server/config').web.baseUrl).origin } });
        const queued = [];
        real.on('open', () => { for (const m of queued.splice(0)) real.send(m); });
        real.on('message', (d) => { try { ws.send(d.toString()); } catch { /* closed */ } });
        real.on('close', () => { try { ws.close(); } catch { /* closed */ } });
        real.on('error', () => { try { ws.close(); } catch { /* closed */ } });
        ws.onMessage((m) => { const s = Buffer.isBuffer(m) ? m.toString() : String(m); if (real.readyState === WebSocket.OPEN) real.send(s); else queued.push(s); });
        ws.onClose(() => { try { real.close(); } catch { /* closed */ } });
    });
    const errors = [];
    pg.on('pageerror', (e) => errors.push(String(e && e.message || e)));
    await pg.goto(`${h.base}/s/${slug}/general`, { waitUntil: 'commit', timeout: 60000 });
    await pg.waitForSelector('[data-oc-voice-join]', { timeout: 60000, state: 'attached' });
    await pg.evaluate(() => { document.querySelector('[data-oc-voice-join]').click(); });
    await pg.waitForSelector('#oc-call-strip:not([hidden])', { timeout: 8000 });
    await pg.waitForTimeout(4000);
    await pg.waitForFunction(() => {
        const el = document.getElementById('oc-call-status');
        return el && /in the call|listening/i.test(el.textContent || '');
    }, { timeout: 10000 });
    const joined = await pg.evaluate(() => {
        const strip = document.getElementById('oc-call-strip');
        const leave = document.getElementById('oc-call-leave');
        return { stripVisible: strip && !strip.hidden, leaveShown: leave && !leave.hidden };
    });
    assert.ok(joined.stripVisible && joined.leaveShown, 'the strip shows the joined call with its Leave control');
    await pg.click('#oc-call-leave');
    await pg.waitForFunction(() => {
        const strip = document.getElementById('oc-call-strip');
        return strip && strip.hidden;
    }, { timeout: 8000 });
    assert.deepStrictEqual(errors.filter((e) => !/favicon|getUserMedia|NotAllowed|AbortError/i.test(e)), [], 'no page errors on the join/leave path');
    await ctx.close();
});

t.run(async () => {
    try { if (browser) await browser.close(); } catch { /* */ }
    if (h && h.close) await h.close();
});
