'use strict';
/**
 * A conversation's header on a phone (12-12, the owner's phone in the menu's Chat: "make more compact … size and align
 * better"): one row no taller than 56 px; the back, avatar, call and "more" on one centre line; the call and "more" the
 * same size; a compact avatar; no @handle under a name that already says it.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
let chromium;
try { ({ chromium } = require('/home/workstation/openvibe/work/OpenVibe.Games/node_modules/playwright')); } catch { /* optional browser harness */ }
if (!chromium || !fs.existsSync('/usr/bin/google-chrome')) { console.log('dm head Chrome: skipped (Chrome unavailable)'); process.exit(0); }
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('dm-head-chrome');
let h, me, them, conv, browser;

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat', CHAT_CALLS: '1' } });
    me = h.addUser('alice', { subject: ids.newId('user') });
    them = h.addUser('finditfixitloooover', { subject: ids.newId('user'), display_name: 'FINDITFIXITLOOOOVER' });
    for (const u of [me, them]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
    const c = await require('../server/chat/dm').getOrCreateDirect(me.id, them.id);
    conv = { id: c && typeof c === 'object' ? c.id : c };
    browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
});

t('the header is one compact, centred row', async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    // This local header fixture does not need remote images, analytics or live connections.
    // Keep their availability from deciding whether the layout assertion can run.
    await ctx.route('**/*', route => new URL(route.request().url()).origin === h.base ? route.continue() : route.abort());
    await ctx.addCookies([{ name: 'ov_token', value: me.token, url: h.base }]);
    const pg = await ctx.newPage();
    await pg.goto(`${h.base}/messages/${conv.id}`, { waitUntil: 'load' });
    const m = await pg.evaluate(() => {
        const r = (s) => { const e = document.querySelector(s); if (!e) return null; const b = e.getBoundingClientRect(); return { top: b.top, h: b.height, w: b.width, mid: b.top + b.height / 2 }; };
        const sub = document.querySelector('.oc-page-head .oc-page-sub');
        return { head: r('.oc-page-head'), av: r('.oc-page-head .oc-av'), name: r('.oc-page-head h1'), call: r('.oc-page-head .oc-dm-call .oc-icon-btn'), more: r('.oc-page-head .oc-conv-more > summary'),
            back: r('.oc-page-head .oc-back'), sub: sub ? sub.textContent.trim() : '', subShown: !!(sub && sub.getBoundingClientRect().height) };
    });
    if (process.env.SHOT) await pg.screenshot({ path: process.env.SHOT, clip: { x: 0, y: 0, width: 390, height: 140 } });
    await ctx.close();
    if (process.env.SHOT) console.log(JSON.stringify(m));
    assert.ok(m.head && m.head.h <= 56, `the header is at most 56 px tall (was ${m.head && Math.round(m.head.h)})`);
    for (const k of ['av', 'call', 'more', 'back']) assert.ok(m[k] && Math.abs(m[k].mid - m.head.mid) <= 2, `${k} sits on the header's centre line (${m[k] && Math.round(m[k].mid)} vs ${Math.round(m.head.mid)})`);
    assert.ok(Math.abs(m.call.w - m.more.w) <= 1 && Math.abs(m.call.h - m.more.h) <= 1, `Call and More are the same size (${Math.round(m.call.w)}x${Math.round(m.call.h)} vs ${Math.round(m.more.w)}x${Math.round(m.more.h)})`);
    assert.ok(m.av.h <= 36, `a compact avatar (${Math.round(m.av.h)} px)`);
    assert.ok(!m.subShown || !/^@finditfixitloooover$/i.test(m.sub), 'no @handle repeating the name');
});

t.run(async () => { if (browser) await browser.close(); if (h && h.close) await h.close(); });
