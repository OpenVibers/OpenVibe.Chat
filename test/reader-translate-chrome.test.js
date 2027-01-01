'use strict';
// "Show chat in my language" on Global (public/web/chat.js inMyLang, server/chat/reader-translate.js), in Chrome: signed in
// (the app's toolbar) and as an anon (the plain page), 390 and 1280, light and dark. The switch is a 44 px button in the
// toolbar without a sideways scroll; pressed, a line's translation takes the original's place, the mark after it shows
// the original again, and the choice holds after a reload. "Merci !!" needs no model (the phrasebook).
// node --import ./test/helpers/pg-preload.mjs test/reader-translate-chrome.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { needChrome, click } = require('./helpers/chrome-input');
needChrome('reader-translate-chrome');
const b = require('openvibe-shared/browser-harness');
const { ids } = require('openvibe-contracts');
const { boot } = require('./helpers');
const { freePort } = require('./helpers/free-port');

// The page's socket: open and silent, so the feed is what the server drew.
const silentSocket = '(' + function () {
    window.__errs = []; window.addEventListener('error', (e) => window.__errs.push(String(e.message)));
    window.WebSocket = class { constructor() { this.readyState = 1; setTimeout(() => this.onopen && this.onopen(), 0); } send() {} close() {} };
}.toString() + ')();';
const look = (line) => `(() => {
    const btn = document.getElementById('oc-lang'), li = document.querySelector('li[data-id="${line}"]');
    const t = li && li.querySelector('.oc-text'), tr = li && li.querySelector('.oc-text-tr'), flip = li && li.querySelector('.oc-lang-flip');
    const r = btn && btn.getBoundingClientRect();
    return { shown: !!btn && !btn.hidden, pressed: btn && btn.getAttribute('aria-pressed'), w: r && r.width, h: r && r.height, right: r && r.right,
        width: innerWidth, overflow: document.documentElement.scrollWidth - innerWidth,
        original: t && !t.hidden ? t.textContent : null, mine: tr && !tr.hidden ? tr.textContent : null,
        flipHit: flip ? getComputedStyle(flip, '::after').width + ' ' + getComputedStyle(flip, '::after').height : null,
        flipPressed: flip && flip.getAttribute('aria-pressed'), colour: tr && getComputedStyle(tr).color, textColour: t && getComputedStyle(t).color };
})()`;

(async () => {
    let h, chrome;
    const scratch = globalThis.__ovChatTestDbReady || globalThis.__ovChatTestDb ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'ov-reader-tr-'));
    const standaloneDb = scratch ? { CHAT_PGLITE_DIR: path.join(scratch, 'db'), DATABASE_URL: '', DATABASE_DIRECT_URL: '' } : {};
    try {
        const launching = b.launch({ args: ['--no-proxy-server', '--lang=en-US', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        launching.catch(() => {});
        // The page's own address is an allowed origin, so its POST is not refused.
        const port = await freePort(), base = `http://127.0.0.1:${port}`;
        h = await boot({ env: { ...standaloneDb, PORT: String(port), CHAT_WEB_URL: base, ALLOWED_ORIGINS: base, CHAT_READER_TRANSLATION: '1', LIVE_TIMEOUT_MS: '15000' } });
        chrome = await launching;
        const me = h.addUser('reader', { subject: ids.newId('user') });
        await h.ctx.upsertUser(h.live.users.get(me.id));
        const line = (await h.db.get(`INSERT INTO chat_messages (user_id, username, message, message_type, is_global)
            VALUES (NULL, 'claire', 'Merci !!', 'chat', 1) RETURNING id`)).id;
        require('../server/chat/history-store').invalidate();
        for (const signedIn of [true, false]) for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
            const cell = `${signedIn ? 'signed in' : 'an anon'} at ${width} ${theme}`;
            const ctx = await chrome.newContext();
            const page = await b.openPage(chrome, ctx, { width, height: 844 });
            try {
                await page.send('Page.addScriptToEvaluateOnNewDocument', { source: silentSocket });
                await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
                if (signedIn) await page.send('Network.setCookie', { name: 'ov_token', value: me.token, url: h.base });
                await page.goto(h.base + '/', { maxMs: 15000, quietMs: 60 });
                let f;
                await b.eventually(async () => { f = await page.evaluate(look(line)); assert.ok(f.shown, cell + ': the switch is there ' + JSON.stringify(await page.evaluate('({ has: !!document.getElementById("oc-lang"), errors: window.__errs || [], langs: navigator.languages })'))); }, { timeout: 15000 });
                assert.equal(f.pressed, 'false', cell + ': off until pressed');
                assert.ok(f.w >= 44 && f.h >= 44 && f.right <= f.width, cell + ': a 44 px target inside the page ' + JSON.stringify(f));
                assert.ok(f.overflow <= 0, cell + ': no sideways scroll ' + JSON.stringify(f));
                assert.equal(f.original, 'Merci !!');
                await click(page, '#oc-lang');
                await b.eventually(async () => { f = await page.evaluate(look(line)); assert.equal(f.mine, 'Thanks!!', cell + ': in my language ' + JSON.stringify(f)); }, { timeout: 15000 });
                assert.equal(f.pressed, 'true');
                assert.equal(f.original, null, cell + ': in the original\'s place ' + JSON.stringify(f));
                assert.equal(f.flipHit, '44px 44px', cell + ': the mark is a 44 px target');
                assert.equal(f.colour, f.textColour, cell + ': the words keep the text colour of the theme');
                assert.ok((await page.evaluate(look(line))).overflow <= 0, cell + ': still no sideways scroll');
                await click(page, `li[data-id="${line}"] .oc-lang-flip`, { hitTest: false });
                await b.eventually(async () => { f = await page.evaluate(look(line)); assert.equal(f.original, 'Merci !!', cell + ': the original, one press'); }, { timeout: 15000 });
                assert.equal(f.flipPressed, 'true');
                await page.goto(h.base + '/', { maxMs: 15000, quietMs: 60 });
                await b.eventually(async () => { f = await page.evaluate(look(line)); assert.equal(f.mine, 'Thanks!!', cell + ': the choice holds after a reload'); }, { timeout: 15000 });
            } finally { try { await page.close(); } finally { await ctx.dispose(); } }
        }
        console.log('reader-translate-chrome: the switch fits at 390 and 1280, light and dark; the translation and the original are one press apart');
    } finally {
        if (chrome) await chrome.close();
        if (h) await h.close();
        if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
    }
})().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
