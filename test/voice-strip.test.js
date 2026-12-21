'use strict';
/**
 * Voice channels inside the chat (Chat voice BUILD, round 2): the sidebar Voice section's Join buttons and
 * the compact voice bar join a configured room in place — the call mounts as a strip above the messages of
 * the text channel being read, at phone width too (the bar, not the hidden sidebar). Joining another room
 * switches; Leave unmounts and hands focus back to that room's Join; a relay failure stays visible in the
 * strip instead of vanishing. A server with no voice room renders none of it, and the voice channel's own
 * page carries no dead sibling Join buttons. Runs in the shared browser harness (hosted CI included):
 * fake media, the real /ws/call welcome, the page origin allowlisted for the test port.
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
    console.log('voice-strip: skipped (no Chrome)');
    process.exit(0);
}

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-voice-strip-'));
    let browser = null, page = null, warm = null, h = null, ann = null, slug = '';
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

        process.env.TURN_URL = 'turn:127.0.0.1:3478';
        process.env.TURN_USERNAME = 'test';
        process.env.TURN_CREDENTIAL = 'test';

        ann = h.addUser(`strip${Date.now() % 100000}`, { subject: ids.newId('user'), role: 'global_mod' });
        await h.ctx.upsertUser(h.live.users.get(ann.id));
        h.netModules.subjects.add(ann.subject_id);
        await h.ctx.sync();
        const servers = require('../server/rooms/servers');
        const made = await servers.create(h.live.users.get(ann.id), { name: `Voice Strip Club ${Date.now() % 100000}` });
        slug = made.slug;
        await servers.createChannel(await servers.bySlug(slug), h.live.users.get(ann.id), { name: 'Afterparty', kind: 'voice' });
        await servers.createChannel(await servers.bySlug(slug), h.live.users.get(ann.id), { name: 'Quarterly planning retrospective room!!', kind: 'voice' });

        // --- HTTP/page shape -------------------------------------------------------------
        const fetchPage = async (p) => {
            const r = await fetch(`${h.base}${p}`, { headers: { cookie: `ov_token=${ann.token}` } });
            return { status: r.status, text: await r.text() };
        };
        let r = await fetchPage(`/s/${slug}/general`);
        assert.strictEqual(r.status, 200);
        assert.match(r.text, /data-oc-voice-join="room-[^"]+"/, 'the configured voice room offers Join');
        assert.match(r.text, /id="oc-call-strip"/, 'the call strip mount is on the text page');
        assert.match(r.text, /oc-voice-bar/, 'the compact voice bar is on the text page (reachable at phone width)');
        assert.match(r.text, /aria-label="Join Lounge"/, 'the Join buttons are named per room');

        const own = await fetchPage(`/s/${slug}/lounge`);
        assert.strictEqual(own.status, 200);
        assert.ok(!/data-oc-voice-join/.test(own.text), 'the voice channel’s own page has no dead sibling Join buttons');

        const shell = require('../server/web/shell');
        const stageRow = shell.sideServer({
            rail: [], servers: [], current: null, dms: [], friends: 0, requests: 0, me: null, actor: null, panel: 'servers',
            server: { slug: 'x', name: 'X' }, can: {}, tab: 'channels',
            categories: [{ name: 'Voice channels', channels: [{ kind: 'stage', name: 'Stage', slug: 'stage', href: '/s/x/stage', active: false, unread: 3 }] }],
            occupants: { stage: [] },
        });
        assert.match(stageRow, /oc-chan-dot[^>]*aria-label="3 unread"/, 'a stage channel keeps its unread badge');

        const rival = await servers.create(h.live.users.get(ann.id), { name: `No Voice Club ${Date.now() % 100000}` });
        const rivalServer = await servers.bySlug(rival.slug);
        const rivalChans = await servers.channels(rivalServer, h.live.users.get(ann.id));
        const rivalLounge = rivalChans.find((c) => c.kind === 'voice');
        assert.ok(rivalLounge, 'the rival starts with a voice channel');
        await servers.deleteChannel(rivalServer, h.live.users.get(ann.id), await require('../server/rooms/rooms').bySlug(rivalLounge.room));
        r = await fetchPage(`/s/${rival.slug}/general`);
        assert.ok(!/data-oc-voice-join/.test(r.text) && !/id="oc-call-strip"/.test(r.text) && !/oc-voice-bar/.test(r.text), 'no voice room, no bar/strip/buttons');

        // --- Chrome: join from the phone bar, switch rooms, leave with focus restored -------
        await page.setViewport(390, 844);
        await page.send('Network.setCookie', { name: 'ov_token', value: ann.token, url: h.base });
        assert.strictEqual(await page.goto(`${h.base}/s/${slug}/general`), true, 'phone: the text page commits');
        const stripReady = await fast.waitFor(page, `!!document.querySelector('#oc-call-strip .oc-call')`, { timeout: 15000 });
        assert.strictEqual(stripReady, true, 'phone: call.js built the strip mount');
        const longBox = await page.evaluate(`(() => {
            const b = [...document.querySelectorAll('.oc-voice-bar [data-oc-voice-join]')].find((x) => /Quarterly/.test(x.getAttribute('aria-label') || ''));
            if (!b) return null;
            const r = b.getBoundingClientRect();
            return { w: Math.round(r.width), h: Math.round(r.height) };
        })()`);
        assert.ok(longBox && longBox.w >= 44 && longBox.h >= 44, `phone: a 40-character room name cannot shrink Join below 44x44 (${JSON.stringify(longBox)})`);
        await page.evaluate(`(() => { const b = document.querySelector('.oc-voice-bar [data-oc-voice-join]'); b && b.click(); })()`);
        const joined = await fast.waitFor(page, `(() => {
            const strip = document.getElementById('oc-call-strip');
            const st = document.getElementById('oc-call-status');
            return strip && !strip.hidden && st && /listening|in the call/i.test(st.textContent || '') ? st.textContent : false;
        })()`, { timeout: 15000 });
        assert.ok(joined, 'phone: joining from the bar mounted the strip (no sidebar needed)');

        const layout = await page.evaluate(`(() => {
            const bar = document.querySelector('.oc-voice-bar [data-oc-voice-join]');
            const stripBtn = document.getElementById('oc-call-leave');
            const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; };
            return {
                barJoin: box(bar), leave: box(stripBtn),
                barLabel: bar && bar.getAttribute('aria-label'),
                stripName: (document.getElementById('oc-call-name') || {}).textContent || '',
            };
        })()`);
        assert.ok(layout.barJoin && layout.barJoin.h >= 44, `phone: the bar Join target is at least 44px tall (${JSON.stringify(layout.barJoin)})`);
        assert.ok(layout.leave && layout.leave.h >= 44, 'the strip Leave target is at least 44px tall');
        assert.match(layout.barLabel || '', /Leave Lounge/, 'the joined room’s button is named Leave <room>');

        // Switch rooms from the sibling join: the strip follows, the old room frees its button.
        await page.evaluate(`(() => {
            const b = [...document.querySelectorAll('[data-oc-voice-join]')].find((x) => /Afterparty/.test(x.getAttribute('aria-label') || ''));
            b && b.click();
        })()`);
        const switched = await fast.waitFor(page, `(() => {
            const n = document.getElementById('oc-call-name');
            const st = document.getElementById('oc-call-status');
            return n && n.textContent === 'Afterparty' && st && /listening|in the call/i.test(st.textContent || '') ? st.textContent : false;
        })()`, { timeout: 15000 });
        assert.ok(switched, 'switching rooms moves the strip to the new room');

        // Leave from the strip: focus lands back on that room’s Join button, not the body.
        await page.evaluate(`document.getElementById('oc-call-leave').focus()`);
        await page.evaluate(`document.getElementById('oc-call-leave').click()`);
        const focusBack = await fast.waitFor(page, `(() => {
            const a = document.activeElement;
            return a && a.hasAttribute('data-oc-voice-join') ? a.getAttribute('aria-label') : false;
        })()`, { timeout: 8000 });
        assert.match(focusBack || '', /Join Afterparty/, 'leaving returns focus to the room’s Join button');

        // Fullscreen: leaving must not strand the fullscreen stage.
        await page.setViewport(1280, 850);
        assert.strictEqual(await page.goto(`${h.base}/s/${slug}/general`), true);
        await page.evaluate(`(() => { const b = document.querySelector('[data-oc-voice-join]'); b && b.click(); })()`);
        await fast.waitFor(page, `(() => { const s = document.getElementById('oc-call-strip'); return s && !s.hidden; })()`, { timeout: 15000 });
        await page.evaluate(`(() => {
            const btn = document.querySelector('.oc-stage-fullscreen') || [...document.querySelectorAll('button')].find((x) => /full/i.test(x.textContent + x.getAttribute('aria-label') || ''));
            if (btn) btn.click();
        })()`);
        await new Promise((res) => setTimeout(res, 700));
        const fsEntered = await page.evaluate(`!!document.fullscreenElement`);
        await page.evaluate(`(() => { const leave = document.getElementById('oc-call-leave'); if (leave && !leave.hidden) leave.click(); })()`);
        await new Promise((res) => setTimeout(res, 500));
        const fsState = { entered: fsEntered, exitedAfterLeave: await page.evaluate(`!document.fullscreenElement`), stripHidden: await page.evaluate(`document.getElementById('oc-call-strip').hidden`) };
        if (fsState.entered) assert.ok(fsState.exitedAfterLeave, 'leaving in fullscreen exits fullscreen');
        assert.ok(fsState.stripHidden, 'the strip is gone after leaving');

        // Relay failure stays readable in the strip (no TURN answer → the join cannot start).
        delete process.env.TURN_URL; delete process.env.TURN_USERNAME; delete process.env.TURN_CREDENTIAL;
        await page.evaluate(`(() => { const b = document.querySelector('[data-oc-voice-join]'); b && b.click(); })()`);
        const failure = await fast.waitFor(page, `(() => {
            const strip = document.getElementById('oc-call-strip');
            const st = document.getElementById('oc-call-status');
            return strip && !strip.hidden && st && /relay is not reachable|Could not reach/i.test(st.textContent || '') ? st.textContent : false;
        })()`, { timeout: 15000 });
        assert.ok(failure, 'a failed join stays visible in the strip with its reason');
    } finally {
        try { if (warm) await warm.close(); } catch { /* */ }
        try { if (page) await page.close().catch(() => {}); } catch { /* */ }
        try { if (browser) await browser.close(); } catch { /* */ }
        try { if (h) await h.close(); } catch { /* */ }
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
    }
    console.log('voice-strip: passed');
})().catch((e) => { console.error(e); process.exit(1); });
