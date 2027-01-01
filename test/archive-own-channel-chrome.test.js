'use strict';
/**
 * Your own OpenVibe.Live channel on /logs/mine in a real Chrome, at 390 and 1280 px, dark and light, signed in: the row
 * under "Your channels" and the channel's own page with its two choices. No sideways scroll; the row, every choice and
 * button at least 44 px tall; the page says this is the public log only. SHOT_DIR=<dir> writes a picture of each.
 */
const assert = require('node:assert/strict');
const b = require('openvibe-shared/browser-harness');
const { needChrome, cookie, warm } = require('./helpers/chrome-input');
needChrome('archive own channel Chrome');
const { boot, suite } = require('./helpers');

const t = suite('archive-own-channel-chrome');
// Light is the Paper theme a visitor picks (the site's default look is dark).
const paper = require('openvibe-shared/builtin-themes').BUILTIN_THEMES.find((x) => x.id === 'paper');
const PICK = `localStorage.setItem('ov_theme', ${JSON.stringify(JSON.stringify({ id: paper.id, variables: paper.variables, at: Date.now() }))});`;
let h, browser, owner, channel;

t('boot: a signed-in streamer with a Live channel', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat', CHAT_ARCHIVE_PAGES: '1', CHAT_LOGS_MINE_ROOMS: '1' } });
    owner = h.addUser('deskowner', { subject: `usr_${'D'.repeat(26)}`, display_name: 'Desk Owner' });
    channel = h.addChannel(owner.id);
    await h.ctx.sync();
    browser = await b.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    await warm(browser, [`${h.base}/logs/mine`]);
});

t('the first page and the channel page fit, at 390 and 1280, dark and light', async () => {
    for (const [name, path] of [['mine', '/logs/mine'], ['room', `/logs/mine/room/openvibe/${channel}`]]) for (const width of [390, 1280]) for (const scheme of ['light', 'dark']) {
        const ctx = await browser.newContext();
        const pg = await b.openPage(browser, ctx, { width, height: 900 });
        try {
            await pg.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
            if (scheme === 'light') await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: PICK });
            await cookie(pg, 'ov_token', owner.token, `${h.base}/`);
            await pg.goto(`${h.base}${path}`, { quietMs: 200, minMs: 0 });
            await b.eventually(async () => assert.ok(await pg.evaluate(`document.readyState === 'complete' && !!document.querySelector('.ov-logs-form')`)));
            const m = await pg.evaluate(`(() => ({
                wide: document.documentElement.scrollWidth <= innerWidth,
                small: [...document.querySelectorAll('.ov-logs-form label:has(input[type=radio]), .ov-logs-form button, .ov-logs-rooms a')].map((e) => [e.textContent.trim(), Math.round(e.getBoundingClientRect().height)]).filter(([, px]) => px < 44),
                text: document.body.innerText,
                ground: (() => { const d = document.createElement('i'); d.style.color = 'var(--bg-primary)'; document.body.append(d); const [r, g, b] = getComputedStyle(d).color.match(/[0-9.]+/g).map(Number); d.remove(); return (r + g + b) / 3; })(),
            }))()`);
            const L = `${name} ${width}px ${scheme}`;
            assert.ok(m.wide, `no sideways scroll: ${L}`);
            assert.ok(scheme === 'light' ? m.ground > 160 : m.ground < 90, `the ${scheme} look (${m.ground}): ${L}`);
            assert.deepEqual(m.small, [], `44 px targets: ${L}`);
            if (name === 'mine') assert.ok(/Your channels/.test(m.text) && /@deskowner/.test(m.text) && /Yours on OpenVibe\.Live/.test(m.text), L);
            else assert.ok(/this is the public log only/.test(m.text) && /In the public log/.test(m.text) && /Out of the public log/.test(m.text), L);
            if (process.env.SHOT_DIR) {
                const { data } = await pg.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
                require('node:fs').writeFileSync(require('node:path').join(process.env.SHOT_DIR, `own-${name}-${width}-${scheme}.png`), Buffer.from(data, 'base64'));
            }
        } finally { await pg.close(); await ctx.dispose(); }
    }
});

t.run(async () => { if (browser) await browser.close(); if (h && h.close) await h.close(); });
