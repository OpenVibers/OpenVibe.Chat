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
        const realPost = rooms.post, realById = rooms.messageById, realBySlug = rooms.bySlug;
        const gates = [], seen = [], lateIds = [], behindIds = [], cutGates = [];
        let mode = 'gate';
        rooms.post = async function (...args) {
            if (args[1] && args[1].id === alice.id) return realPost.apply(this, args);
            if (mode === 'unknown-behind' || mode === 'cut-behind') {
                // Stored, then a newer message reaches the page and moves its cursor past this one; then the answer is
                // lost: the commit's reply failed (unknown), or the page's socket closes before this send's broadcast.
                seen.push({ text: args[2], attachments: (args[3] && args[3].attachments) || [] });
                const row = await realPost.call(this, args[0], args[1], args[2], { ...(args[3] || {}), now: Date.now() + 3600000 });
                behindIds.push(Number(row.id));
                const newer = await h.http('POST', '/api/chat/rooms/slow-lane/messages', { token: alice.token, body: { message: 'newer than ' + args[2] } });
                behindIds.push(Number(newer.body && newer.body.message && newer.body.message.id));
                if (mode === 'unknown-behind') throw new Error('the reply to the commit was lost');
                await new Promise((resolve) => cutGates.push(resolve));
                return row;
            }
            if (mode === 'stored-late') {
                // Stored (an hour on, past slow mode), then a newer message reaches the page, then the read after the
                // insert fails and the server's own re-read finds nothing: the page hears room_sent with an id it never saw.
                seen.push({ text: args[2], attachments: (args[3] && args[3].attachments) || [] });
                const row = await realPost.call(this, args[0], args[1], args[2], { ...(args[3] || {}), now: Date.now() + 3600000 });
                lateIds.push(Number(row.id));
                const newer = await h.http('POST', '/api/chat/rooms/slow-lane/messages', { token: alice.token, body: { message: 'newer from alice' } });
                lateIds.push(Number(newer.body && newer.body.message && newer.body.message.id));
                rooms.messageById = async function () { rooms.messageById = realById; return null; };
                throw Object.assign(new Error('the read after the insert failed'), { stored: Number(row.id) });
            }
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
            await clearAll();

            // The review of 3e499af (3): a send the room took whose broadcast never came, while a newer message already
            // moved the page's cursor past its id. It is fetched by its id and shown before the newer one.
            mode = 'stored-late';
            await write('kept, its echo lost'); await enter();
            await b.eventually(async () => assert.strictEqual(lateIds.length, 2, 'stored, and a newer message came after it'), { timeout: 6000 });
            const shown = await fast.waitFor(p, `(() => { const a = document.querySelector('[data-id="${lateIds[0]}"]'), b = document.querySelector('[data-id="${lateIds[1]}"]');
                return a && b ? { ordered: !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING), text: a.textContent } : null; })()`, { timeout: 6000 });
            assert.ok(shown, `the stored message is recovered by its id although the cursor is past it: ${JSON.stringify(lateIds)}`);
            assert.ok(shown.ordered && /kept, its echo lost/.test(shown.text), `it lands before the newer message: ${JSON.stringify(shown)}`);
            s = await fast.waitFor(p, `${STATE}`, { timeout: 1000 });
            assert.deepStrictEqual([s.value, s.held], ['', []], 'a stored send is neither back in the box nor listed');

            // The same, and the page's own read of it answers 500 once: a read that failed is not "nothing to show".
            // It is read again, so the stored send still shows (it is neither in the box nor listed).
            const realHistory = rooms.history;
            let historyFailed = 0;
            rooms.history = async function (...args) {
                if (!historyFailed && args[1] && args[1].after != null && /stored, read failed/.test(JSON.stringify(seen.slice(-1)))) { historyFailed++; throw new Error('the room\'s read failed'); }
                return realHistory.apply(this, args);
            };
            try {
                await write('stored, read failed'); await enter();
                await b.eventually(async () => assert.strictEqual(lateIds.length, 4, 'stored, and a newer message came after it'), { timeout: 6000 });
                const again = await fast.waitFor(p, `(() => { const a = document.querySelector('[data-id="${lateIds[2]}"]'), b = document.querySelector('[data-id="${lateIds[3]}"]');
                    return a && b ? { ordered: !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING), text: a.textContent } : null; })()`, { timeout: 8000 });
                assert.strictEqual(historyFailed, 1, 'the page\'s read failed once');
                assert.ok(again && again.ordered && /stored, read failed/.test(again.text), `a stored send whose read failed once is read again and shown: ${JSON.stringify([lateIds, again])}`);
            } finally { rooms.history = realHistory; }

            // An unconfirmed send says "check the room first", so the room must show it if it was stored, even when a
            // newer message already moved the page's cursor past it. Otherwise the person checks, does not find it, and
            // Send again stores it twice. Both ways an answer is lost: the unknown answer, and a socket that closes.
            const shownBefore = (a, z) => fast.waitFor(p, `(() => { const a = document.querySelector('[data-id="${a}"]'), b = document.querySelector('[data-id="${z}"]');
                return a && b ? { ordered: !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING), text: a.textContent } : null; })()`, { timeout: 6000 });
            mode = 'unknown-behind';
            await write('stored, its answer lost'); await enter();
            await b.eventually(async () => assert.strictEqual(behindIds.length, 2, 'stored, and a newer message came after it'), { timeout: 6000 });
            s = await until((x) => x.held.some((y) => y.text === 'stored, its answer lost' && y.unknown), 'the unconfirmed send is listed');
            let found = await shownBefore(behindIds[0], behindIds[1]);
            assert.ok(found && found.ordered && /stored, its answer lost/.test(found.text), `an unconfirmed send the room stored is shown although the cursor is past it: ${JSON.stringify([behindIds, found])}`);
            await clearAll();
            mode = 'cut-behind';
            await write('stored, its socket cut'); await enter();
            await b.eventually(async () => assert.strictEqual(behindIds.length, 4, 'stored, and a newer message came after it'), { timeout: 6000 });
            assert.ok(await fast.waitFor(p, `!!document.querySelector('[data-id="${behindIds[3]}"]')`, { timeout: 6000 }), 'the newer message reached the page');
            for (const [sock, info] of h.chatServer.clients) if (info.roomSlug === 'slow-lane' && info.user && Number(info.user.id) === Number(bob.id)) sock.terminate();
            cutGates[0]();
            s = await until((x) => x.held.some((y) => y.text === 'stored, its socket cut' && y.unknown), 'the cut-off send is listed as not confirmed');
            found = await shownBefore(behindIds[2], behindIds[3]);
            assert.ok(found && found.ordered && /stored, its socket cut/.test(found.text), `a cut-off send the room stored is shown after the socket joins again: ${JSON.stringify([behindIds, found])}`);
            assert.ok(await fast.waitFor(p, `(() => { const l = document.getElementById('oc-live'); return !!(l && !l.hidden); })()`, { timeout: 10000 }), 'the socket joined again');
            await clearAll();
            mode = 'gate';

            // The review of 3e499af (2): the room read before anything is written fails. The send is answered as refused
            // and the words come back to the empty box, instead of waiting unseen for an answer that never came.
            rooms.bySlug = async function (...args) {
                if (/chat-server\.js/.test(String(new Error().stack))) { rooms.bySlug = realBySlug; throw new Error('the room could not be read'); }
                return realBySlug.apply(this, args);
            };
            await write('lookup words'); await enter();
            s = await until((x) => x.value === 'lookup words', 'the words of a send whose room could not be read are back in the box');
            assert.deepStrictEqual(s.held, [], JSON.stringify(s));
            await clearAll();

            // A send whose socket closes before its answer may or may not be stored: it is listed as not confirmed.
            const n = gates.length;
            await write('cut off'); await enter(); await waitGates(n + 1);
            for (const [sock, info] of h.chatServer.clients) if (info.roomSlug === 'slow-lane' && info.user && (Number(info.user.id) === Number(bob.id) || info.user.username === 'bob')) sock.terminate();
            gates[n]();
            s = await until((x) => x.held.some((y) => y.text === 'cut off' && y.unknown), 'a send cut off by a closed socket is listed as not confirmed');
            assert.strictEqual(s.value, '', JSON.stringify(s));
            await p.close();
        } finally { rooms.post = realPost; rooms.messageById = realById; rooms.bySlug = realBySlug; }

        // This page beside the previous release's server (a deploy's window: the new chat.js is on disk before the
        // restart; or a rollback). That server answers no send by its ref: no room_sent, no ref or outcome on a
        // refusal, and its room_joined does not say answers_by_ref. A send it stored is in the room, so a closed
        // socket must not list it as "Not confirmed" (with Send again, a second copy).
        const realSendTo = h.chatServer.sendTo;
        h.chatServer.sendTo = function (sock, data) {
            if (data && data.type === 'room_sent') return;
            if (data && typeof data === 'object' && !Array.isArray(data)) {
                const { ref: _r, outcome: _o, answers_by_ref: _a, ...older } = data;
                return realSendTo.call(this, sock, older);
            }
            return realSendTo.call(this, sock, data);
        };
        try {
            try { await rooms.create(alice, { name: 'Open Lane', slug: 'open-lane', topic: 'No slow mode' }); } catch (e) { if (e.code !== 'rooms.taken') throw e; }
            const p = await fast.openPage(browser, null, { width: 1280, height: 850 });
            await p.send('Network.setCookie', { name: 'ov_token', value: alice.token, url: h.base });
            await p.goto(`${h.base}/r/open-lane`, { maxMs: 10000 });
            const joined = `(() => { const l = document.getElementById('oc-live'); return !!(l && !l.hidden && document.getElementById('oc-input')); })()`;
            assert.ok(await fast.waitFor(p, joined, { timeout: 10000 }), 'the open room\'s socket joined');
            await p.evaluate(`(() => { const i = document.getElementById('oc-input'); i.focus(); })()`);
            await p.send('Input.insertText', { text: 'stored by the older server' });
            for (const type of ['rawKeyDown', 'char', 'keyUp']) await p.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: type === 'char' ? '\r' : undefined });
            assert.ok(await fast.waitFor(p, `[...document.querySelectorAll('[data-id]')].some((x) => /stored by the older server/.test(x.textContent))`, { timeout: 6000 }), 'the older server stored it and the room shows it');
            for (const [sock, info] of h.chatServer.clients) if (info.roomSlug === 'open-lane' && info.user && Number(info.user.id) === Number(alice.id)) sock.terminate();
            assert.ok(await fast.waitFor(p, `(() => { const l = document.getElementById('oc-live'); return !!(l && l.hidden); })()`, { timeout: 6000 }), 'the socket closed');
            assert.ok(await fast.waitFor(p, joined, { timeout: 10000 }), 'the socket joined again');
            const s = await p.evaluate(`[...document.querySelectorAll('.oc-held-item')].map((li) => li.textContent)`);
            assert.deepStrictEqual(s, [], `a send the previous release stored is not listed as not confirmed: ${JSON.stringify(s)}`);
            await p.close();
        } finally { h.chatServer.sendTo = realSendTo; }
        console.log('room-refused-draft-chrome: a slow-mode refusal keeps the words in the box with focus at 390 and 1280 px; an allowed send still empties it once; late, repeated, identical, file and unconfirmed sends stay apart from the typing; a stored send behind a newer cursor is recovered by its id; a failed room read and a closed socket never leave a send unseen; beside the previous release a stored send is never listed as not confirmed');
    } finally {
        if (browser) await browser.close();
        await h.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
