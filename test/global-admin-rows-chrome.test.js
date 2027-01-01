'use strict';
/**
 * One more view choice for an admin (server/web/admin-rows.js; the owner, 2026-12-28): on Global beside the filters and in a
 * channel's room in its head, the red rows on an admin's own screen or not. In Chrome, on the real pages: on by default, off
 * at once (gone, not merely hidden behind a layout rule) with the lines around them still grouped under their writer's name,
 * still off after a reload before the rows are drawn, on again. At 390 (touch) and 1280 (mouse), dark and light: a 44 px
 * target and no sideways scroll. A viewer's page, a guest's and a streamer's do not contain the switch.
 */
const assert = require('node:assert/strict');
const b = require('openvibe-shared/browser-harness');
const paper = require('openvibe-shared/builtin-themes').BUILTIN_THEMES.find((t) => t.id === 'paper');
const { ids } = require('openvibe-contracts');
const { boot } = require('./helpers');
const { openPage, freePort } = require('./helpers/browser');

if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) {
    console.log('global-admin-rows-chrome: skipped (no Chrome)'); process.exit(0);
}

const MARKS = ['data-oc-admin-rows', 'oc-admin-rows', 'Hidden from viewers'];
// Before any script of the page ran: was the page already set to off when the first red row was parsed?
const WATCH = `(() => { new MutationObserver((list, obs) => { if (!document.querySelector('.oc-msg.oc-held')) return;
    window.__offAtParse = document.documentElement.classList.contains('oc-admin-rows-off'); obs.disconnect(); })
    .observe(document, { childList: true, subtree: true }); })()`;
const STATE = `(() => {
    const sw = document.querySelector('[data-oc-admin-rows]'), shown = (el) => !!el && el.getClientRects().length > 0;
    const row = (text) => [...document.querySelectorAll('.oc-msg')].find((li) => li.querySelector('.oc-text')?.textContent.trim() === text);
    const box = sw && sw.getBoundingClientRect(), after = row('carol again'), name = after && after.querySelector(':scope > .oc-name');
    return { pressed: sw && sw.getAttribute('aria-pressed'), box: box && { w: box.width, h: box.height, right: box.right },
        held: [...document.querySelectorAll('.oc-msg.oc-held')].map(shown), kept: localStorage.getItem('oc-admin-rows'),
        neighbours: ['bob one', 'bob three', 'carol again'].map((t) => shown(row(t))),
        carolFirst: !!after && after.classList.contains('is-first'), carolName: shown(name) && name.getBoundingClientRect().height > 0,
        sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth, offAtParse: window.__offAtParse };
})()`;

