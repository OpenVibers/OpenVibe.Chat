'use strict';
const assert = require('node:assert/strict');
const { boot } = require('./helpers');
const { openPage, freePort } = require('./helpers/browser');
const harness = require('openvibe-shared/browser-harness');
const { ids } = require('openvibe-contracts');
if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) {
    console.log('compare receipt: skipped (Chrome unavailable)'); process.exit(0);
}
(async () => {
    const port = await freePort(), origin = 'http://127.0.0.1:' + port;
    const h = await boot({ env: { PORT: String(port), CHAT_WEB_URL: origin, ALLOWED_ORIGINS: origin } }), ai = require('../server/ai/client');
    const user = h.addUser('reader', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(user.id));
    let browser;
    try {
        browser = await harness.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        for (const [width, scheme] of [[390, 'dark'], [390, 'light'], [1280, 'dark'], [1280, 'light']]) {
            const id = 'rcpt_01M9CXH5AGNBWFQHD272947E8N';
            let release;
            const pending = new Promise(r => { release = r; });
            ai._setComplete(async () => { await pending; throw Object.assign(new Error('Fixture refusal'), { refusal: { receipt_id: id, words: 'Fixture refusal' } }); });
            const turn = await h.http('POST', '/api/vibe/ask', { token: user.token, body: { fresh: true, message: 'Fixture', models: ['maker/one'] } });
            assert.equal(turn.status, 201);
            const room = h.base + '/vibe/' + turn.body.chat.slug;
            const ctx = await browser.newContext();
            const p = await openPage(browser, ctx, { width, height: 844, block: ['https://*', 'wss://*'] });
            await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
            await p.send('Network.setCookie', { name: 'ov_token', value: user.token, url: h.base });
            try {
                await p.goto(room);
                await harness.eventually(async () => assert.ok(await p.evaluate('!!document.querySelector(".vb-compare .vb-pulse")')));
                release();
                for (const refreshed of [true, false]) {
                    if (!refreshed) await p.goto(room);
                    const sel = 'a[href^="#compare-receipt-"]';
                    await harness.eventually(async () => assert.equal(await p.evaluate('document.querySelectorAll(' + JSON.stringify(sel) + ').length'), 1));
                    const b = await p.evaluate(`(() => { const a = document.querySelector('${sel}'); a.scrollIntoView({block:'center'}); a.focus(); const r = a.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2,h:r.height,w:r.width, right:r.right} })()`);
                    assert.ok(b.h >= 44 && b.w >= 44 && b.right <= width + 1, 'visible tap target fits this viewport');
                    if (width === 390) {
                        await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: b.x, y: b.y }] });
                        await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                    } else {
                        await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
                        await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
                    }
                    await harness.eventually(async () => assert.deepEqual(await p.evaluate(`(() => { const e=document.getElementById(location.hash.slice(1)); return e && [e.closest('details').open, e.textContent.includes('${id}'), e.querySelector('a').href]; })()`),
                        [true, true, 'https://ai.openvibe.services/v1/receipts/' + id]));
                }
            } finally { release(); await p.close(); await ctx.dispose(); }
        }
        console.log('compare receipt: 390 touch + 1280 keyboard, each dark and light; polling and reload passed');
    } finally { ai._reset(); if (browser) await browser.close(); await h.close(); if (globalThis.__ovChatTestDbClose) await globalThis.__ovChatTestDbClose(); }
})().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
