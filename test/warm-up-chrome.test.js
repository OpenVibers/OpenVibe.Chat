'use strict';
// warm() (test/helpers/chrome-input.js) pays a fresh server's one-time minify before a check opens its page: every script
// and style the page asks for while it loads, those its own scripts add included, is minified during the warm-up, and
// none while the check's page loads. Without it, on a loaded runner the first page's ceiling went by in minifying
// (vibe-guest-chrome: "timed out waiting for the composer", with nothing wrong in the page).
const assert = require('node:assert/strict');
const b = require('openvibe-shared/browser-harness');
const { needChrome, cookie, until, warm } = require('./helpers/chrome-input');
needChrome('warm-up Chrome');
// Every minify the server starts, and when. serve.js keeps its own reference from the moment it loads: this goes first.
const minify = require('openvibe-shared/minify');
const real = minify.minifyFile, calls = [];
minify.minifyFile = function (name, data) { calls.push({ name, at: Date.now() }); return real.call(this, name, data); };
const { boot, suite } = require('./helpers');
const t = suite('warm-up Chrome');
let h, browser, viewer;

t('boot', async () => {
    h = await boot();
    viewer = h.addUser('warmviewer', { display_name: 'Warm Viewer' });
    await h.ctx.sync();
    browser = await b.launch();
});

t('the warm-up minifies what the page loads, its scripts\' requests too; the check\'s own page then minifies nothing', async () => {
    assert.equal(calls.length, 0, 'a fresh server: nothing minified yet');
    await warm(browser, `${h.base}/`, { token: viewer.token });
    const warmed = calls.length;
    assert.ok(warmed > 0, 'the warm-up met a fresh server');
    const ctx = await browser.newContext();
    const page = await b.openPage(browser, ctx, { width: 1280, height: 800 });
    await cookie(page, 'ov_token', viewer.token, h.base);
    const from = Date.now();
    await page.goto(`${h.base}/`, { quietMs: 150, minMs: 0 });
    await until(page, `document.readyState === 'complete'`, { label: 'the page loaded' });
    const loaded = await page.evaluate(`performance.timeOrigin + performance.getEntriesByType('navigation')[0].loadEventEnd`);
    const during = calls.slice(warmed).filter((c) => c.at >= from && c.at <= loaded).map((c) => c.name);
    assert.deepEqual(during, [], 'minified while the check\'s page loaded');
    // The wallet's style, which one load asks for and the next does not (12-31: purse.css above, on a loaded runner): asked
    // for now, it was minified in the warm-up.
    const styled = calls.length;
    await until(page, `!!window.OpenVibePurse`, { label: 'the wallet\'s script ran' });
    await page.evaluate(`OpenVibePurse.icon('coins'), 1`);
    await until(page, `performance.getEntriesByType('resource').some((r) => r.name.includes('/purse.css') && r.responseEnd > 0)`, { label: 'the wallet\'s style came' });
    assert.deepEqual(calls.slice(styled).map((c) => c.name).filter((n) => n.endsWith('purse.css')), [], 'the wallet\'s style was warmed too');
    await page.close(); await ctx.dispose();
});

t.run(async () => { if (browser) await browser.close(); if (h && h.close) await h.close(); });
