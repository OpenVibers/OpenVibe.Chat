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
        console.log('room-refused-draft-chrome: a slow-mode refusal keeps the words in the box with focus at 390 and 1280 px; an allowed send still empties it once');
    } finally {
        if (browser) await browser.close();
        await h.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