(async () => {
    const port = await freePort(), origin = 'http://127.0.0.1:' + port;
    const h = await boot({ env: { PORT: String(port), CHAT_WEB_URL: origin, ALLOWED_ORIGINS: origin } });
    const db = require('../server/db/database'), heldLines = require('../server/chat/held-lines');
    const [admin, viewer, bob, carol, streamer] = ['theadmin', 'aviewer', 'bob', 'carol', 'astreamer'].map((n) =>
        h.addUser(n, { subject: ids.newId('user'), role: n === 'theadmin' ? 'admin' : n === 'astreamer' ? 'streamer' : 'user' }));
    for (const u of [admin, viewer, bob, carol, streamer]) await h.ctx.upsertUser(h.live.users.get(u.id));
    h.addChannel(streamer.id, {});
    await h.ctx.sync();
    const say = async (u, message, extra = {}) => (await db.saveChatMessage({ message_type: 'chat', is_global: true, user_id: u.id, username: u.username, message, ...extra })).lastInsertRowid;
    // Global: one red line inside bob's run, and one that starts carol's run.
    await say(bob, 'bob one');
    const red = [await say(bob, 'bob two'), await say(carol, 'carol first')];
    await say(carol, 'carol again');
    await say(bob, 'bob three');
    // The channel's room: one red line between two others.
    const room = { is_global: false, channel_user_id: streamer.id };
    await say(bob, 'room one', room);
    red.push(await say(bob, 'room two', room));
    await say(bob, 'room three', room);
    await heldLines.hold(red, 'word');

    let browser;
    try {
        // Nobody else's markup carries it: not a viewer's, a guest's or a streamer's, on either page; an admin's does.
        for (const path of ['/', '/channel/astreamer']) {
            for (const who of [viewer, null, streamer]) {
                const html = (await h.http('GET', path, { headers: who ? { cookie: 'ov_token=' + who.token } : {} })).text;
                for (const mark of MARKS) assert.ok(!html.includes(mark), `${path} for ${who ? who.username : 'a guest'} has no ${mark}`);
            }
            const mine = (await h.http('GET', path, { headers: { cookie: 'ov_token=' + admin.token } })).text;
            assert.ok(MARKS.every((mark) => mine.includes(mark)), path + ': an admin has it');
        }

        browser = await b.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        for (const [width, scheme] of [[390, 'dark'], [1280, 'light'], [390, 'light'], [1280, 'dark']]) {
            const label = width + ' ' + scheme, ctx = await browser.newContext();
            const p = await openPage(browser, ctx, { width, height: 844, block: ['https://*', 'wss://*'] });
            const press = async () => {
                const r = await p.evaluate(`(() => { const s = document.querySelector('[data-oc-admin-rows]'); s.scrollIntoView({ block: 'center' });
                    const r = s.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
                if (width === 390) {
                    await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [r] });
                    await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                } else {
                    await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...r });
                    await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...r });
                }
            };
            try {
                // Dark is the default look; light is Paper, picked in this browser as a person picks a theme.
                if (scheme === 'light') await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('ov_theme', ${JSON.stringify(JSON.stringify({ id: paper.id, variables: paper.variables, at: Date.now() }))});` });
                await p.send('Page.addScriptToEvaluateOnNewDocument', { source: WATCH });
                await p.send('Network.setCookie', { name: 'ov_token', value: admin.token, url: origin });
                await p.goto(origin + '/');
                await b.eventually(async () => assert.ok(await p.evaluate('!!document.querySelector(".oc-feed.is-grouped .oc-msg.is-first")')), { timeout: 8000 });
                const bg = (await p.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--bg-primary')")).trim().toLowerCase();
                assert.equal(bg === paper.variables['--bg-primary'].toLowerCase(), scheme === 'light', label + ': the page is ' + scheme + ' (' + bg + ')');
                // The room's run is folded to its newest line: the slim line under it says that a red line lies in the fold.
                const HELD_FOLD = `document.querySelector('.oc-global-room > .oc-global-room-toggle')?.hasAttribute('data-has-held')`;
                await b.eventually(async () => assert.equal(await p.evaluate(HELD_FOLD), true, label + ': the fold says it holds a red line'), { timeout: 8000 });
                let s = await p.evaluate(STATE);
                assert.deepEqual(s.held, [true, true, false], label + ': folded ' + JSON.stringify(s));
                // Opened at once (no motion), so what follows is about the switch alone.
                const open = () => p.evaluate(`(() => { document.documentElement.dataset.ovMotion = 'off'; const t = document.querySelector('.oc-global-room > .oc-global-room-toggle:not([hidden])'); if (t && t.getAttribute('aria-expanded') === 'false') t.click(); })()`);
                await open();
                s = await p.evaluate(STATE);
                assert.equal(s.pressed, 'true', label + ': on by default');
                assert.ok(s.box.w >= 44 && s.box.h >= 44 && s.box.right <= width + 1 && s.sideways <= 1, label + ': fits ' + JSON.stringify(s));
                assert.deepEqual([s.held, s.neighbours, s.carolFirst, s.kept], [[true, true, true], [true, true, true], false, null], label + ' on ' + JSON.stringify(s));

                await press();
                s = await p.evaluate(STATE);   // at once: no wait, no reload
                assert.deepEqual([s.pressed, s.held, s.neighbours, s.kept], ['false', [false, false, false], [true, true, true], 'off'], label + ' off ' + JSON.stringify(s));
                assert.ok(s.carolFirst && s.carolName, label + ': carol\'s next line has her name again ' + JSON.stringify(s));

                await p.goto(origin + '/');
                await b.eventually(async () => assert.ok(await p.evaluate('!!document.querySelector(".oc-feed.is-grouped .oc-msg.is-first")')), { timeout: 8000 });
                s = await p.evaluate(STATE);
                assert.deepEqual([s.offAtParse, s.pressed, s.held, s.carolFirst, s.carolName], [true, 'false', [false, false, false], true, true], label + ' kept after a reload ' + JSON.stringify(s));

                await press();
                await open();
                s = await p.evaluate(STATE);
                assert.deepEqual([s.pressed, s.held, s.neighbours, s.carolFirst, s.kept], ['true', [true, true, true], [true, true, true], false, null], label + ' on again ' + JSON.stringify(s));

                // The channel's room: the same choice in its head, read from the same place.
                await press();
                await p.goto(origin + '/channel/astreamer');
                const roomRows = `[...document.querySelectorAll('#oc-feed .oc-msg')].map((li) => [li.querySelector('.oc-text').textContent.trim(), li.getClientRects().length > 0])`;
                await b.eventually(async () => assert.ok(await p.evaluate('!!document.querySelector("#oc-feed .oc-msg.oc-held")')), { timeout: 8000 });
                assert.deepEqual(await p.evaluate(roomRows), [['room one', true], ['room two', false], ['room three', true]], label + ': room, off');
                s = await p.evaluate(STATE);
                assert.ok(s.pressed === 'false' && s.box.w >= 44 && s.box.h >= 44 && s.box.right <= width + 1 && s.sideways <= 1, label + ': room head ' + JSON.stringify(s));
                await press();
                assert.deepEqual(await p.evaluate(roomRows), [['room one', true], ['room two', true], ['room three', true]], label + ': room, on');
                assert.equal(await p.evaluate("localStorage.getItem('oc-admin-rows')"), null);
            } finally { await p.close(); await ctx.dispose(); }
        }

        // A viewer's page in Chrome: no switch, no red row.
        const ctx = await browser.newContext();
        const p = await openPage(browser, ctx, { width: 390, height: 844, block: ['https://*', 'wss://*'] });
        await p.send('Network.setCookie', { name: 'ov_token', value: viewer.token, url: origin });
        await p.goto(origin + '/');
        await b.eventually(async () => assert.ok(await p.evaluate('!!document.querySelector(".oc-feed .oc-msg")')), { timeout: 8000 });
        assert.deepEqual(await p.evaluate(`[!!document.querySelector('[data-oc-admin-rows], .oc-msg.oc-held'), document.documentElement.outerHTML.includes('Hidden from viewers')]`), [false, false]);
        await p.close(); await ctx.dispose();
        console.log('global-admin-rows-chrome: on, off at once, kept after a reload, on again; Global and a channel room; 390/1280 dark/light; nobody else has it');
    } finally {
        if (browser) await browser.close();
        await h.close();
        if (globalThis.__ovChatTestDbClose) await globalThis.__ovChatTestDbClose();
    }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
