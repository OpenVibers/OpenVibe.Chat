'use strict';
/**
 * One more view choice for an admin (server/web/admin-rows.js; the owner, 2026-12-28; 2027-01-01: "move this setting into the
 * actual settings rather than being a huge button here"): the red rows on an admin's own Global or not. The switch is a row
 * in Chat settings; Global's bar has none. A streamer's room has neither for an admin: its held lines are its streamer's
 * (server/chat/held-lines.js; the owner, 12-31). In Chrome, on the real pages: on by default; off in Settings and Global is
 * without them before the rows are drawn (gone, not merely hidden behind a layout rule), the lines around them still
 * grouped under their writer's name; on again. At 390 (touch) and 1280 (mouse), dark and light: a 44 px target and no
 * sideways scroll. A viewer's pages, an anon's and a streamer's do not contain the switch, its words or its script.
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

const MARKS = ['data-oc-admin-rows', 'oc-admin-rows', 'hidden from viewers', 'Hidden from viewers'];
// Before any script of the page ran: was the page already set to off when the first red row was parsed?
const WATCH = `(() => { new MutationObserver((list, obs) => { if (!document.querySelector('.oc-msg.oc-held')) return;
    window.__offAtParse = document.documentElement.classList.contains('oc-admin-rows-off'); obs.disconnect(); })
    .observe(document, { childList: true, subtree: true }); })()`;
const STATE = `(() => {
    const shown = (el) => !!el && el.getClientRects().length > 0;
    const row = (text) => [...document.querySelectorAll('.oc-msg')].find((li) => li.querySelector('.oc-text')?.textContent.trim() === text);
    const after = row('carol again'), name = after && after.querySelector(':scope > .oc-name');
    return { inBar: !!document.querySelector('.oc-chan-head [data-oc-admin-rows], .oc-chan-head .oc-admin-rows') || /hidden from viewers/i.test(document.querySelector('.oc-chan-head')?.textContent || ''),
        held: [...document.querySelectorAll('.oc-msg.oc-held')].map(shown), kept: localStorage.getItem('oc-admin-rows'),
        neighbours: ['bob one', 'bob three', 'carol again'].map((t) => shown(row(t))),
        carolFirst: !!after && after.classList.contains('is-first'), carolName: shown(name) && name.getBoundingClientRect().height > 0,
        sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth, offAtParse: window.__offAtParse };
})()`;
const SWITCH = `(() => { const sw = document.querySelector('[data-oc-admin-rows]'), row = sw && sw.closest('.oc-set-row'), r = row && row.getBoundingClientRect();
    return { on: sw && sw.checked, box: r && { w: r.width, h: r.height, right: r.right }, inForm: !!(sw && sw.closest('form')), nav: !!document.querySelector('a[href="#oc-set-admin"]'),
        kept: localStorage.getItem('oc-admin-rows'), sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth }; })()`;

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
    // Global: one red line inside bob's run, and one that starts carol's run; both red on an admin's Global, the room's not.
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
        // Nobody else's markup carries it: not a viewer's, an anon's or a streamer's, on any page; an admin's Settings have the
        // switch, their Global only the script that reads it, and a streamer's room nothing even for an admin.
        for (const path of ['/', '/settings', '/channel/astreamer']) {
            for (const who of [viewer, null, streamer, ...(path === '/channel/astreamer' ? [admin] : [])]) {
                const html = (await h.http('GET', path, { headers: who ? { cookie: 'ov_token=' + who.token } : {} })).text;
                for (const mark of MARKS) assert.ok(!html.includes(mark), `${path} for ${who ? who.username : 'an anon'} has no ${mark}`);
            }
        }
        const mine = async (path) => (await h.http('GET', path, { headers: { cookie: 'ov_token=' + admin.token } })).text;
        const [globalPage, settingsPage] = [await mine('/'), await mine('/settings')];
        assert.ok(globalPage.includes('oc-admin-rows-off') && !/data-oc-admin-rows|hidden from viewers/i.test(globalPage), 'Global: the choice is read, no button in the bar');
        assert.ok(settingsPage.includes('data-oc-admin-rows') && settingsPage.includes('Lines hidden from viewers'), 'Settings: an admin has the switch');

        browser = await b.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        for (const [width, scheme] of [[390, 'dark'], [1280, 'light'], [390, 'light'], [1280, 'dark']]) {
            const label = width + ' ' + scheme, ctx = await browser.newContext();
            const p = await openPage(browser, ctx, { width, height: 844, block: ['https://*', 'wss://*'] });
            // In Chat settings: what the switch says, then one press of its row as a person presses it.
            const settings = async (press) => {
                await p.goto(origin + '/settings');
                await b.eventually(async () => assert.ok(await p.evaluate('!!document.querySelector("[data-oc-admin-rows]")')), { timeout: 8000 });
                const was = await p.evaluate(SWITCH);
                if (!press) return was;
                const r = await p.evaluate(`(() => { const s = document.querySelector('[data-oc-admin-rows]').closest('.oc-set-row'); s.scrollIntoView({ block: 'center' });
                    const r = s.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
                if (width === 390) {
                    await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [r] });
                    await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                } else {
                    await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...r });
                    await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...r });
                }
                await b.eventually(async () => assert.notEqual((await p.evaluate(SWITCH)).on, was.on), { timeout: 4000 });
                return { was, now: await p.evaluate(SWITCH) };
            };
            const global = async () => {
                await p.goto(origin + '/');
                await b.eventually(async () => assert.ok(await p.evaluate('!!document.querySelector(".oc-feed.is-grouped .oc-msg.is-first")')), { timeout: 8000 });
                return await p.evaluate(STATE);
            };
            try {
                // Dark is the default look; light is Paper, picked in this browser as a person picks a theme.
                if (scheme === 'light') await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('ov_theme', ${JSON.stringify(JSON.stringify({ id: paper.id, variables: paper.variables, at: Date.now() }))});` });
                await p.send('Page.addScriptToEvaluateOnNewDocument', { source: WATCH });
                await p.send('Network.setCookie', { name: 'ov_token', value: admin.token, url: origin });
                let s = await global();
                const bg = (await p.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--bg-primary')")).trim().toLowerCase();
                assert.equal(bg === paper.variables['--bg-primary'].toLowerCase(), scheme === 'light', label + ': the page is ' + scheme + ' (' + bg + ')');
                assert.ok(!s.inBar && s.sideways <= 1, label + ': nothing of it in Global\'s bar ' + JSON.stringify(s));
                assert.deepEqual([s.held, s.neighbours, s.carolFirst, s.kept], [[true, true], [true, true, true], false, null], label + ' on ' + JSON.stringify(s));

                let set = await settings(true);
                assert.deepEqual([set.was.on, set.was.inForm, set.was.nav, set.now.on, set.now.kept], [true, false, true, false, 'off'], label + ' off in Settings ' + JSON.stringify(set));
                assert.ok(set.was.box.w >= 44 && set.was.box.h >= 44 && set.was.box.right <= width + 1 && set.was.sideways <= 1, label + ': fits ' + JSON.stringify(set));
                if (process.env.SHOT_DIR) { const { data } = await p.send('Page.captureScreenshot', { format: 'png' }); require('fs').writeFileSync(`${process.env.SHOT_DIR}/settings-${width}-${scheme}.png`, Buffer.from(data, 'base64')); }

                s = await global();
                assert.deepEqual([s.offAtParse, s.held, s.neighbours, s.carolFirst, s.carolName], [true, [false, false], [true, true, true], true, true], label + ' off on Global before a row is drawn ' + JSON.stringify(s));
                if (process.env.SHOT_DIR) { const { data } = await p.send('Page.captureScreenshot', { format: 'png' }); require('fs').writeFileSync(`${process.env.SHOT_DIR}/global-${width}-${scheme}.png`, Buffer.from(data, 'base64')); }
                assert.equal((await settings(false)).on, false, label + ': Settings say so after a reload');

                set = await settings(true);
                assert.deepEqual([set.now.on, set.now.kept], [true, null], label + ' on again ' + JSON.stringify(set));
                s = await global();
                assert.deepEqual([s.held, s.neighbours, s.carolFirst], [[true, true], [true, true, true], false], label + ' on again on Global ' + JSON.stringify(s));

                // A streamer's room: what it holds is its streamer's, so an admin has no red row there and no switch.
                await p.goto(origin + '/channel/astreamer');
                const roomRows = `[...document.querySelectorAll('#oc-feed .oc-msg')].map((li) => [li.querySelector('.oc-text').textContent.trim(), li.getClientRects().length > 0])`;
                await b.eventually(async () => assert.equal((await p.evaluate(roomRows)).length, 2), { timeout: 8000 });
                assert.deepEqual(await p.evaluate(roomRows), [['room one', true], ['room three', true]], label + ': room');
                s = await p.evaluate(STATE);
                assert.ok(!s.inBar && s.sideways <= 1, label + ': nothing of it in the room head ' + JSON.stringify(s));
            } finally { await p.close(); await ctx.dispose(); }
        }

        // A viewer's page in Chrome: no switch, no red row.
        const ctx = await browser.newContext();
        const p = await openPage(browser, ctx, { width: 390, height: 844, block: ['https://*', 'wss://*'] });
        await p.send('Network.setCookie', { name: 'ov_token', value: viewer.token, url: origin });
        await p.goto(origin + '/');
        await b.eventually(async () => assert.ok(await p.evaluate('!!document.querySelector(".oc-feed .oc-msg")')), { timeout: 8000 });
        assert.deepEqual(await p.evaluate(`[!!document.querySelector('[data-oc-admin-rows], .oc-msg.oc-held'), document.documentElement.outerHTML.toLowerCase().includes('hidden from viewers')]`), [false, false]);
        await p.close(); await ctx.dispose();
        console.log('global-admin-rows-chrome: the switch is in Settings, Global\'s bar has none; off, kept, on again; none in a streamer\'s room; 390/1280 dark/light; nobody else has it');
    } finally {
        if (browser) await browser.close();
        await h.close();
        if (globalThis.__ovChatTestDbClose) await globalThis.__ovChatTestDbClose();
    }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
