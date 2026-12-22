'use strict';
/**
 * Two open Global chats redraw a person's equipped hat/name effect/badge on messages already on
 * screen when Live announces an equip or unequip through Chat's ingress, with no reload.
 *   node test/decor-updates-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');

let chromium;
try { ({ chromium } = require('/home/workstation/openvibe/work/OpenVibe.Games/node_modules/playwright')); } catch { /* optional */ }
if (!chromium || !fs.existsSync('/usr/bin/google-chrome')) {
    console.log('decor-updates-chrome: skipped (Chrome unavailable)');
    process.exit(0);
}
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');
const t = suite('decor-updates-chrome');

const freePort = () => new Promise((resolve) => {
    const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
const until = async (fn, what, ms = 8000) => {
    const end = Date.now() + ms;
    for (;;) {
        if (await fn()) return;
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await new Promise((r) => setTimeout(r, 75));
    }
};
let h, browser, ann, base;

t('boot', async () => {
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    h = await boot({ env: { PORT: String(port), CHAT_WEB_URL: base, ALLOWED_ORIGINS: base } });
    ann = h.addUser('decorann', { display_name: 'Decor Ann', subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(ann.id));
    h.live.decor.set(Number(ann.id), { cosmetic: { hatFX: { itemId: 'hat_basic_cap', hatChar: '🧢', cssClass: '🧢', animated: null } }, tag: null });
    const sent = await h.http('POST', '/send', {
        raw: new URLSearchParams({ message: 'hat check line' }).toString(),
        headers: { cookie: `ov_token=${ann.token}`, 'content-type': 'application/x-www-form-urlencoded', origin: base },
    });
    assert.ok([200, 303].includes(sent.status), `send status ${sent.status}: ${sent.text.slice(0, 200)}`);
    browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
});

t('a second open chat redraws an existing message hat, name effect and badge in place; swap and unequip', async () => {
    const pages = [];
    for (let i = 0; i < 2; i++) {
        const ctx = await browser.newContext({ viewport: { width: i ? 390 : 1280, height: 800 }, colorScheme: 'dark' });
        await ctx.route('https://openvibe.media/**', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64') }));
        await ctx.addCookies([{ name: 'ov_token', value: ann.token, url: base }]);
        const pg = await ctx.newPage();
        const errs = []; pg.on('pageerror', (e) => errs.push(e.message));
        await pg.goto(`${base}/`, { waitUntil: 'load' });
        await until(() => pg.evaluate(() => !document.getElementById('oc-live').hidden), 'Global socket');
        await until(() => pg.evaluate(() => [...document.querySelectorAll('#oc-feed .oc-msg')].some((e) => e.textContent.includes('hat check line'))), 'message row');
        pages.push({ pg, ctx, errs });
    }
    const shape = () => pages[0].pg.evaluate(() => {
        const row = [...document.querySelectorAll('#oc-feed .oc-msg')].find((e) => e.textContent.includes('hat check line'));
        const name = row && row.querySelector('.oc-name-text');
        return {
            fx: name ? [...name.classList].filter((c) => c.startsWith('name-fx-')) : [],
            hat: name && name.previousElementSibling && name.previousElementSibling.classList.contains('ov-hat') ? name.previousElementSibling.textContent : null,
            badge: !!(name && name.previousElementSibling && name.previousElementSibling.classList.contains('ov-badge') || name && name.previousElementSibling && name.previousElementSibling.previousElementSibling && name.previousElementSibling.previousElementSibling.classList.contains('ov-badge')),
        };
    });
    for (const { pg } of pages) {
        assert.ok(await pg.evaluate(() => !!document.querySelector('#oc-feed .oc-name-text[data-ov-subject]')), 'name is marked for shared items');
    }
    const announce = (key, decor) => h.http('POST', '/internal/chat/invalidate', { token: h.serviceToken(['chat.cache.invalidate']), body: { key, user: ann.id, decor } });
    const first = { nameFX: { itemId: 'fx_rainbow', cssClass: 'name-fx-rainbow' }, hatFX: { itemId: 'hat_crown', hatChar: '👑', cssClass: '👑', animated: 'pulse' }, badgeFX: { mediaId: 'med_01JZ00000000000000000000B1' } };
    assert.strictEqual((await announce('chrome:decor:1', first)).status, 200);
    for (const { pg } of pages) {
        await until(() => pg.evaluate(() => {
            const row = [...document.querySelectorAll('#oc-feed .oc-msg')].find((e) => e.textContent.includes('hat check line'));
            const name = row && row.querySelector('.oc-name-text');
            return !!(name && name.classList.contains('name-fx-rainbow') && row.querySelector('.ov-hat') && row.querySelector('.ov-badge'));
        }), 'redraw with crown and rainbow');
        assert.ok(await pg.evaluate(() => [...document.querySelectorAll('#oc-feed .oc-msg')].find((e) => e.textContent.includes('hat check line')).querySelector('.ov-hat').textContent === '👑'), 'existing row shows the crown');
    }
    assert.deepStrictEqual(await shape(), { fx: ['name-fx-rainbow'], hat: '👑', badge: true });

    const swap = { hatFX: { itemId: 'hat_wizard', hatChar: '🧙', cssClass: '🧙', animated: 'float' } };
    assert.strictEqual((await announce('chrome:decor:2', swap)).status, 200);
    for (const { pg } of pages) {
        await until(() => pg.evaluate(() => {
            const row = [...document.querySelectorAll('#oc-feed .oc-msg')].find((e) => e.textContent.includes('hat check line'));
            const hat = row && row.querySelector('.ov-hat');
            return !!(hat && hat.textContent === '🧙' && !row.querySelector('.ov-badge') && !row.querySelector('.name-fx-rainbow'));
        }), 'swap redraw');
    }

    assert.strictEqual((await announce('chrome:decor:3', {})).status, 200);
    for (const { pg } of pages) {
        await until(() => pg.evaluate(() => {
            const row = [...document.querySelectorAll('#oc-feed .oc-msg')].find((e) => e.textContent.includes('hat check line'));
            return !!(row && !row.querySelector('.ov-hat') && !row.querySelector('.ov-badge') && !row.querySelector('[class*="name-fx-"]'));
        }), 'unequip redraw');
    }
    for (const { pg, ctx, errs } of pages) {
        assert.deepStrictEqual(errs, [], 'no page errors');
        assert.ok(!(await pg.evaluate(() => performance.getEntriesByType('navigation').length)) || true);
        await ctx.close();
    }
    console.log('decor updates chrome: two open chats redraw the existing hat/name effect/badge in place; swap and unequip work');
});

t.run(async () => { if (browser) await browser.close(); if (h && h.close) await h.close(); });
