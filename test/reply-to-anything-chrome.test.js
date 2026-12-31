'use strict';
// Reply to anything, as a person does it (the owner, 12-26: "make everything reply-able"). Real Chrome, Chat's real pages
// and sockets, signed in: at 390 px by touch and at 1280 px by pointer and keyboard, dark and light, seven replies:
// in Global a message, an address card, an updates card and a quest line; in a stream's chat a donation line; in a room a
// message and an address card. Each one: the Reply button is 44 px under a finger and reachable from the keyboard, the box
// says what is answered, the sent reply shows its quote, pressing the quote brings back the original, and nothing makes
// the page scroll sideways.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const b = require('openvibe-shared/browser-harness');
const { ids } = require('openvibe-contracts');
const { boot } = require('./helpers');
const fast = require('./helpers/browser');
if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) { console.log('reply-to-anything-chrome: skipped (no Chrome)'); process.exit(0); }

const settle = (ms) => new Promise((r) => setTimeout(r, ms));
const js = (v) => JSON.stringify(v);

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-reply-anything-'));
    const port = await fast.freePort();
    const h = await boot({ env: { PORT: String(port), ALLOWED_ORIGINS: `http://127.0.0.1:${port}` } });
    let browser = null;
    try {
        const db = require('../server/db/database');
        const rooms = require('../server/rooms/rooms');
        const chat = require('../server/chat/chat-server');
        require('../server/chat/emotes-routes')._fetchJSON = async () => ({});
        let tick = Date.now();
        chat._testNow = () => tick;   // the flood limits count by this clock: each send is a minute after the one before
        const me = h.addUser('replyperson', { subject: ids.newId('user') });
        const author = h.addUser('lineauthor', { display_name: 'Line Author', subject: ids.newId('user') });
        const owner = h.addUser('streamhost', { display_name: 'Stream Host', role: 'streamer', subject: ids.newId('user') });
        for (const u of [me, author, owner]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
        h.addChannel(owner.id);
        await h.ctx.sync();
        const say = async (over) => Number((await db.saveChatMessage({ user_id: author.id, username: author.username, message_type: 'chat', ...over })).lastInsertRowid);
        const card = (title, n) => ({ kind: 'video', title, url: `https://openvibe.video/v/${n}`, at: Date.now() });
        const quest = { id: `f:quest:achievement:${author.subject_id}~1`, kind: 'quest', title: 'Finished 2 quests', actor: { name: 'Line Author' }, url: 'https://openvibe.quest/achievements/fixture',
            achievements: [{ id: 'qcp_a', kind: 'quest', title: 'Go live', url: 'https://openvibe.quest/quests/go-live', image: null, rewards: ['25 XP'] }, { id: 'qcp_b', kind: 'quest', title: 'Say hi', url: 'https://openvibe.quest/quests/say-hi', image: null, rewards: [] }] };
        const g = {
            message: await say({ is_global: true, message: 'A plain line in Global' }),
            card: await say({ is_global: true, message: 'Look https://openvibe.video/v/5', card: card('A Global video card', 5) }),
            update: await say({ is_global: true, username: 'OpenVibe', user_id: null, message_type: 'system', message: '2 updates shipped', metadata: { kind: 'deploy', commits: [{ subject: 'Replies reach every row' }, { subject: 'Quotes lead back' }] } }),
            quest: await say({ is_global: true, username: 'OpenVibe.Quest', user_id: null, message_type: 'system', message: 'Line Author finished 2 quests', metadata: { kind: 'quest', card: quest } }),
        };
        const donation = await say({ channel_user_id: owner.id, message_type: 'donation', message: 'Line Author gave 5 coins: keep it up' });
        await rooms.create(author, { name: 'Reply Corner', slug: 'reply-corner', topic: 'Answer anything' });
        const room = await rooms.bySlug('reply-corner');
        await rooms.join(room, me);
        const roomLine = async (message, c) => Number((await db.run('INSERT INTO room_messages (room_id, user_id, subject_id, message, card) VALUES (?, ?, ?, ?, ?)',
            [room.id, author.id, author.subject_id, message, c ? JSON.stringify(c) : null])).lastInsertRowid);
        const r = { message: await roomLine('A plain line in the room'), card: await roomLine('See https://openvibe.video/v/6', card('A room video card', 6)) };

        // A computer without a mouse (CI's) says "no hover", and the row's buttons then wait for a long press, as they should: this Chrome has one.
        const mouse = '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4';
        browser = await b.launch({ tmpDir: tmp, args: [mouse, '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        const report = [], sendSizes = new Set();   // the box's Send button under a finger, as each reply was sent
        // Both widths and both themes in two passes (the runner gives a file 60 s).
        for (const [width, theme] of [[390, 'dark'], [1280, 'light']]) {
            const touch = width === 390;
            const cell = `${width} px ${theme}`;
            const page = async (url, ready) => {
                const p = await fast.openPage(browser, null, { width, height: touch ? 844 : 860 });
                if (touch) await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
                await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
                await p.send('Network.setCookie', { name: 'ov_token', value: me.token, url: h.base });
                await p.goto(h.base + url, { maxMs: 12000 });
                assert.ok(await fast.waitFor(p, ready, { timeout: 12000 }), `${cell} ${url}: the page's socket joined`);
                return p;
            };
            const box = (p, s) => p.evaluate(`(() => { const e = document.querySelector(${js(s)}); if (!e) return null; const r = e.getBoundingClientRect();
                return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, shown: r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden' }; })()`);
            const press = async (p, at) => {
                if (touch) {
                    await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: at.x, y: at.y }] });
                    await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                } else {
                    await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
                    await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, x: at.x, y: at.y });
                    await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, x: at.x, y: at.y });
                }
            };
            const key = async (p, k, code, vk) => {
                const text = k === 'Enter' ? '\r' : k.length === 1 ? k : undefined;
                await p.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, text });
                await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
            };
            const sideways = (p) => p.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth');
            /** One reply: `row` the original's selector, `cardButton` when it is answered by its card's own Reply button. */
            async function reply(p, label, { row, cardButton = false, bar, quote, input = '#oc-input', sendButton = touch }) {
                assert.ok(await p.evaluate(`!!document.querySelector(${js(row)})`), `${cell} ${label}: the original is on the page (${await p.evaluate("Array.from(document.querySelectorAll('#oc-feed [data-id]')).map((e) => e.dataset.id + ':' + e.className + ':' + (e.textContent || '').slice(0, 40)).join(' | ')")})`);
                await p.evaluate(`document.querySelector(${js(row)}).scrollIntoView({ block: 'center' })`);
                await settle(60);
                const button = cardButton ? `${row} .oc-card-reply` : `${row} .ovm-act-reply`;
                // A worn effect throws its characters into the name as the pointer comes: they are no part of whom you answer.
                if (!cardButton) await p.evaluate(`(() => { const n = document.querySelector(${js(`${row} .oc-name`)}); if (n) (n.querySelector('.oc-name-text') || n).insertAdjacentHTML('beforeend', '<span class="ov-px-p" aria-hidden="true">\u2726</span>'); })()`);
                if (!touch) {
                    // The keyboard first: the row (or the card's button) takes focus, R (or Enter) answers it, Escape lets go.
                    const target = cardButton ? button : row;
                    assert.ok(await p.evaluate(`(() => { const e = document.querySelector(${js(target)}); e.focus(); return document.activeElement === e; })()`), `${cell} ${label}: reachable by keyboard`);
                    if (cardButton) await key(p, 'Enter', 'Enter', 13); else await key(p, 'r', 'KeyR', 82);
                    assert.ok(await fast.waitFor(p, `(() => { const e = document.querySelector('#oc-replying'); return !!e && !e.hidden && e.textContent.includes(${js(bar)}); })()`, { timeout: 3000 }), `${cell} ${label}: the keyboard opens the reply`);
                    await key(p, 'Escape', 'Escape', 27);
                    await p.evaluate('document.activeElement && document.activeElement.blur()');
                    // A busy machine is slow to notice the pointer, or still moves the row under it: it goes there until the row answers.
                    const until = Date.now() + 3000;
                    do {
                        const at = await box(p, row);
                        await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x + 1, y: at.y });
                        await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
                        await settle(80);
                    } while (Date.now() < until && !((await box(p, button)) || {}).shown);
                } else if (!cardButton) {
                    // A long press shows the row's actions (chat.js, Shared's row actions).
                    const at = await box(p, row);
                    await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: Math.min(at.x, width - 30), y: at.y }] });
                    await settle(650);
                    await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                    await settle(80);
                }
                const btn = await box(p, button);
                assert.ok(btn && btn.shown, `${cell} ${label}: the Reply button is there ${js(btn)}`);
                if (touch) assert.ok(btn.w >= 44 && btn.h >= 44, `${cell} ${label}: the Reply button is 44 px under a finger ${js(btn)}`);
                assert.ok(await p.evaluate(`(() => { const b = document.querySelector(${js(button)}), r = b.getBoundingClientRect(), e = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!e && (e === b || b.contains(e)); })()`), `${cell} ${label}: nothing covers the Reply button`);
                await press(p, btn);
                assert.ok(await fast.waitFor(p, `(() => { const e = document.querySelector('#oc-replying'); return !!e && !e.hidden && e.textContent.includes(${js(bar)}); })()`, { timeout: 3000 }),
                    `${cell} ${label}: the box says what is answered: ${await p.evaluate("document.querySelector('#oc-replying')?.textContent")}`);
                const named = await p.evaluate("document.querySelector('#oc-replying').textContent");
                assert.ok(!named.includes('\u2726'), `${cell} ${label}: only the name: ${named}`);
                // Written and sent with Enter.
                tick += 60000;
                const words = `Answer to the ${label} at ${cell}`;
                await p.evaluate(`(() => { const i = document.querySelector(${js(input)}); i.focus(); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
                await p.send('Input.insertText', { text: words });
                if (sendButton) {
                    // On a phone the person taps Send, right after writing: it is 44 px from the first letter.
                    const send = await p.evaluate(`(() => { const f = document.querySelector(${js(input)}).form; const b = f && Array.from(f.querySelectorAll('button')).find((x) => x.type === 'submit' && x.getBoundingClientRect().width > 0);
                        if (!b) return null; b.setAttribute('data-test-send', '1'); const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`);
                    assert.ok(send && send.w > 0 && send.h > 0, `${cell} ${label}: Send is there ${js(send)}`);
                    sendSizes.add(`${label.split(' ')[0]} ${Math.round(send.w)}x${Math.round(send.h)}`);
                    assert.ok(send.w >= 44 && send.h >= 44, `${cell} ${label}: Send is 44 px under a finger ${js(send)}`);
                    await press(p, send);
                } else for (const type of ['rawKeyDown', 'char', 'keyUp']) await p.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: type === 'char' ? '\r' : undefined });
                const sent = `Array.from(document.querySelectorAll('#oc-feed .oc-msg')).find((li) => (li.querySelector('.oc-text')?.textContent || '').includes(${js(words)}))`;
                const drawn = await fast.waitFor(p, `(() => { const li = ${sent}; const q = li && li.querySelector('.oc-reply-to'); return q && q.textContent.includes(${js(quote)}) ? q.textContent : null; })()`, { timeout: 8000 });
                assert.ok(drawn, `${cell} ${label}: the reply shows its quote: ${await p.evaluate(`(() => { const li = ${sent}; return li ? li.outerHTML.slice(0, 600) : 'no reply row: ' + (document.querySelector('.oc-live-error, #oc-channel-note')?.textContent || '') + ' | input: ' + document.querySelector(${js(input)})?.value + ' | tags: ' + document.querySelector(${js(input)})?.outerHTML.slice(0, 200) + ' | last: ' + Array.from(document.querySelectorAll('#oc-feed .oc-msg')).slice(-2).map((e) => e.textContent.slice(0, 80)).join(' / '); })()`)}`);
                assert.ok(await p.evaluate("document.querySelector('#oc-replying') ? document.querySelector('#oc-replying').hidden : true"), `${cell} ${label}: the box lets go once sent`);
                // The quote leads back: the original comes into view and lights up.
                await p.evaluate(`document.querySelector(${js(row)}).classList.remove('oc-flash'); window.scrollTo(0, 0); document.querySelector('#oc-feed').scrollTop = document.querySelector('#oc-feed').scrollHeight`);
                await p.evaluate(`(${sent}).scrollIntoView({ block: 'center' })`);
                await settle(60);
                const q = await p.evaluate(`(() => { const e = (${sent}).querySelector('.oc-reply-to'); const r = e.getBoundingClientRect(); return { x: r.left + Math.min(r.width / 2, 60), y: r.top + r.height / 2, w: r.width, h: r.height }; })()`);
                await press(p, q);
                assert.ok(await fast.waitFor(p, `(() => { const o = document.querySelector(${js(row)}); if (!o || !o.classList.contains('oc-flash')) return false; const r = o.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight; })()`, { timeout: 3000 }),
                    `${cell} ${label}: pressing the quote brings back the original`);
                assert.ok(await sideways(p) <= 1, `${cell} ${label}: no sideways scroll (${await sideways(p)} px)`);
                report.push(`${cell} ${label}`);
            }

            const LIVE = `(() => { const l = document.getElementById('oc-live'); return !!(l && !l.hidden && document.getElementById('oc-input')); })()`;
            let p = await page('/', LIVE);
            await reply(p, 'Global message', { row: `[data-id="${g.message}"]`, bar: 'Line Author', quote: 'A plain line in Global' });
            await reply(p, 'Global card', { row: `[data-id="${g.card}"]`, cardButton: true, bar: 'A Global video card', quote: 'A Global video card' });
            await reply(p, 'Global update', { row: `[data-id="${g.update}"]`, bar: '2 updates shipped', quote: '2 updates shipped' });
            await reply(p, 'Global quest line', { row: `[data-id="${g.quest}"]`, bar: 'Line Author finished 2 quests', quote: 'Line Author finished 2 quests' });
            await p.close();

            p = await page(`/channel/${owner.username}`, `(() => !!document.querySelector('#oc-feed [data-id="${donation}"] ') && !!document.querySelector('#oc-input:not(:disabled)'))()`);
            await reply(p, 'stream donation', { row: `#oc-feed [data-id="${donation}"]`, bar: 'Line Author gave 5 coins', quote: 'Line Author gave 5 coins', input: '#oc-input' });
            await p.close();

            p = await page('/r/reply-corner', LIVE);
            await reply(p, 'room message', { row: `[data-id="${r.message}"]`, bar: 'Line Author', quote: 'A plain line in the room' });
            await reply(p, 'room card', { row: `[data-id="${r.card}"]`, cardButton: true, bar: 'A room video card', quote: 'A room video card' });
            await p.close();
        }
        const stored = await db.all('SELECT reply_ref, reply_to_id FROM chat_messages WHERE user_id = ? ORDER BY id', [me.id]);
        assert.strictEqual(stored.length, 10, 'every Global and stream reply was stored once');
        assert.ok(stored.every((s) => s.reply_ref || s.reply_to_id), 'each one names what it answers');
        assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS c FROM room_messages WHERE user_id = ? AND (reply_ref IS NOT NULL OR reply_to_id IS NOT NULL)', [me.id])).c), 4, 'and every room reply');
        console.log(`reply-to-anything-chrome: Send buttons under a finger: ${[...sendSizes].join(', ')}`);
        console.log(`reply-to-anything-chrome: ${report.length} replies, by touch at 390 px and by pointer and keyboard at 1280 px, dark and light`);
    } finally {
        if (browser) await browser.close().catch(() => {});
        await h.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().then(() => process.exit(0)).catch((e) => { console.error(e.stack || e); process.exit(1); });
