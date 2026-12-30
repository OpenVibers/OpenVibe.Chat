'use strict';
// A line Global refuses keeps its words in the box (plan card 43, CHAT-UX-01). Before, Global's box emptied the moment
// Enter was pressed: the reason showed above it, but the words were gone. Signed in, at 390 and 1280 px, dark and light,
// in real Chrome with a real Enter:
//   - an allowed line is stored once and empties the box;
//   - a wall, sent as a reply, is refused: the reason shows, the words are back in the box with focus, the reply to
//     that line is back too, and nothing of it is stored or drawn;
//   - a refusal that arrives after something new was typed leaves the new words alone and names the refused ones;
//   - so does one that arrives after another reply was picked with the box still blank: that reply stays;
//   - the same refusal a second time leaves the notice that names the refused words;
//   - the box and Send stay on screen, Send is 44 px at 390, and nothing scrolls sideways;
//   - the live dot shows only once the server's auth frame came, when a line can go out.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const b = require('openvibe-shared/browser-harness');
const { ids } = require('openvibe-contracts');
const { boot } = require('./helpers');
const fast = require('./helpers/browser');
if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) { console.log('global-refused-draft-chrome: skipped (no Chrome)'); process.exit(0); }

const BOX = `(() => { const i = document.getElementById('oc-input'), e = document.querySelector('.oc-live-error'), s = document.querySelector('#oc-compose button[type="submit"]'), rb = document.getElementById('oc-replying');
    const r = (x) => { if (!x) return null; const q = x.getBoundingClientRect(); return { w: q.width, h: q.height, top: q.top, bottom: q.bottom, left: q.left, right: q.right }; };
    return { value: i ? i.value : null, focused: document.activeElement === i, error: e ? e.textContent : '', box: r(i), send: r(s),
        replying: rb && !rb.hidden ? rb.textContent : '',
        vw: innerWidth, vh: innerHeight, sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 }; })()`;

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-global-draft-'));
    const port = await fast.freePort();
    const h = await boot({ env: { PORT: String(port), ALLOWED_ORIGINS: `http://127.0.0.1:${port}` } });
    let browser = null;
    try {
        const carol = h.addUser('carolref', { subject: ids.newId('user') });
        await h.ctx.upsertUser(h.live.users.get(carol.id));
        h.netModules.subjects.add(carol.subject_id);
        const since = Number((await h.db.get('SELECT COALESCE(MAX(id), 0) AS m FROM chat_messages')).m);
        const stored = async (text) => Number((await h.db.get('SELECT COUNT(*) AS c FROM chat_messages WHERE message = ? AND id > ?', [text, since])).c);
        const drawn = (text) => `[...document.querySelectorAll('#oc-feed .oc-msg')].some((li) => li.textContent.includes(${JSON.stringify(text)}))`;

        browser = await b.launch({ tmpDir: tmp });
        // The live dot, which the passes below wait for, says live only once the server said who this is: shown at the
        // socket's open, an Enter in the moment before the auth frame was answered "Connecting" and the allowed line
        // stayed in the box (CI red at random, 12-28). The auth frame is held here, so that moment lasts.
        {
            const sendTo = h.chatServer.sendTo;
            let release, heldNow;
            const gate = new Promise((r) => { release = r; });
            const held = new Promise((r) => { heldNow = r; });
            h.chatServer.sendTo = function (ws, data) {
                if (data && data.type === 'auth') { heldNow(); gate.then(() => sendTo.call(this, ws, data)); return; }
                return sendTo.call(this, ws, data);
            };
            let timer;
            try {
                const p = await fast.openPage(browser, null, { width: 1280, height: 850 });
                await p.send('Network.setCookie', { name: 'ov_token', value: carol.token, url: h.base });
                await p.goto(`${h.base}/`, { maxMs: 10000 });
                const joining = await Promise.race([held.then(() => true), new Promise((r) => { timer = setTimeout(() => r(false), 10000); })]);
                assert.ok(joining, 'the page\'s socket joined and its auth frame is held');
                assert.strictEqual(await p.evaluate(`document.getElementById('oc-live').hidden`), true, 'no live dot before the server said who this is');
                release();
                assert.ok(await fast.waitFor(p, `!document.getElementById('oc-live').hidden`, { timeout: 5000 }), 'the live dot once it did');
                await p.close();
            } finally { clearTimeout(timer); h.chatServer.sendTo = sendTo; release(); }
        }
        let pass = 0;
        for (const [width, height] of [[390, 844], [1280, 850]]) for (const theme of ['dark', 'light']) {
            const at = `${width} px ${theme}`;
            pass += 1;
            const p = await fast.openPage(browser, null, { width, height });
            await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
            await p.send('Network.setCookie', { name: 'ov_token', value: carol.token, url: h.base });
            await p.goto(`${h.base}/`, { maxMs: 10000 });
            assert.ok(await fast.waitFor(p, `(() => { const l = document.getElementById('oc-live'); return !!(l && !l.hidden && document.getElementById('oc-input')); })()`, { timeout: 10000 }), `${at}: Global's socket joined`);
            const type = async (text) => {
                h.chatServer.rateLimits.clear();
                await p.evaluate(`(() => { const i = document.getElementById('oc-input'); i.focus(); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
                await p.send('Input.insertText', { text });
                for (const type of ['rawKeyDown', 'char', 'keyUp']) await p.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: type === 'char' ? '\r' : undefined });
            };

            const ok = `hello everyone at ${at}`;
            await type(ok);
            assert.ok(await fast.waitFor(p, drawn(ok), { timeout: 8000 }), `${at}: the allowed line is in the feed`);
            let s = await p.evaluate(BOX);
            assert.strictEqual(s.value, '', `${at}: an allowed line empties the box`);
            assert.strictEqual(await stored(ok), 1, `${at}: stored once`);

            // A reply to that line, refused as a wall: the words and the reply come back.
            const replied = await fast.waitFor(p, `(() => { const li = [...document.querySelectorAll('#oc-feed .oc-msg')].find((x) => x.textContent.includes(${JSON.stringify(ok)}));
                const r = li && li.querySelector('.ovm-act-reply'); if (r) r.click(); return !!r; })()`, { timeout: 5000 });
            assert.ok(replied, `${at}: the line has a reply button`);
            const wall = ['ha', 'xo', 'lo', 'ab'][pass - 1].repeat(150);   // each its own: one wall a fourth time is "said already"
            await type(wall);
            const back = await fast.waitFor(p, `(() => { const s = ${BOX}; return s.value === ${JSON.stringify(wall)} && /walls/.test(s.error) ? s : null; })()`, { timeout: 8000 });
            s = back || await p.evaluate(BOX);
            assert.ok(back, `${at}: the refused words are back in the box with the reason (${JSON.stringify({ value: s.value.slice(0, 20), error: s.error })})`);
            assert.strictEqual(s.focused, true, `${at}: the box has focus for the next key`);
            assert.match(s.replying, /Replying to/, `${at}: the reply is back with the words`);
            assert.strictEqual(await stored(wall), 0, `${at}: nothing refused is stored`);
            assert.ok(!(await p.evaluate(drawn(wall))), `${at}: nothing refused is drawn`);
            assert.strictEqual(s.sideways, false, `${at}: no sideways scroll`);
            assert.ok(s.box && s.send && s.send.bottom <= s.vh + 1 && s.send.right <= s.vw + 1 && s.box.top >= 0, `${at}: the box and Send are on screen (${JSON.stringify(s)})`);
            // Shared's Send grows back from its empty-box size when the words return: measured once that has settled.
            if (width === 390) {
                const t = await fast.waitFor(p, `(() => { const s = ${BOX}; return s.send && s.send.w >= 44 && s.send.h >= 44 ? s.send : null; })()`, { timeout: 3000 });
                assert.ok(t, `${at}: Send is a 44 px target (${JSON.stringify((await p.evaluate(BOX)).send)})`);
            }

            // Late: the refusal comes once new words are in the box. They stay; the refused words are named instead.
            await p.evaluate(`(() => { const r = document.querySelector('#oc-replying .oc-replying-x'); if (r) r.click(); })()`);
            const save = h.db.saveChatMessage;
            let release;
            const gate = new Promise((r) => { release = r; });
            h.db.saveChatMessage = async () => { await gate; throw new Error('disk full'); };
            try {
                const slow = `a line the disk loses at ${at}`;
                await type(slow);
                assert.ok(await fast.waitFor(p, `document.getElementById('oc-input').value === ''`, { timeout: 3000 }), `${at}: the box empties on send`);
                await p.send('Input.insertText', { text: 'something new' });
                release();
                const named = await fast.waitFor(p, `(() => { const s = ${BOX}; return /could not be sent/.test(s.error) ? s : null; })()`, { timeout: 8000 });
                assert.ok(named, `${at}: the reason shows`);
                assert.strictEqual(named.value, 'something new', `${at}: the new words stay as typed`);
                assert.ok(named.error.includes('Not sent: ' + slow), `${at}: the refused words are named (${named.error})`);
                assert.strictEqual(await stored(slow), 0);
            } finally { h.db.saveChatMessage = save; release(); }

            // late-refusal-after-new-reply-selection: a reply to one line is refused only after a reply to another line
            // was picked, the box still blank. The picked reply is someone's next line: it stays, the box stays empty,
            // and the refused words are named, not put back under the other reply.
            const other = `a second line at ${at}`;
            await type(other);
            assert.ok(await fast.waitFor(p, drawn(other), { timeout: 8000 }), `${at}: the second line is in the feed`);
            const pickReply = (text) => fast.waitFor(p, `(() => { const li = [...document.querySelectorAll('#oc-feed .oc-msg')].find((x) => x.textContent.includes(${JSON.stringify(text)}));
                const r = li && li.querySelector('.ovm-act-reply'); if (r) r.click(); return !!r; })()`, { timeout: 5000 });
            const sendTo = h.chatServer.sendTo;
            let last = null;
            h.chatServer.sendTo = function (ws, data) { if (data && data.ref) last = { ws, data }; return sendTo.call(this, ws, data); };
            let release2;
            const gate2 = new Promise((r) => { release2 = r; });
            h.db.saveChatMessage = async () => { await gate2; throw new Error('disk full'); };
            const late = `a reply the disk loses at ${at}`;
            try {
                assert.ok(await pickReply(ok), `${at}: replying to the first line`);
                await type(late);
                assert.ok(await fast.waitFor(p, `(() => { const s = ${BOX}; return s.value === '' && !s.replying; })()`, { timeout: 3000 }), `${at}: the box and the reply clear on send`);
                assert.ok(await pickReply(other), `${at}: replying to the second line`);
                assert.ok(await fast.waitFor(p, `(${BOX}).replying.includes(${JSON.stringify(other)})`, { timeout: 3000 }), `${at}: the second reply is picked`);
                await p.evaluate(`(() => { const e = document.querySelector('.oc-live-error'); if (e) e.remove(); })()`);   // the late case's notice
                release2();
                const kept = await fast.waitFor(p, `(() => { const s = ${BOX}; return /could not be sent/.test(s.error) ? s : null; })()`, { timeout: 8000 });
                assert.ok(kept, `${at}: the reason shows`);
                assert.strictEqual(kept.value, '', `${at}: the refused words are not put under the other reply`);
                assert.ok(kept.replying.includes(other), `${at}: the reply picked since stays (${kept.replying})`);
                assert.ok(kept.error.includes('Not sent: ' + late), `${at}: the refused words are named (${kept.error})`);
                assert.strictEqual(await stored(late), 0);
            } finally { h.db.saveChatMessage = save; release2(); h.chatServer.sendTo = sendTo; }

            // duplicate-refusal-keeps-notice: the same refusal again (one ref, a second frame) leaves the notice that
            // names the refused words. A frame sent after it marks when the browser has read the repeat.
            assert.ok(last && last.data.ref && /could not be sent/.test(last.data.message), `${at}: the refusal carried its ref`);
            const okId = Number((await h.db.get('SELECT MAX(id) AS id FROM chat_messages WHERE message = ?', [ok])).id);
            const mark = `marked at ${at}`;
            h.chatServer.sendTo(last.ws, last.data);
            h.chatServer.sendTo(last.ws, { type: 'chat_edited', id: okId, message: { id: okId, message: mark } });
            assert.ok(await fast.waitFor(p, drawn(mark), { timeout: 5000 }), `${at}: the frames after the repeat arrived`);
            s = await p.evaluate(BOX);
            assert.ok(s.error.includes('Not sent: ' + late), `${at}: a repeated refusal keeps the notice (${s.error})`);
            assert.strictEqual(s.value, '', `${at}: a repeated refusal puts nothing in the box`);
            assert.ok(s.replying.includes(other), `${at}: a repeated refusal leaves the reply`);
            await p.close();
        }
        console.log('global-refused-draft-chrome: a refused Global line is back in the box with its reason at 390 and 1280 px, dark and light');
    } finally {
        if (browser) await browser.close().catch(() => {});
        await h.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
