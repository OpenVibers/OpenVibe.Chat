'use strict';
/**
 * Vibe's model picker is Shared's (ov-ai-choice; 12-12, the owner: "model selector sucks and needs complete overhaul
 * and needs to function properly", "always use shared systems"): on a phone the chip opens the shared sheet with only
 * chat models, Compare caps at three (a fourth refused), the chip says "3 models", Vibe's send uses those models, and
 * a 390 px page does not scroll sideways. The answer settings live in their own small menu.
 */
const assert = require('node:assert/strict');
const b = require('openvibe-shared/browser-harness');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');
const { needChrome, until, click, cookie, warm } = require('./helpers/chrome-input');
needChrome('vibe compare Chrome');
const t = suite('vibe compare Chrome');
let h, browser, user;
t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    user = h.addUser('browser', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(user.id));
    browser = await b.launch();
    require('../server/ai/client')._setCatalog(async () => ({ models: [
        { slug: 'maker/one', name: 'One', family: 'Maker', kind: 'chat' }, { slug: 'maker/two', name: 'Two', family: 'Maker', kind: 'chat' },
        { slug: 'maker/three', name: 'Three', family: 'Maker', kind: 'chat' }, { slug: 'maker/four', name: 'Four', family: 'Maker', kind: 'chat' },
        { slug: 'bge-small', name: 'bge-small-en-v1.5', family: 'Local', kind: 'embedding' },
    ] }));
    // The first request of a fresh process minifies each asset (seconds under load): paid here, not in a page's ceiling.
    await warm(browser, `${h.base}/vibe?models=maker/one`, { token: user.token, width: 390, height: 844 });
});
t('the shared sheet: chat models only, Compare caps at three, no sideways page', async () => {
    const page = await b.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
    await cookie(page, 'ov_token', user.token, h.base);
    // The server-rendered page (not the messenger), as a compare link opens it.
    await page.goto(h.base + '/vibe?models=maker/one', { quietMs: 150, minMs: 0 });
    await click(page, '.vb-model-picker [data-ai-open]');
    await until(page, `!!document.querySelector('.ov-ai-switch')?.getClientRects().length`, { label: 'the shared sheet' });
    const NAMES = `[...document.querySelectorAll('.ov-ai-option strong')].map((e) => e.firstChild.textContent.trim())`;
    assert.deepEqual(await page.evaluate(NAMES), ['Auto', 'One', 'Two', 'Three', 'Four'], 'only chat models, Auto first');
    await click(page, '.ov-ai-switch');
    const option = (name) => page.evaluate(`[...document.querySelectorAll('.ov-ai-option')].findIndex((e) => e.textContent.includes(${JSON.stringify(name)}))`);
    for (const name of ['One', 'Two', 'Three']) await click(page, '.ov-ai-option', { nth: await option(name) });
    // A press on the refused fourth (it may not take pointer events, so no hit test).
    await click(page, '.ov-ai-option', { nth: await option('Four'), hitTest: false });
    await b.eventually(async () => assert.equal(await page.evaluate(`document.querySelector('.vb-model-picker [data-ai-label]').innerText`), '3 models'));
    // Compare lists models only (Auto stays a single choice), so the fourth model is the one refused.
    assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('.ov-ai-option[aria-disabled=true] strong')].map((e) => e.firstChild.textContent.trim())`), ['Four'], 'a fourth is refused');
    assert.equal(await page.evaluate('document.documentElement.scrollWidth'), 390);
    await page.close();
});
t('the answer settings have their own menu', async () => {
    const r = await fetch(`${h.base}/vibe`, { headers: { Cookie: `ov_token=${user.token}` } });
    const html = await r.text();
    assert.match(html, /<details class="vb-model-settings"><summary class="vb-model-settings-btn" aria-label="Answer settings"/);
    assert.match(html, /id="vb-system-prompt"/);
    assert.match(html, /id="vb-temperature"/);
    assert.ok(!/id="vb-model-sheet"|id="vb-model-compare"/.test(html), 'the old sheet is gone');
});
t('done', async () => { require('../server/ai/client')._setCatalog(null); await browser.close(); await h.close(); });
t.run();
