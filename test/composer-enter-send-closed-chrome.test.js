'use strict';
// Enter is Send (public/web/composer.js enterSends), so it waits while Send is closed, and the page's submit handlers
// decide even where the browser has no requestSubmit. Real Chrome against Chat's real pages:
// - A conversation closes Send while its line is on its way. Two quick Enters, the second before the server answers
//   (the answer is held by a stub until the test lets it go), stored the line twice; Ctrl+Enter, the shared box's own
//   key, stored it once. Now both store it once.
// - Without requestSubmit (Safari before 16) the rule called form.submit(), which skips every submit handler: a stream's
//   chat, which sends over its socket, posted the page to /channel/:name instead. Now the line goes as Send sends it, in
//   the stream's chat and in Global, and the page stays.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const b = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) { console.log('composer-enter-send-closed-chrome: skipped (no Chrome)'); process.exit(0); }
const { ids } = require('openvibe-contracts');
const { boot } = require('./helpers');
const fast = require('./helpers/browser');

const js = JSON.stringify;
const ENTER = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
// A slow server, under the page's control: every send of the conversation is counted and waits for __release().
const HOLD = `(() => { const f = window.fetch; window.__posts = 0; window.__held = [];
    window.__release = () => { window.__held.splice(0).forEach((go) => go()); return true; };
    window.fetch = function (u, o) {
        if (o && o.method === 'POST' && /\\/messages$/.test(String(u))) { window.__posts++; const self = this, args = arguments; return new Promise((go) => window.__held.push(go)).then(() => f.apply(self, args)); }
        return f.apply(this, arguments);
    }; })();`;
// A browser without requestSubmit (Safari before 16).
const NO_REQUEST_SUBMIT = 'delete HTMLFormElement.prototype.requestSubmit;';

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-enter-closed-'));
    const port = await fast.freePort();
    const h = await boot({ env: { PORT: String(port), ALLOWED_ORIGINS: `http://127.0.0.1:${port}`, CHAT_WEB_URL: `http://127.0.0.1:${port}` } });
    let browser = null;
    try {
        const chat = require('../server/chat/chat-server');
        let tick = Date.now();
        chat._testNow = () => tick;   // the flood limits count by this clock: each send is a minute after the one before
        require('../server/chat/emotes-routes')._fetchJSON = async () => ({});
        const me = h.addUser('closedann', { subject: ids.newId('user') });
        const them = h.addUser('closedbob', { display_name: 'Closed Bob', subject: ids.newId('user') });
        for (const u of [me, them]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
        const c = await require('../server/chat/dm').getOrCreateDirect(me.id, them.id);
        const conv = c && typeof c === 'object' ? c.id : c;
        browser = await b.launch({ tmpDir: tmp, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });

        const open = async (url, initScript) => {
            const p = await fast.openPage(browser, null, { width: 1280, height: 860, initScript });
            await p.send('Network.setCookie', { name: 'ov_token', value: me.token, url: h.base });
            await p.goto(`${h.base}${url}`, { maxMs: 12000 });
            assert.ok(await fast.waitFor(p, `!!document.querySelector('form.ovc-v2#oc-compose #oc-input:not(:disabled)') && !!window.OpenVibeComposer`, { timeout: 12000 }), `${url}: the box is ready`);
            return p;
        };
        const write = async (p, text) => {
            await p.evaluate(`(() => { const i = document.getElementById('oc-input'); i.focus(); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
            await p.send('Input.insertText', { text });
        };
        const enter = async (p, modifiers = 0) => {
            for (const type of ['rawKeyDown', 'char', 'keyUp']) await p.send('Input.dispatchKeyEvent', { type, modifiers, ...ENTER, text: type === 'char' ? '\r' : undefined });
        };
        const stored = async (words) => (await h.db.get('SELECT COUNT(*) AS n FROM dm_messages WHERE conversation_id = ? AND message = ?', [conv, words])).n;

        // A conversation: Enter twice while the first send is on its way is one line, as Ctrl+Enter and Send are.
        for (const key of ['enter', 'mod-enter']) {
            const p = await open(`/messages/${conv}`, HOLD);
            try {
                await p.evaluate(`(OpenVibeComposer.setPrefs({ send_key: ${js(key)} }), true)`);
                const words = `Sent once by ${key}`;
                await write(p, words);
                await enter(p, key === 'mod-enter' ? 2 : 0);
                assert.ok(await fast.waitFor(p, 'window.__posts === 1', { timeout: 4000 }), `${key}: the first Enter sends`);
                assert.strictEqual(await p.evaluate(`document.querySelector('#oc-compose [data-ovt-send]').disabled`), true, `${key}: Send is closed while the line is on its way`);
                await enter(p, key === 'mod-enter' ? 2 : 0);
                assert.strictEqual(await p.evaluate('window.__posts'), 1, `${key}: a second Enter before the answer does not send again`);
                await p.evaluate('window.__release()');
                assert.ok(await fast.waitFor(p, `document.getElementById('oc-input').value === ''`, { timeout: 8000 }), `${key}: the answer empties the box`);
                assert.strictEqual(await p.evaluate('window.__posts'), 1, `${key}: one send in all`);
                assert.strictEqual(await stored(words), 1, `${key}: the line is stored once`);
                // Send open again: the next Enter sends.
                await write(p, `${words}, then again`);
                await enter(p, key === 'mod-enter' ? 2 : 0);
                assert.ok(await fast.waitFor(p, 'window.__posts === 2', { timeout: 4000 }), `${key}: once the answer is in, Enter sends again`);
                await p.evaluate('window.__release()');
                assert.ok(await fast.waitFor(p, `document.getElementById('oc-input').value === ''`, { timeout: 8000 }), `${key}: and that line goes too`);
                assert.strictEqual(await stored(`${words}, then again`), 1, `${key}: stored once`);
            } finally { await p.close(); }
        }

        // No requestSubmit: the page's own send still decides (the stream's chat over its socket, Global over its socket).
        // (The stream's box opens only once its socket has confirmed who this is: open() waits for that.)
        for (const [name, url] of [['stream chat', `/channel/${them.username}`], ['Global', '/']]) {
            const p = await open(url, NO_REQUEST_SUBMIT);
            try {
                assert.strictEqual(await p.evaluate('typeof HTMLFormElement.prototype.requestSubmit'), 'undefined', `${name}: a browser without requestSubmit`);
                await p.evaluate(`(OpenVibeComposer.setPrefs({ send_key: 'enter' }), true)`);   // the person's key is kept: back to Enter
                await p.evaluate(`window.__at = location.href; window.__stayed = true; addEventListener('pagehide', () => { window.__stayed = false; }); true`);
                const words = `No requestSubmit in the ${name}`;
                await write(p, words);
                await enter(p);
                tick += 60000;
                const landed = await fast.waitFor(p, `window.__stayed === true && document.getElementById('oc-feed').textContent.includes(${js(words)}) && document.getElementById('oc-input').value === ''`, { timeout: 8000 })
                    .catch(() => false);
                const where = await p.evaluate(`({ url: location.href, stayed: window.__stayed === true, value: (document.getElementById('oc-input') || {}).value, title: document.title })`).catch((e) => ({ gone: String(e) }));
                assert.ok(landed, `${name}: Enter sends as Send does and the page stays: ${js(where)}`);
            } finally { await p.close(); }
        }
        console.log('composer-enter-send-closed-chrome: ok');
    } finally {
        if (browser) await browser.close().catch(() => {});
        fs.rmSync(tmp, { recursive: true, force: true });
        await (h.close ? h.close() : null);
    }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
