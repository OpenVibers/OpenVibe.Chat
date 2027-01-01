'use strict';
/**
 * "Your channel" on /logs/mine in a real Chrome, at 390 and 1280 px, dark and light: the first page's two choices and the
 * channel's own page with its switch. No sideways scroll; every choice and button at least 44 px tall; the words before
 * the press are on the page. SHOT_DIR=<dir> writes a picture of each.
 */
const assert = require('node:assert/strict');
const b = require('openvibe-shared/browser-harness');
const { needChrome, cookie, warm } = require('./helpers/chrome-input');
needChrome('archive room out Chrome');
const { boot, suite } = require('./helpers');

const t = suite('archive-room-out-chrome');
// Light is the Paper theme a visitor picks (the site's default look is dark).
const paper = require('openvibe-shared/builtin-themes').BUILTIN_THEMES.find((x) => x.id === 'paper');
const PICK = `localStorage.setItem('ov_theme', ${JSON.stringify(JSON.stringify({ id: paper.id, variables: paper.variables, at: Date.now() }))});`;
let h, browser, key;

t('boot: a proven channel', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat', CHAT_ARCHIVE_PAGES: '1', CHAT_LOGS_MINE_ROOMS: '1' } });
    const mine = require('../server/archive/mine');
    key = mine.newKey();
    const { code } = await require('../server/archive/room-claims').createRoomClaims(h.db).issue({ subjectId: mine.ownerOfKey(key), platform: 'kick', name: 'DeskOwner' });
    const r = await h.http('POST', '/internal/chat/moderation', { token: h.serviceToken(['chat.moderation.write']),
        body: { key: 'proof', action: 'relay-log', platform: 'kick', channel: 'deskstream', channel_name: 'Desk Stream', username: 'DeskOwner', message: code, owns_channel: true } });
    assert.equal(r.status, 200, r.text);
    browser = await b.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    await warm(browser, [`${h.base}/logs/mine`]);
});

t('the first page and the channel page fit, at 390 and 1280, dark and light', async () => {
    for (const [name, path] of [['mine', '/logs/mine'], ['room', '/logs/mine/room/kick/deskstream']]) for (const width of [390, 1280]) for (const scheme of ['light', 'dark']) {
        const ctx = await browser.newContext();
        const pg = await b.openPage(browser, ctx, { width, height: 900 });
        try {
            await pg.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
            if (scheme === 'light') await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: PICK });
            await cookie(pg, 'ov_logs_key', key, `${h.base}/logs/mine`);
            await pg.goto(`${h.base}${path}`, { quietMs: 200, minMs: 0 });
            await b.eventually(async () => assert.ok(await pg.evaluate(`document.readyState === 'complete' && !!document.querySelector('.ov-logs-form')`)));
            const m = await pg.evaluate(`(() => ({
                wide: document.documentElement.scrollWidth <= innerWidth,
                small: [...document.querySelectorAll('.ov-logs-form label:has(input[type=radio]), .ov-logs-form button')].map((e) => [e.textContent.trim(), Math.round(e.getBoundingClientRect().height)]).filter(([, px]) => px < 44),
                text: document.body.innerText,
                ground: (() => { const d = document.createElement('i'); d.style.color = 'var(--bg-primary)'; document.body.append(d); const [r, g, b] = getComputedStyle(d).color.match(/[0-9.]+/g).map(Number); d.remove(); return (r + g + b) / 3; })(),
            }))()`);
            const L = `${name} ${width}px ${scheme}`;
            assert.ok(m.wide, `no sideways scroll: ${L}`);
            assert.ok(scheme === 'light' ? m.ground > 160 : m.ground < 90, `the ${scheme} look (${m.ground}): ${L}`);
            assert.deepEqual(m.small, [], `44 px targets: ${L}`);
            if (name === 'mine') {
                assert.ok(/My name/.test(m.text) && /My channel/.test(m.text) && /a name or a channel is yours/.test(m.text), L);
                // Only the places where a code can prove a channel are offered for one; a name keeps all five.
                const places = (kind) => pg.evaluate(`(() => { document.querySelector('[name=kind][value=${kind}]').click(); return [...document.querySelectorAll('[name=platform]')].filter((i) => i.closest('label').offsetHeight).map((i) => i.value); })()`);
                assert.deepEqual(await places('room'), ['rs', 'kick', 'twitch'], `a channel: ${L}`);
                assert.deepEqual(await places('name'), ['rs', 'kick', 'twitch', 'youtube', 'guest'], `a name: ${L}`);
            }
            else assert.ok(/What goes/.test(m.text) && /What stays/.test(m.text) && /In the public log/.test(m.text) && /Out of the public log/.test(m.text), L);
            if (process.env.SHOT_DIR) {
                const { data } = await pg.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
                require('node:fs').writeFileSync(require('node:path').join(process.env.SHOT_DIR, `${name}-${width}-${scheme}.png`), Buffer.from(data, 'base64'));
            }
        } finally { await pg.close(); await ctx.dispose(); }
    }
});

t.run(async () => { if (browser) await browser.close(); if (h && h.close) await h.close(); });
