'use strict';
/**
 * Logs, the rail's place (server/web/logs-tool.js, public/web/logs-tool.js), in a real Chrome over a public room of 50,000
 * lines: at 390 and 1280 px, dark and light, no sideways scroll and every control 44 px tall; "/" puts the cursor in the
 * field, a search draws its lines in place with the word lit, in under 300 ms from the press (measured in the page, from the
 * Enter key to the first line drawn; the best of three presses, for a word in 200 lines and for a word in every line, judged
 * while the machine has a core for each thing running);
 * older lines come under the ones there as the end comes near, none twice; ↓ goes into the lines and Enter opens one.
 * SHOT_DIR=<dir> writes a picture of each size and look.
 */
const assert = require('node:assert/strict');
const b = require('openvibe-shared/browser-harness');
const { needChrome, warm, type, press } = require('./helpers/chrome-input');
needChrome('logs tool Chrome');
const { boot, suite } = require('./helpers');

const t = suite('logs-tool-chrome');
const paper = require('openvibe-shared/builtin-themes').BUILTIN_THEMES.find((x) => x.id === 'paper');
const PICK = `localStorage.setItem('ov_theme', ${JSON.stringify(JSON.stringify({ id: paper.id, variables: paper.variables, at: Date.now() }))});`;
const SA = 'usr_' + 'P'.repeat(26);
const LINES = 50000;
let h, browser;

const key = (pg, k, code, vk, text) => pg.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, ...(text ? { text } : {}) })
    .then(() => pg.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }));
// Enter as a person types it (with its character), so the field's form is sent.
const enter = (pg) => key(pg, 'Enter', 'Enter', 13, '\r');
const until = (pg, expr, timeout = 15000) => b.eventually(async () => assert.ok(await pg.evaluate(expr), expr), { timeout });

t(`boot: a public room of ${LINES} lines`, async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat', CHAT_ARCHIVE_PAGES: '1' } });
    const db = require('../server/db/database');
    await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (9901, ?, ?, ?)', ['alicepine', 'Alice Pine', SA]);
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id) VALUES (9921, 'pine-room', 'Pine Room', 'community', 'public', 9901, NULL)");
    // Fifty days of lines, a minute apart; one in 250 has the rare word (200 lines: four pages), every one the common word.
    await db.run(`INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted)
        SELECT 100000 + g, 9921, 9901, ?, 'pineline ' || g || ' about the weather' || CASE WHEN g % 250 = 0 THEN ' needlepine' ELSE '' END,
            to_char(timestamp '2026-12-30 23:00:00' - g * interval '1 minute', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 0
        FROM generate_series(1, ${LINES}) g`, [SA]);
    await db.run('ANALYZE room_messages');
    browser = await b.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    await warm(browser, [`${h.base}/logs/look`]);
});

