'use strict';
/**
 * Global's "N new" pill (12-16, Task K): when the feed is scrolled up and a line arrives, the feed stays where the
 * person is reading and a pill at the bottom says how many lines came; tapping it scrolls to the end and clears it.
 * When the feed is already at the end, a new line still scrolls into view and no pill appears.
 *   node test/global-new-pill.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');

let chromium;
try { ({ chromium } = require('/home/workstation/openvibe/work/OpenVibe.Games/node_modules/playwright')); } catch { /* optional */ }
if (!chromium || !fs.existsSync('/usr/bin/google-chrome')) {
    console.log('global-new-pill: skipped (Chrome unavailable)');
    process.exit(0);
}
const { boot, suite } = require('./helpers');
const t = suite('global-new-pill');

const freePort = () => new Promise((resolve) => {
    const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
const RUN = `${process.pid}-${Date.now()}`;
const until = async (fn, ms = 8000) => {
    const end = Date.now() + ms;
    for (;;) {
        if (await fn()) return;
        if (Date.now() > end) throw new Error('timed out waiting');
        await new Promise((r) => setTimeout(r, 100));
    }
};
let h, browser, viewer, ann, counter = 0;
const send = (body) => h.http('POST', '/internal/chat/messages', { body, token: h.serviceToken(['chat.message.send']) });
const say = (who, message) => send({ key: `pill:${RUN}:${++counter}`, user_id: who.id, username: who.username, message });

t('boot', async () => {
    const port = await freePort();
    h = await boot({ env: { PORT: String(port), ALLOWED_ORIGINS: `http://127.0.0.1:${port}` } });
    viewer = h.addUser('pillviewer', { display_name: 'Pill Viewer' });
    ann = h.addUser('pillann', { display_name: 'Pill Ann' });
    await h.ctx.sync();
    for (let i = 0; i < 32; i++) assert.strictEqual((await say(viewer, `pill earlier ${RUN} ${i}`)).status, 200);
    browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
});

t('a line while scrolled up keeps the place and shows N new; at the bottom no pill', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark' });
    await ctx.addCookies([{ name: 'ov_token', value: viewer.token, url: h.base }]);
    const pg = await ctx.newPage();
    const errs = []; pg.on('pageerror', (e) => errs.push(e.message));
    await pg.goto(`${h.base}/`, { waitUntil: 'load' });
    await until(() => pg.evaluate(() => !document.getElementById('oc-live').hidden));
    await until(() => pg.evaluate((txt) => [...document.querySelectorAll('#oc-feed .oc-msg')].some((e) => e.textContent.includes(txt)), `pill earlier ${RUN} 31`));
    const metrics = () => pg.evaluate(() => {
        const f = document.getElementById('oc-feed'), p = document.querySelector('.oc-new-pill');
        const fr = f.getBoundingClientRect(), pr = p ? p.getBoundingClientRect() : null;
        return { st: f.scrollTop, bottom: f.scrollHeight - f.scrollTop - f.clientHeight, pill: p ? p.textContent.trim() : null,
            pr: pr ? { top: pr.top, bottom: pr.bottom, w: pr.width, h: pr.height } : null, fr: { top: fr.top, bottom: fr.bottom } };
    });
    const atLoad = await metrics();
    assert.ok(atLoad.bottom < 5, `the page opens at the end of the feed (${atLoad.bottom})`);
    await pg.evaluate(() => { document.getElementById('oc-feed').scrollTop = 0; });
    await pg.waitForTimeout(150);

    const first = `pill new one ${RUN}`;
    assert.strictEqual((await say(ann, first)).status, 200);
    await until(() => pg.evaluate((txt) => [...document.querySelectorAll('#oc-feed .oc-msg')].some((e) => e.textContent.includes(txt)), first));
    let m = await metrics();
    assert.ok(m.st <= 1, `the feed did not jump when the line arrived (scrollTop ${m.st})`);
    assert.strictEqual(m.pill, '1 new', 'the pill counts one new line');
    assert.ok(m.pr && m.pr.w > 0 && m.pr.h >= 32 && m.pr.top >= m.fr.top && m.pr.bottom <= m.fr.bottom + 1, `the pill sits inside the feed (${JSON.stringify(m.pr)})`);

    const second = `pill new two ${RUN}`;
    assert.strictEqual((await say(ann, second)).status, 200);
    await until(() => pg.evaluate((txt) => [...document.querySelectorAll('#oc-feed .oc-msg')].some((e) => e.textContent.includes(txt)), second));
    m = await metrics();
    assert.ok(m.st <= 1, 'still not jumping');
    assert.strictEqual(m.pill, '2 new', 'the pill counts both new lines');

    await pg.locator('.oc-new-pill').click();
    await pg.waitForTimeout(250);
    m = await metrics();
    assert.ok(m.bottom <= 2, `tapping the pill scrolls to the end (${m.bottom})`);
    assert.strictEqual(m.pill, null, 'and clears the pill');

    const third = `pill at bottom ${RUN}`;
    assert.strictEqual((await say(ann, third)).status, 200);
    await until(() => pg.evaluate((txt) => [...document.querySelectorAll('#oc-feed .oc-msg')].some((e) => e.textContent.includes(txt)), third));
    await pg.waitForTimeout(150);
    m = await metrics();
    assert.ok(m.bottom <= 2, `a line while at the bottom scrolls into view (${m.bottom})`);
    assert.strictEqual(m.pill, null, 'and shows no pill');
    assert.deepStrictEqual(errs, [], 'no page errors');
    await ctx.close();
});

t.run(async () => { if (browser) await browser.close(); if (h && h.close) await h.close(); });
