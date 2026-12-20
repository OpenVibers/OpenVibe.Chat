'use strict';
/**
 * A conversation's header on a phone (12-12, the owner's phone in the menu's Chat: "make more compact … size and align
 * better"): one row no taller than 56 px; the back, avatar, call and "more" on one centre line; the call and "more" the
 * same size; a compact avatar; no @handle under a name that already says it. Polish C1 (12-20): no Opens/Seen line,
 * and a long name/state truncates on the one row instead of overlapping the tools.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
let chromium;
try { ({ chromium } = require('/home/workstation/openvibe/work/OpenVibe.Games/node_modules/playwright')); } catch { /* optional browser harness */ }
if (!chromium || !fs.existsSync('/usr/bin/google-chrome')) { console.log('dm head Chrome: skipped (Chrome unavailable)'); process.exit(0); }
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('dm-head-chrome');
// The page's own scripts keep its frames busy, so Playwright's stability wait for the header never settles in
// headless mobile Chrome; poll for the rendered header from Node instead (the header is server-rendered).
const untilHead = async (pg) => {
    // Present in the server HTML at once; settled (styles applied, one compact row) a moment later.
    const end = Date.now() + 30000;
    while (Date.now() < end) {
        const h = await pg.evaluate(() => { const e = document.querySelector('.oc-page-head'); return e ? e.getBoundingClientRect().height : 0; }).catch(() => 0);
        if (h > 0 && h <= 56) return true;
        await new Promise((r) => setTimeout(r, 250));
    }
    return false;
};
let h, me, them, conv, browser;

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat', CHAT_CALLS: '1' } });
    me = h.addUser('alice', { subject: ids.newId('user') });
    them = h.addUser('finditfixitloooover', { subject: ids.newId('user'), display_name: 'FINDITFIXITLOOOOVER' });
    for (const u of [me, them]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
    // A long state line under the name (polish C1): it must truncate on its one line, not wrap the header taller
    // and crowd the name into Call/More.
    h.netPresence.rows.set(them.subject_id, { subject: them.subject_id, state: 'online', status_text: 'building the thing in the workshop all afternoon' });
    const c = await require('../server/chat/dm').getOrCreateDirect(me.id, them.id);
    conv = { id: c && typeof c === 'object' ? c.id : c };
    browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
});

t('the header is one compact, centred row', async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    await ctx.addCookies([{ name: 'ov_token', value: me.token, url: h.base }]);
    const pg = await ctx.newPage();
    await pg.goto(`${h.base}/messages/${conv.id}`, { waitUntil: 'commit' });
    assert.ok(await untilHead(pg), 'the DM header renders and settles to one compact row');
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

t('no opens line; the name truncates instead of overlapping the tools (polish C1)', async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    await ctx.addCookies([{ name: 'ov_token', value: me.token, url: h.base }]);
    const pg = await ctx.newPage();
    await pg.goto(`${h.base}/messages/${conv.id}`, { waitUntil: 'commit' });
    assert.ok(await untilHead(pg), 'the DM header renders and settles to one compact row');
    const m = await pg.evaluate(() => {
        const box = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, h: b.height }; };
        const head = document.querySelector('.oc-page-head');
        return { stats: !!document.querySelector('#oc-dm-stats'), opensText: document.body.innerText.includes('Opens:'),
            id: box(head && head.querySelector('.oc-page-id')), tools: box(head && head.querySelector('.oc-page-tools')),
            sub: box(head && head.querySelector('.oc-page-sub')), scrollW: document.documentElement.scrollWidth };
    });
    await ctx.close();
    assert.equal(m.stats, false, 'the Opens/Seen line is gone from the DM page');
    assert.equal(m.opensText, false, 'no Opens: text anywhere on the page');
    assert.ok(m.id && m.tools && m.id.right <= m.tools.left + 1, `the name block ends before the tools, never under them (${m.id && Math.round(m.id.right)} vs ${m.tools && Math.round(m.tools.left)})`);
    assert.ok(m.sub && m.sub.h <= 20, `the state line stays on one line (${m.sub && Math.round(m.sub.h)} px)`);
    assert.ok(m.scrollW <= 390, `nothing is wider than the phone (${m.scrollW})`);
});

t.run(async () => { if (browser) await browser.close(); if (h && h.close) await h.close(); });
