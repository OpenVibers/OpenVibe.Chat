'use strict';
/**
 * Vibe's model picker is Shared's (ov-ai-choice; 12-12, the owner: "model selector sucks and needs complete overhaul
 * and needs to function properly", "always use shared systems"): on a phone the chip opens the shared sheet with only
 * chat models, Compare caps at three (a fourth refused), the chip says "3 models", Vibe's send uses those models, and
 * a 390 px page does not scroll sideways. The answer settings live in their own small menu.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');
let chromium;
try { ({ chromium } = require('/home/workstation/openvibe/work/OpenVibe.Games/node_modules/playwright')); } catch { /* optional browser harness */ }
const t = suite('vibe compare Chrome');
if (!chromium || !fs.existsSync('/usr/bin/google-chrome')) { console.log('vibe compare Chrome: skipped (Chrome unavailable)'); process.exit(0); }
let h, browser, user;
t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    user = h.addUser('browser', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(user.id));
    browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
    require('../server/ai/client')._setCatalog(async () => ({ models: [
        { slug: 'maker/one', name: 'One', family: 'Maker', kind: 'chat' }, { slug: 'maker/two', name: 'Two', family: 'Maker', kind: 'chat' },
        { slug: 'maker/three', name: 'Three', family: 'Maker', kind: 'chat' }, { slug: 'maker/four', name: 'Four', family: 'Maker', kind: 'chat' },
        { slug: 'bge-small', name: 'bge-small-en-v1.5', family: 'Local', kind: 'embedding' },
    ] }));
});
t('the shared sheet: chat models only, Compare caps at three, no sideways page', async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await page.context().addCookies([{ name: 'ov_token', value: user.token, url: h.base }]);
    // The server-rendered page (not the messenger), as a compare link opens it.
    await page.goto(h.base + '/vibe?models=maker/one', { waitUntil: 'load' });
    await page.locator('.vb-model-picker [data-ai-open]').click();
    await page.locator('.ov-ai-switch').waitFor();
    const names = await page.locator('.ov-ai-option strong').evaluateAll((els) => els.map((e) => e.firstChild.textContent.trim()));
    assert.deepEqual(names, ['Auto', 'One', 'Two', 'Three', 'Four'], 'only chat models, Auto first');
    await page.locator('.ov-ai-switch').click();
    for (const name of ['One', 'Two', 'Three']) await page.locator('.ov-ai-option', { hasText: name }).first().click();
    await page.locator('.ov-ai-option', { hasText: 'Four' }).first().click({ force: true });
    assert.equal(await page.locator('.vb-model-picker [data-ai-label]').innerText(), '3 models');
    // Compare lists models only (Auto stays a single choice), so the fourth model is the one refused.
    assert.deepEqual(await page.locator('.ov-ai-option[aria-disabled=true] strong').evaluateAll((els) => els.map((e) => e.firstChild.textContent.trim())), ['Four'], 'a fourth is refused');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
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
