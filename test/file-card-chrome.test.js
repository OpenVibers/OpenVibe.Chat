'use strict';
// A chat message's files as the network's file card, in Chrome (plan "Files everywhere", step E1): at 390 and 1280 px,
// light and dark, nothing scrolls sideways, every press is at least 44 px on a phone, and the card the browser draws
// for a live message (file-card.js over Shared's ov-files.js) is the one the server sent.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const ui = require('../server/web/ui');
const refs = require('../server/rooms/attachments');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('Chrome required');
    console.log('file-card-chrome: skipped (no Chrome)');
    process.exit(0);
}
const web = path.join(__dirname, '..', 'public', 'web');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const row = (name, mime, size, kind) => refs.publicReference({ attachment_id: `att_01ARZ3NDEKTSV4RRFFQ69G5F${name.length.toString(36).toUpperCase().padStart(2, '0')}`, name, mime, size_bytes: size, kind, url: `https://openvibe.media/a/x/${name}` });
const csv = row('affected-accounts-2027-01-02.csv', 'text/csv', 48213, 'file');
const files = [[csv], [row('incident-report.pdf', 'application/pdf', 1830412, 'file')], [row('config.json', 'application/json', 2210, 'file'), row('logs.zip', 'application/zip', 9830412, 'file'), row('deploy.log', 'text/plain', 800, 'file')]];
const msg = (who, words, list) => `<li class="oc-msg"><time class="oc-time">12:0${files.indexOf(list)}</time> <a class="oc-name" href="#">${who}</a> <span class="oc-text">${words}</span>${ui.messageAttachments({ media_attachments: list })}</li>`;
const shots = process.env.OV_SHOTS_DIR || '';

(async () => {
    let chrome, base;
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, base);
        const asset = /^\/(web|shared)\/([\w.-]+\.(?:css|js))$/.exec(u.pathname);
        if (asset) {
            try {
                const data = fs.readFileSync(path.join(asset[1] === 'web' ? web : shared, asset[2]));
                res.writeHead(200, { 'content-type': asset[2].endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8' });
                return res.end(data);
            } catch { res.writeHead(404); return res.end(); }
        }
        const t = BUILTIN_THEMES.find((x) => x.id === u.searchParams.get('theme'));
        if (!t) { res.writeHead(404); return res.end(); }
        const vars = Object.entries(t.variables).map(([k, v]) => `${k}:${v}`).join(';');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html lang="en" data-theme-mode="${t.mode}"><head><meta name="viewport" content="width=device-width, initial-scale=1">
<style>:root{color-scheme:${t.mode};${vars}}</style><link rel="stylesheet" href="/web/chat.css"><link rel="stylesheet" href="/shared/ov-files.css">
<script src="/shared/ov-files.js" defer></script><script src="/web/file-card.js" defer></script><script src="/shared/ov-glyphs.js" defer></script></head>
<body><main style="padding:8px;max-width:760px"><style>.oc-feed{height:auto;max-height:none;overflow:visible;flex:none}</style><ul class="oc-feed" id="oc-feed">${msg('ann', 'here is the list', files[0])}${msg('bob', 'the report', files[1])}${msg('cy', 'everything from last night', files[2])}</ul></main></body></html>`);
    });
    try {
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${server.address().port}`;
        chrome = await h.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        for (const width of [390, 1280]) for (const theme of ['paper', 'vibe']) {
            const ctx = await chrome.newContext();
            let page;
            try {
                page = await h.openPage(chrome, ctx, { width, height: 900 });
                await page.goto(`${base}/?theme=${theme}`);
                await h.eventually(async () => assert.ok(await page.evaluate('!!(window.OVFiles && window.OCFileCard)')));
                const look = await page.evaluate(`(() => {
                    const d = document, card = d.querySelector('.ovfv-card');
                    const presses = [...d.querySelectorAll('.oc-attach a.ovfv-btn, .oc-attach button.ovfv-btn:not([hidden])')].filter((b) => b.getClientRects().length).map((b) => { const r = b.getBoundingClientRect(); return [b.textContent.trim(), Math.round(r.width), Math.round(r.height)]; });
                    return { overflow: d.documentElement.scrollWidth - innerWidth, wide: [...d.querySelectorAll('.oc-attach > *')].map((e) => e.getBoundingClientRect().right).every((r) => r <= innerWidth + 1),
                        cards: d.querySelectorAll('.ovfv-card').length, lines: d.querySelectorAll('.ovfv-line').length, bg: getComputedStyle(card).backgroundColor, color: getComputedStyle(card).color, presses };
                })()`);
                assert.ok(look.overflow <= 1 && look.wide, `${width} ${theme}: nothing scrolls sideways (${look.overflow})`);
                assert.deepEqual([look.cards, look.lines], [2, 3]);
                assert.notEqual(look.bg, look.color, 'the card wears the theme');
                if (width === 390) for (const [label, w, hh] of look.presses) assert.ok(w >= 44 && hh >= 44, `${label}: ${w}x${hh} on a phone`);
                // A live message: chat.js inserts OCFileCard.html(…) with OVFiles.draw; it is the server's markup.
                const live = await page.evaluate(`OCFileCard.html(${JSON.stringify(files[0])}, OVFiles.draw, (u) => u)`);
                assert.equal(live, ui.messageAttachments({ media_attachments: files[0] }).replace(/^<div class="oc-attach">|<\/div>$/g, ''));
                if (shots) {
                    const shot = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
                    fs.writeFileSync(path.join(shots, `file-card-${width}-${theme}.png`), Buffer.from(shot.data, 'base64'));
                }
            } finally { if (page) await page.close(); await ctx.dispose(); }
        }
        console.log('file-card-chrome: cards and lines at 390 and 1280, light and dark');
    } finally {
        if (chrome) await chrome.close();
        server.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
