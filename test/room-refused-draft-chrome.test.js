'use strict';
// A refused room message keeps its words in the box (plan card 43, CHAT-UX-01). Before, the room's box emptied the
// moment Enter was pressed and Shared's saved draft went with it, so "Slow mode: one message every 30 seconds" (or
// "Slow down a little", "That looks like spam", too long) left the person with nothing to send again. A member of a
// slow-mode room, signed in, types a second line too soon and presses a real Enter at 390 px, then at 1280 px:
// the room says why, the words are back in the box with focus, nothing was stored twice; one allowed send still
// empties the box.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const b = require('openvibe-shared/browser-harness');
const { ids } = require('openvibe-contracts');
const { boot } = require('./helpers');
const fast = require('./helpers/browser');
if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) { console.log('room-refused-draft-chrome: skipped (no Chrome)'); process.exit(0); }

const BOX = `(() => { const i = document.getElementById('oc-input'), e = document.querySelector('.oc-live-error');
    return { value: i ? i.value : null, focused: document.activeElement === i, error: e ? e.textContent : '' }; })()`;

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-room-draft-'));
    const port = await fast.freePort();
    const h = await boot({ env: { PORT: String(port), ALLOWED_ORIGINS: `http://127.0.0.1:${port}` } });
    let browser = null;
    try {
        const rooms = require('../server/rooms/rooms');
        const alice = h.addUser('alice', { subject: ids.newId('user') });
        const bob = h.addUser('bob', { subject: ids.newId('user') });
        for (const u of [alice, bob]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
        try { await rooms.create(alice, { name: 'Slow Lane', slug: 'slow-lane', topic: 'One line at a time' }); } catch (e) { if (e.code !== 'rooms.taken') throw e; }
        let room = await rooms.bySlug('slow-lane');
        await rooms.update(room, alice, { slow_seconds: 600 });
        room = await rooms.bySlug('slow-lane');
        try { await rooms.join(room, bob); } catch (e) { if (!/already|member/i.test(String(e.code || e.message))) throw e; }
        const count = async () => Number((await h.db.get('SELECT COUNT(*) AS c FROM room_messages WHERE room_id = ? AND user_id = ?', [room.id, bob.id])).c);

        browser = await b.launch({ tmpDir: tmp });
        for (const [width, height] of [[390, 844], [1280, 850]]) {
            await h.db.run('DELETE FROM room_messages WHERE room_id = ? AND user_id = ?', [room.id, bob.id]);
            const p = await fast.openPage(browser, null, { width, height });
            await p.send('Network.setCookie', { name: 'ov_token', value: bob.token, url: h.base });
            await p.goto(`${h.base}/r/slow-lane`, { maxMs: 10000 });
            assert.ok(await fast.waitFor(p, `(() => { const l = document.getElementById('oc-live'); return !!(l && !l.hidden && document.getElementById('oc-input')); })()`, { timeout: 10000 }), `${width} px: the room's socket joined`);
            const type = async (text) => {
                await p.evaluate(`(() => { const i = document.getElementById('oc-input'); i.focus(); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
                await p.send('Input.insertText', { text });
                for (const type of ['rawKeyDown', 'char', 'keyUp']) await p.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: type === 'char' ? '\r' : undefined });
            };
            // The first line is allowed: it is stored once and the box empties.
            await type('first line');
            await b.eventually(async () => assert.strictEqual(await count(), 1, `${width} px: the first line is stored once`), { timeout: 6000 });
            assert.strictEqual((await p.evaluate(BOX)).value, '', `${width} px: a sent line leaves the box`);
            // The second, inside slow mode, is refused: the reason shows and the words are back where they were typed.
            await type('second thought, too soon');
            const box = await fast.waitFor(p, `(() => { const s = ${BOX}; return s.error ? s : null; })()`, { timeout: 6000 });
            assert.ok(box && /Slow mode/.test(box.error), `${width} px: the room says why: ${JSON.stringify(box)}`);
            assert.strictEqual(box.value, 'second thought, too soon', `${width} px: the refused words stay in the box`);
            assert.strictEqual(box.focused, true, `${width} px: the box keeps focus for the next key`);
            assert.strictEqual(await count(), 1, `${width} px: the refused line was not stored`);
            await p.close();
        }

        // The review of 1333e32: refused sends, what is being typed and a retry stay apart. Each send to the room is
        // held at a gate here (the room's post, wrapped) so its answer can come late; bob is inside slow mode now, so
        // every one of them is refused once it goes through.
        const realPost = rooms.post;
        const gates = [], seen = [];
        let mode = 'gate';
        rooms.post = async function (...args) {
            seen.push({ text: args[2], attachments: (args[3] && args[3].attachments) || [] });
            if (mode === 'unknown') throw new Error('the database went away mid-send');
            if (mode === 'gate') await new Promise((resolve) => gates.push(resolve));
            return realPost.apply(this, args);
        };
        const STATE = `(() => ({ value: document.getElementById('oc-input').value,
            held: [...document.querySelectorAll('.oc-held-item')].map((li) => ({ text: (li.querySelector('.oc-held-text') || {}).textContent || '',
                files: (li.querySelector('.oc-held-files') || {}).textContent || '', unknown: li.classList.contains('oc-held-unknown') })) }))()`;
        try {
            const p = await fast.openPage(browser, null, { width: 1280, height: 850 });
            await p.send('Network.setCookie', { name: 'ov_token', value: bob.token, url: h.base });
            await p.goto(`${h.base}/r/slow-lane`, { maxMs: 10000 });
            assert.ok(await fast.waitFor(p, `(() => { const l = document.getElementById('oc-live'); return !!(l && !l.hidden && document.getElementById('oc-input')); })()`, { timeout: 10000 }), 'the room\'s socket joined');
            const write = async (text) => {
                await p.evaluate(`(() => { const i = document.getElementById('oc-input'); i.focus(); })()`);
                if (text) await p.send('Input.insertText', { text });
            };
            const enter = async () => { for (const type of ['rawKeyDown', 'char', 'keyUp']) await p.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: type === 'char' ? '\r' : undefined }); };
            const pickFile = (id) => p.evaluate(`(() => { const f = document.getElementById('oc-compose'), x = document.createElement('input'); x.type = 'hidden'; x.name = 'attachments'; x.value = ${JSON.stringify(id)}; f.appendChild(x); })()`);
            const waitGates = (n) => b.eventually(async () => assert.strictEqual(gates.length, n), { timeout: 6000 });
            const until = (test, what) => fast.waitFor(p, `(() => { const s = ${STATE}; return (${test})(s) ? s : null; })()`, { timeout: 6000 }).then((s) => { assert.ok(s, what); return s; });
            const clearAll = () => p.evaluate(`(() => { document.querySelectorAll('.oc-held-item button').forEach((x) => { if (x.textContent === 'Discard') x.click(); });
                const i = document.getElementById('oc-input'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);

            // A refusal that comes after new typing: the typing stays as it is, the refused words wait apart.
            await write('held one'); await enter(); await waitGates(1);
            await write('newer typing');
            gates[0]();
            let s = await fast.waitFor(p, `(() => { const e = document.querySelector('.oc-live-error'); return e && /Slow mode/.test(e.textContent) ? ${STATE} : null; })()`, { timeout: 6000 });
            assert.ok(s, 'the room says why');
            assert.strictEqual(s.value, 'newer typing', `the late refusal does not merge into what is being typed: ${JSON.stringify(s)}`);
            assert.deepStrictEqual(s.held.map((x) => x.text), ['held one']);
            await clearAll();

            // Two refusals: the first goes back in the empty box, the second waits apart; neither reversed nor joined.
            await write('first'); await enter(); await write('second'); await enter(); await waitGates(2);
            gates[1]();
            s = await until((x) => x.value === 'first', 'the first refusal is back in the box');
            await waitGates(3); gates[2]();
            s = await until((x) => x.held.length === 1, 'the second refusal is listed');
            assert.strictEqual(s.value, 'first', `two refusals are not joined or reversed: ${JSON.stringify(s)}`);
            assert.deepStrictEqual(s.held.map((x) => x.text), ['second']);
            await clearAll();

            // The same words twice: two sends, two refusals, both kept.
            await write('same words'); await enter(); await write('same words'); await enter(); await waitGates(4);
            gates[3](); await until((x) => x.value === 'same words', 'the first is back in the box');
            await waitGates(5); gates[4]();
            s = await until((x) => x.held.length === 1, 'the second, the same words, is listed too');
            assert.deepStrictEqual([s.value, s.held.map((x) => x.text)], ['same words', ['same words']], JSON.stringify(s));
            await clearAll();

            // Words with a file, and a file alone: refused, each waits with its file; the box does not get words without their file.
            const att = 'att_' + '0123456789ABCDEFGHJKMNPQRS';
            await pickFile(att); await write('with a file'); await enter(); await waitGates(6);
            // (The composer's own tray lets a file alone go; this test only names the file, so it sends the box's submit.)
            await pickFile(att); await p.evaluate(`document.getElementById('oc-compose').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))`);
            gates[5](); await waitGates(7); gates[6]();
            s = await until((x) => x.held.length === 2, 'both sends with files are listed');
            assert.strictEqual(s.value, '', `the words do not come back without their file: ${JSON.stringify(s)}`);
            assert.deepStrictEqual(s.held.map((x) => [x.text, x.files]).sort(), [['', '1 file'], ['with a file', '1 file']]);
            const named = [{ media_attachment_id: att }];
            assert.deepStrictEqual(seen.slice(5, 7).map((x) => x.attachments), [named, named], 'the files went with the sends');

            // Send again is the person's: the same words and the same file, as one send of their own.
            const before = seen.length;
            await p.evaluate(`(() => { const li = [...document.querySelectorAll('.oc-held-item')].find((x) => (x.querySelector('.oc-held-text') || {}).textContent === 'with a file');
                [...li.querySelectorAll('button')].find((x) => x.textContent === 'Send again').click(); })()`);
            await waitGates(8);
            assert.deepStrictEqual(seen.slice(before), [{ text: 'with a file', attachments: named }], 'one send, exactly what was held');
            gates[7]();
            s = await until((x) => x.held.length === 2 && x.held.some((y) => y.text === 'with a file'), 'refused again, it is listed again');
            await clearAll();

            // An answer that may mean it was stored is not put back in the box as unsent, and nothing is sent again.
            mode = 'unknown';
            await write('maybe gone'); await enter();
            s = await until((x) => x.held.length === 1, 'the unconfirmed send is listed');
            assert.deepStrictEqual([s.value, s.held[0].text, s.held[0].unknown], ['', 'maybe gone', true], JSON.stringify(s));
            assert.strictEqual(seen.filter((x) => x.text === 'maybe gone').length, 1, 'sent once, never again by itself');
            await p.close();
        } finally { rooms.post = realPost; }
        console.log('room-refused-draft-chrome: a slow-mode refusal keeps the words in the box with focus at 390 and 1280 px; an allowed send still empties it once; late, repeated, identical, file and unconfirmed sends stay apart from the typing');
    } finally {
        if (browser) await browser.close();
        await h.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
