'use strict';
// A name in the chat opens the person's card (public/web/chat.js; 12-12, the owner on his phone: "can't tap name for
// menu"): Mention puts @name in the box, Message starts a conversation (POST /messages/new), Profile is their channel;
// an anonymous name offers Mention only; a tap elsewhere or Escape closes it. Skipped (exit 0) without Chrome.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('name-opens-person-chrome: skipped (no Chrome)');
    process.exit(0);
}
const chat = fs.readFileSync(path.join(__dirname, '..', 'public/web/chat.js'));
const css = fs.readFileSync(path.join(__dirname, '..', 'public/web/chat.css'));
const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/chat.css">
<body class="oc"><main style="padding:16px"><ul id="oc-feed">
<li class="oc-msg" data-id="1" data-user="7"><time class="oc-time">15:57</time> <a class="oc-name" href="https://openvibe.live/@HughMongous">HughMongous</a> <span class="oc-text">dude</span></li>
<li class="oc-msg" data-id="2" data-user="0"><time class="oc-time">19:49</time> <span class="oc-name oc-anon">anon27993</span> <span class="oc-text">woah</span></li>
</ul>
<form id="oc-compose" class="oc-compose" action="/send" method="post"><textarea id="oc-input" name="text"></textarea><button type="submit">Send</button></form></main>
<script>window.__OV_PAGE = { chat: {} };</script>
<script src="/chat.js"></script>`;
const server = http.createServer((req, res) => {
    if (req.url === '/chat.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(chat); }
    if (req.url === '/chat.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(css); }
    if (req.url.startsWith('/api/')) { res.writeHead(404, { 'content-type': 'application/json' }); return res.end('{}'); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
});
(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-chat-person-')) });
    const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 700 });
        await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 6000 });
        await wait(200);
        const card = () => p.evaluate(`(() => { const c = document.querySelector('.oc-person'); if (!c) return null; const r = c.getBoundingClientRect();
            return { head: c.querySelector('.oc-person-h').textContent, items: [...c.querySelectorAll('.ovk-pop-item')].map((i) => i.textContent), left: r.left, right: r.right, vw: innerWidth,
                form: (c.querySelector('form') || {}).action || null, user: (c.querySelector('form input[name=username]') || {}).value || null, href: (c.querySelector('a.ovk-pop-item') || {}).href || null }; })()`);
        await p.evaluate(`document.querySelector('a.oc-name').click(), true`);
        const c = await card();
        assert.ok(c, 'a tap on the name opens the card, and does not leave the page');
        assert.deepStrictEqual(c.items, ['Mention', 'Message', 'Profile'], `its three actions (${JSON.stringify(c)})`);
        assert.ok(/HughMongous@HughMongous/.test(c.head), 'name and @handle on top');
        assert.ok(/\/messages\/new$/.test(c.form) && c.user === 'HughMongous', 'Message starts a conversation with them');
        assert.strictEqual(c.href, 'https://openvibe.live/@HughMongous', 'Profile is their channel');
        assert.ok(c.left >= 8 && c.right <= c.vw - 8, 'inside the screen');
        await p.evaluate(`[...document.querySelectorAll('.oc-person .ovk-pop-item')].find((i) => i.textContent === 'Mention').click(), true`);
        assert.strictEqual(await p.evaluate(`document.getElementById('oc-input').value`), '@HughMongous ', 'Mention puts @name in the box');
        assert.strictEqual(await card(), null, 'and closes the card');
        await p.evaluate(`document.querySelector('.oc-anon').click(), true`);
        assert.deepStrictEqual((await card()).items, ['Mention'], 'an anonymous name offers Mention only');
        await p.evaluate(`document.body.dispatchEvent(new MouseEvent('click', { bubbles: true })), true`);
        assert.strictEqual(await card(), null, 'a tap elsewhere closes it');
        console.log('name-opens-person-chrome: a name opens Mention, Message and Profile; anonymous: Mention; closes on a tap elsewhere');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
