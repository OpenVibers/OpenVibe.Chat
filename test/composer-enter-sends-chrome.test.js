'use strict';
// Enter sends in every Chat box, and Send fits a thumb (found trying reply-to-anything as a person, Chat #1259): in a
// stream's chat (/channel/:name, channel-embed.js) Enter made a new line while Global and rooms sent, and Global's Send
// measured 35 px under a finger as it sprang in. Real Chrome against Chat's real pages and sockets: Global, a room and a
// stream's chat, by touch at 390 px and by pointer and keyboard at 1280 px, dark and light. In each: Enter sends and
// Shift+Enter makes a new line; with the person's send key on Ctrl+Enter the other way round; letters still being made
// by an input method, an open slash list (Enter takes its row) and the open emoji panel never send. By touch at 320,
// 390 and 844x390 (a phone held sideways) every button of the bar is 44 px, Send too from the first letter, and the
// bar keeps its height.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const b = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) { console.log('composer-enter-sends-chrome: skipped (no Chrome)'); process.exit(0); }
const { ids } = require('openvibe-contracts');
const { boot } = require('./helpers');
const fast = require('./helpers/browser');

const js = JSON.stringify;
const ENTER = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
// The bar's height by touch with a letter in the box, measured 12-29 (Global, a room and the stream's chat alike): Send
// fitting a thumb must not make it taller. A phone 77 px, held sideways 73 px; the box in it 46 px (44 px while empty).
const DOCK = { phone: 77, sideways: 73 };

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-enter-sends-'));
    const port = await fast.freePort();
    const h = await boot({ env: { PORT: String(port), ALLOWED_ORIGINS: `http://127.0.0.1:${port}`, CHAT_WEB_URL: `http://127.0.0.1:${port}` } });
    let browser = null;
    try {
        const rooms = require('../server/rooms/rooms');
        const chat = require('../server/chat/chat-server');
        let tick = Date.now();
        chat._testNow = () => tick;   // the flood limits count by this clock: each send is a minute after the one before
        require('../server/chat/emotes-routes')._fetchJSON = async () => ({});   // no third-party emotes from the box
        const me = h.addUser('enterperson', { subject: ids.newId('user') });
        const owner = h.addUser('channelstar', { display_name: 'Channel Star', subject: ids.newId('user') });
        for (const u of [me, owner]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
        await rooms.create(me, { name: 'Enter Corner', slug: 'enter-corner', topic: 'Keys' });
        browser = await b.launch({ tmpDir: tmp, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        const places = [['Global', '/'], ['room', '/r/enter-corner'], ['stream chat', '/channel/channelstar']];
        const report = [];
        for (const [ci, [width, height]] of [[390, 844], [1280, 860]].entries()) {
            const touch = width < 700;
            for (const [pi, [name, url]] of places.entries()) {
                const theme = (ci + pi) % 2 ? 'light' : 'dark';
                const cell = `${name} ${width} px ${theme}${touch ? ' touch' : ''}`;
                const p = await fast.openPage(browser, null, { width, height });
                try {
                    await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
                    await p.send('Network.setCookie', { name: 'ov_token', value: me.token, url: h.base });
                    await p.goto(`${h.base}${url}?theme=${theme === 'dark' ? 'vibe' : 'paper'}`, { maxMs: 12000 });
                    assert.ok(await fast.waitFor(p, `!!document.querySelector('form.ovc-v2#oc-compose #oc-input:not(:disabled)') && !!window.OpenVibeComposer`, { timeout: 12000 }), `${cell}: the box is ready`);
                    assert.strictEqual(await p.evaluate(`matchMedia('(pointer: coarse)').matches`), touch, `${cell}: a finger or a pointer`);
                    // Every send of the box, however it was asked for (Enter, Ctrl+Enter, the button).
                    await p.evaluate(`window.__sends = 0; addEventListener('submit', (e) => { if (e.target.id === 'oc-compose') window.__sends++; }, true); true`);
                    const sends = () => p.evaluate('window.__sends');
                    const value = () => p.evaluate(`document.getElementById('oc-input').value`);
                    const prefs = (o) => p.evaluate(`(OpenVibeComposer.setPrefs(${js(o)}), true)`);
                    const write = async (text) => {
                        await p.evaluate(`(() => { const i = document.getElementById('oc-input'); i.focus(); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
                        await p.send('Input.insertText', { text });
                    };
                    // modifiers: 2 Ctrl, 8 Shift (CDP)
                    const enter = async (modifiers = 0) => {
                        for (const type of ['rawKeyDown', 'char', 'keyUp']) await p.send('Input.dispatchKeyEvent', { type, modifiers, ...ENTER, text: type === 'char' ? '\r' : undefined });
                    };
                    const escape = async () => {
                        for (const type of ['rawKeyDown', 'keyUp']) await p.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
                    };
                    const lands = async (words, how) => {
                        tick += 60000;
                        const seen = await fast.waitFor(p, `document.getElementById('oc-feed').textContent.includes(${js(words)}) && document.getElementById('oc-input').value === ''`, { timeout: 8000 });
                        assert.ok(seen, `${cell}: ${how} sends: ${js({ sends: await sends(), value: await value(), note: await p.evaluate(`document.querySelector('#oc-channel-note, .oc-live-error')?.textContent || ''`) })}`);
                    };
                    await prefs({ send_key: 'enter' });

                    // Enter sends; Shift+Enter makes a new line.
                    await write(`Enter from the ${cell}`);
                    await enter();
                    await lands(`Enter from the ${cell}`, 'Enter');
                    assert.strictEqual(await sends(), 1, `${cell}: one Enter is one send`);
                    await write('first line');
                    await enter(8);
                    assert.strictEqual(await value(), 'first line\n', `${cell}: Shift+Enter makes a new line`);
                    // Letters still being made by an input method (isComposing, or Chrome's 229 for it) are not a send.
                    for (const init of ['{ isComposing: true }', '{ keyCode: 229 }']) {
                        await p.evaluate(`document.getElementById('oc-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...${init} }))`);
                    }
                    assert.strictEqual(await sends(), 1, `${cell}: Enter while an input method composes does not send`);
                    // An open list on the box takes Enter: its row is chosen (here the box's own settings, which take the slash
                    // word away and open), nothing is sent.
                    await write('/settin');
                    assert.ok(await fast.waitFor(p, `document.getElementById('oc-input').getAttribute('aria-expanded') === 'true'`, { timeout: 3000 }), `${cell}: the slash list is open`);
                    await enter();
                    assert.ok(await fast.waitFor(p, `document.getElementById('oc-input').value === '' && document.getElementById('oc-input').getAttribute('aria-expanded') !== 'true'`, { timeout: 2000 }), `${cell}: Enter takes the row from the list: ${js(await value())}`);
                    assert.strictEqual(await sends(), 1, `${cell}: Enter on an open list does not send`);
                    const sheet = `[...document.querySelectorAll('.ovw')].some((w) => w.getClientRects().length && w.contains(document.activeElement))`;
                    assert.ok(await fast.waitFor(p, sheet, { timeout: 4000 }), `${cell}: the row it took opened the box's settings`);
                    await escape();
                    assert.ok(await fast.waitFor(p, `![...document.querySelectorAll('.ovw')].some((w) => w.getClientRects().length)`, { timeout: 3000 }), `${cell}: the settings close again`);
                    // The open emoji panel: Enter there is the panel's, never a send.
                    await p.evaluate(`document.querySelector('#oc-compose .ovt-c-tools > button[aria-label="Emoji"]').click()`);
                    assert.ok(await fast.waitFor(p, `(() => { const e = document.querySelector('#oc-compose .ovc-emoji'); return !!e && !e.hidden && e.contains(document.activeElement); })()`, { timeout: 4000 }), `${cell}: the emoji panel is open: ${js(await p.evaluate(`(() => { const e = document.querySelector('#oc-compose .ovc-emoji'); const a = document.activeElement; return { panel: !!e, hidden: e && e.hidden, active: a && (a.className || a.tagName), dialogs: [...document.querySelectorAll('dialog[open], [role=dialog]')].map((d) => d.className + ':' + d.hidden) }; })()`))}`);
                    await enter();
                    assert.strictEqual(await sends(), 1, `${cell}: Enter in the emoji panel does not send`);
                    await escape();

                    if (!touch) {
                        // The person's send key the other way round: Enter is a new line, Ctrl+Enter sends.
                        await prefs({ send_key: 'mod-enter' });
                        await write('Ctrl+Enter sends');
                        await enter();
                        assert.strictEqual(await value(), 'Ctrl+Enter sends\n', `${cell}: with Ctrl+Enter to send, Enter makes a new line`);
                        assert.strictEqual(await sends(), 1, `${cell}: and does not send`);
                        await enter(2);
                        await lands('Ctrl+Enter sends', 'Ctrl+Enter');
                        await prefs({ send_key: 'enter' });
                    }

                    // Every button of the bar is 44 px; under a finger Send too, from the first letter; the bar keeps its height.
                    const sizes = touch ? [[320, 640, 'phone'], [390, 844, 'phone'], [844, 390, 'sideways']] : [[width, height, null]];
                    for (const [w, hh, kind] of sizes) {
                        if (touch) {
                            await p.send('Emulation.setDeviceMetricsOverride', { width: w, height: hh, deviceScaleFactor: 1, mobile: true });
                            await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
                        }
                        // An empty box, Send off and still; then one letter, and Send measured on the very next frame.
                        await p.evaluate(`(() => { const i = document.getElementById('oc-input'); i.focus(); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true }));
                            window.__first = null; i.addEventListener('input', () => requestAnimationFrame(() => { const r = document.querySelector('#oc-compose [data-ovt-send]').getBoundingClientRect(); window.__first = { w: r.width, h: r.height }; }), { once: true });
                            return new Promise((done) => setTimeout(done, 450)); })()`);
                        await p.send('Input.insertText', { text: 'k' });
                        const first = await fast.waitFor(p, 'window.__first', { timeout: 2000 });
                        // By pointer Send still springs in (the shared box's look); the bar is measured once it has.
                        if (!touch) await p.evaluate('Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))).then(() => true)');
                        const bar = await p.evaluate(`(() => { const d = document.querySelector('.oc-dock'), box = (n) => { const r = n.getBoundingClientRect(); return { w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 }; };
                            return { dock: box(d).h, box: box(d.querySelector('textarea')).h, sideways: document.documentElement.scrollWidth - innerWidth,
                                buttons: [...d.querySelectorAll('button')].filter((n) => n.getClientRects().length && getComputedStyle(n).visibility !== 'hidden' && !n.closest('.ovc-emoji, .ovc-pop'))
                                    .map((n) => ({ name: n.getAttribute('aria-label') || n.className, ...box(n) })) }; })()`);
                        const at = `${cell} at ${w}x${hh}`;
                        report.push(`${at}: Send at the first letter ${Math.round(first.w)}x${Math.round(first.h)}, bar ${bar.dock} px, box ${bar.box} px`);
                        assert.ok(bar.buttons.length >= 2 && bar.buttons.every((x) => x.w >= 44 && x.h >= 44), `${at}: every button of the bar is 44 px: ${js(bar.buttons)}`);
                        if (touch) {
                            assert.ok(first.w >= 44 && first.h >= 44, `${at}: Send is 44 px under a finger from the first letter: ${js(first)}`);
                            assert.ok(bar.dock <= DOCK[kind] && bar.box <= 46, `${at}: the bar keeps its height: ${js(bar)}`);
                        }
                        assert.ok(bar.sideways <= 0, `${at}: nothing scrolls sideways`);
                    }
                } finally { await p.close(); }
            }
        }
        console.log('composer-enter-sends-chrome:\n  ' + report.join('\n  '));
    } finally {
        if (browser) await browser.close().catch(() => {});
        fs.rmSync(tmp, { recursive: true, force: true });
        await (h.close ? h.close() : null);
    }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