t('at 390 and 1280, dark and light: fits, 44 px targets, the search in under 300 ms, older lines without end, the keyboard', async () => {
    for (const width of [1280, 390]) for (const scheme of ['dark', 'light']) {
        const ctx = await browser.newContext();
        const pg = await b.openPage(browser, ctx, { width, height: width > 800 ? 900 : 844 });
        const L = `${width}px ${scheme}`;
        try {
            await pg.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
            if (scheme === 'light') await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: PICK });
            await pg.goto(`${h.base}/logs/look`, { quietMs: 200, minMs: 0 });
            await until(pg, `document.readyState === 'complete' && document.querySelectorAll('.oc-logs .ov-logs-line[tabindex]').length === 50`);
            const m = await pg.evaluate(`(() => ({
                wide: document.documentElement.scrollWidth <= innerWidth,
                small: [...document.querySelectorAll('.oc-logs-field, .oc-logs-go, .oc-logs-pub, .oc-logs-more, .oc-rail-logs')].filter((e) => e.getClientRects().length)
                    .map((e) => [e.className, Math.round(e.getBoundingClientRect().height), Math.round(e.getBoundingClientRect().width)]).filter(([, hh, ww]) => hh < 44 || ww < 44),
                rail: !!document.querySelector('.oc-rail-logs') && document.querySelector('.oc-rail-logs').getClientRects().length > 0,
                ground: (() => { const d = document.createElement('i'); d.style.color = 'var(--bg-primary)'; document.body.append(d); const [r, g, b] = getComputedStyle(d).color.match(/[0-9.]+/g).map(Number); d.remove(); return (r + g + b) / 3; })(),
            }))()`);
            assert.ok(m.wide, `no sideways scroll: ${L}`);
            assert.deepEqual(m.small, [], `44 px targets: ${L}`);
            assert.equal(m.rail, width > 800, `the rail beside the log on a computer, the whole width on a phone: ${L}`);
            assert.ok(scheme === 'light' ? m.ground > 160 : m.ground < 90, `the ${scheme} look (${m.ground}): ${L}`);

            // "/" anywhere puts the cursor in the field.
            await pg.evaluate('document.activeElement && document.activeElement.blur(); true');
            await key(pg, '/', 'Slash', 191, '/');
            await until(pg, `document.activeElement === document.querySelector('[data-oc-logs-q]') && document.activeElement.value === ''`);

            // From the press to the first line drawn, in the page: the best of three.
            await pg.evaluate(`(() => { const box = document.querySelector('[data-oc-logs-lines]'), f = document.querySelector('[data-oc-logs-q]');
                window.__took = []; let t0 = 0;
                f.addEventListener('keydown', (e) => { if (e.key === 'Enter') t0 = performance.now(); }, true);
                new MutationObserver(() => { if (t0 && box.querySelector('.ov-logs-line mark')) { window.__took.push(performance.now() - t0); t0 = 0; } }).observe(box, { childList: true, subtree: true });
                return true; })()`);
            for (let i = 0; i < 6; i++) {
                await type(pg, '[data-oc-logs-q]', i < 3 ? 'needlepine' : 'weather');
                await enter(pg);
                await until(pg, `window.__took.length === ${i + 1}`);
                await pg.evaluate(`document.querySelector('[data-oc-logs-lines]').textContent = ''; true`);
            }
            const took = await pg.evaluate('window.__took'), rare = took.slice(0, 3), every = took.slice(3);
            const ms = (xs) => xs.map((x) => `${Math.round(x)} ms`).join(', ');
            console.log(`  ${L}: first lines from the press, ${LINES} lines: a word in 200 of them ${ms(rare)}; a word in every one ${ms(every)}`);
            // The budget is judged on a machine that has a core for each thing running: past that the clock measures the queue
            // for a core, not the tool (the numbers are printed either way).
            const busy = require('node:os').loadavg()[0] / require('node:os').cpus().length;
            if (busy > 1) console.log(`  ${L}: not judged, load ${busy.toFixed(1)} per core`);
            else {
                assert.ok(Math.min(...rare) < 300, `first results under 300 ms from the press, a word in 200 lines: ${ms(rare)} (${L})`);
                assert.ok(Math.min(...every) < 300, `first results under 300 ms from the press, a word in every line: ${ms(every)} (${L})`);
            }
            await type(pg, '[data-oc-logs-q]', 'needlepine');
            await enter(pg);
            await until(pg, `document.querySelectorAll('.oc-logs .ov-logs-line').length === 50 && !document.querySelector('.oc-logs[aria-busy]')`);
            assert.match(await pg.evaluate('location.search'), /q=needlepine/, 'the address keeps the words');
            assert.ok(await pg.evaluate(`[...document.querySelectorAll('.oc-logs .ov-logs-line')].every((li) => li.querySelector('mark') && li.querySelector('mark').textContent === 'needlepine')`), `every line has the word lit: ${L}`);

            // Older lines as the end comes near, under the ones there, none twice (the 200 lines with the word, 50 at a time).
            for (const want of [100, 150]) {
                await pg.evaluate(`(() => { const s = document.querySelector('.oc-page'); s.scrollTop = s.scrollHeight; return true; })()`);
                await until(pg, `document.querySelectorAll('.oc-logs .ov-logs-line').length >= ${want}`);
            }
            const ids = await pg.evaluate(`[...document.querySelectorAll('.oc-logs .ov-logs-line')].map((li) => li.id)`);
            assert.equal(new Set(ids).size, ids.length, `none twice: ${L}`);
            assert.ok(await pg.evaluate('document.documentElement.scrollWidth <= innerWidth'), `still no sideways scroll: ${L}`);

            if (process.env.SHOT_DIR) {
                await pg.evaluate(`document.querySelector('.oc-page').scrollTop = 0; true`);
                const { data } = await pg.send('Page.captureScreenshot', { format: 'png' });
                require('node:fs').writeFileSync(require('node:path').join(process.env.SHOT_DIR, `logs-${width}-${scheme}.png`), Buffer.from(data, 'base64'));
            }

            // ↓ from the field into the lines, ↓ to the next, Enter opens the line's own page.
            await pg.evaluate(`document.querySelector('[data-oc-logs-q]').focus(); true`);
            await key(pg, 'ArrowDown', 'ArrowDown', 40);
            await until(pg, `document.activeElement === document.querySelectorAll('.oc-logs .ov-logs-line')[0]`);
            await key(pg, 'ArrowDown', 'ArrowDown', 40);
            await until(pg, `document.activeElement === document.querySelectorAll('.oc-logs .ov-logs-line')[1]`);
            const ref = await pg.evaluate('document.activeElement.id');
            await press(pg, 'Enter');
            await until(pg, `location.pathname === '/logs/m/${ref}'`);
        } finally { await pg.close(); await ctx.dispose(); }
    }
});

t('the log cannot be read: older lines are asked for again after a pause, never at once without end; then it goes on; the field is one piece', async () => {
    const ctx = await browser.newContext();
    const pg = await b.openPage(browser, ctx, { width: 390, height: 844 });
    try {
        await pg.goto(`${h.base}/logs/look`, { quietMs: 200, minMs: 0 });
        await until(pg, `document.readyState === 'complete' && document.querySelectorAll('.oc-logs .ov-logs-line[tabindex]').length >= 50`);
        assert.equal(await pg.evaluate(`getComputedStyle(document.querySelector('[data-oc-logs-q]')).backdropFilter`), 'none', 'no glass of its own inside the field');
        await pg.evaluate(`(() => { const real = window.fetch; window.__asked = 0; window.__down = true;
            window.fetch = (u, o) => { if (!String(u).includes('part=1')) return real(u, o); window.__asked++; return window.__down ? Promise.reject(new Error('down')) : real(u, o); };
            document.querySelector('.oc-logs-foot').scrollIntoView(); })()`);
        await until(pg, 'window.__asked >= 1');
        await pg.evaluate('new Promise((r) => setTimeout(r, 2000))');
        assert.equal(await pg.evaluate('window.__asked'), 1, 'asked once, then it waits');
        const had = await pg.evaluate(`document.querySelectorAll('.oc-logs .ov-logs-line').length`);
        await pg.evaluate('window.__down = false; true');
        await until(pg, `document.querySelectorAll('.oc-logs .ov-logs-line').length > ${had}`);
    } finally { await pg.close(); await ctx.dispose(); }
});

t.run(async () => { if (browser) await browser.close(); if (h && h.close) await h.close(); });
