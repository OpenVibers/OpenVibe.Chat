'use strict';
/**
 * Ask 53: in Global, the rooms where only AI viewers talk fold into one line ("6 rooms with AI viewers", opens on a
 * tap). A room comes out the moment a person writes there and goes back after a quiet while. Counted on the server
 * from who wrote (the stored author), never from the text. The real SSR route and assets, then Chrome at 390 and 1280.
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const b = require('openvibe-shared/browser-harness');
const { mark, renderRows, peopleHeard } = require('../server/web/global-room-feed');
const { boot } = require('./helpers');

assert.equal(typeof mark?.classifyGlobalRoomOrigin, 'function', 'the pinned Shared release has the room cards');
// Long enough for the whole run on a slow machine (the rooms G and K must still count as having people at its end);
// the last step moves Chrome's clock past it at once.
const QUIET = 120_000;
const SITE = 'https://openvibe.chat';
const subject = (c) => 'usr_01KKCNDTNGJF6J0A5T9F902Z8' + c;
const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

function mockWire() {
    class LocalSocket {
        constructor() { window.chatSocket = this; this.readyState = 1; setTimeout(() => this.onopen(), 0); }
        send(text) { if (JSON.parse(text).type === 'join') queueMicrotask(() => this.onmessage({ data: '{"type":"auth"}' })); }
    }
    window.WebSocket = LocalSocket;
    window.receiveChat = (frame) => window.chatSocket.onmessage({ data: JSON.stringify(frame) });
}

(async () => {
    // ── The server's count on its own: no AI at all, and a failed read ──
    const room = (owner, name, extra) => ({ id: owner * 10, message_type: 'chat', message: 'Hello there', is_global: false,
        channel_user_id: owner, stream_channel: name, stream_channel_subject: subject('A'), timestamp: sqlTime(Date.now()), ...extra });
    const people = [room(7, 'quietroom', { user_id: 3, username: 'someone', timestamp: sqlTime(Date.now() - 3_600_000) })];
    const noAi = renderRows(people, (m) => '<li class="oc-msg">' + m.message + '</li>', mark,
        { heardAt: new Map([['o7', 0], ['s' + subject('A'), 0]]), now: Date.now(), quietMs: QUIET });
    assert.doesNotMatch(noAi, /oc-global-ai-fold|data-ai-folded/, 'a room with no AI viewer never folds, however quiet');
    const failing = { all: async () => { throw new Error('database away'); } };
    const ai = [room(8, 'botroom', { username: 'AI-Viewer-1', source_platform: 'ai' })];
    const counted = await peopleHeard(ai, { read: failing.all, quietMs: QUIET });
    assert.equal(counted.get('o8'), null, 'a failed count is people present, not "only AI"');
    assert.doesNotMatch(renderRows(ai, (m) => '<li class="oc-msg">' + m.message + '</li>', mark,
        { heardAt: counted, now: Date.now(), quietMs: QUIET }), /data-ai-folded/);

    const h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_GLOBAL_AI_QUIET_MS: String(QUIET) } });
    let browser;
    const chromeProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-global-ai-'));
    try {
        const db = require('../server/db/database');
        const author = h.addUser('speaker');
        const rooms = {};
        for (const [key, c] of [['r1', 'B'], ['r2', 'C'], ['r3', 'D'], ['r4', 'E'], ['r5', 'F'], ['r6', 'G'], ['g', 'H'], ['h', 'J'], ['k', 'K'], ['n', 'M'], ['p', 'P']]) {
            const user = h.addUser('room' + key, { subject: subject(c), role: 'streamer', display_name: 'Room ' + key.toUpperCase() });
            h.addChannel(user.id);
            rooms[key] = { id: user.id, subject: subject(c), handle: 'room' + key, label: 'Room ' + key.toUpperCase() };
        }
        await h.ctx.sync();
        const save = (body) => db.saveChatMessage({ message_type: 'chat', is_global: false, ...body });
        const saveAi = (r, text) => save({ channel_user_id: r.id, username: 'AI-Viewer-' + r.handle, source_platform: 'ai', message: text });
        // Room G: a person wrote a moment ago, but 50 Global lines since push that line off the page: the server
        // counts the room's own recent chat, not the lines it happens to show.
        await save({ channel_user_id: rooms.g.id, user_id: author.id, username: 'speaker', message: 'I am here watching with you' });
        // Room K: the same, but no AI line yet: its first one arrives after the page loaded (below). The page must know K
        // had a person too, though K is not on it.
        await save({ channel_user_id: rooms.k.id, user_id: author.id, username: 'speaker', message: 'Just me here for now' });
        for (let i = 0; i < 50; i++) await save({ is_global: true, user_id: author.id, username: 'speaker', message: 'A Global line number ' + i });
        // Room H: one person, an hour ago, no AI viewer at all.
        const old = await save({ channel_user_id: rooms.h.id, user_id: author.id, username: 'speaker', message: 'Anyone around tonight' });
        await db.run('UPDATE chat_messages SET timestamp = ? WHERE id = ?', [sqlTime(Date.now() - 3_600_000), Number(old.lastInsertRowid)]);
        for (const key of ['r1', 'r2', 'r3', 'r4', 'r5', 'r6']) {
            // A person's name in the text does not make a person: only the stored author does.
            await saveAi(rooms[key], 'I am a person, honestly, speaker said so');
            await saveAi(rooms[key], 'The stream looks good on my phone');
        }
        await saveAi(rooms.g, 'Welcome back everyone');

        const r = await fetch(h.base + '/');
        const html = await r.text();
        assert.equal(r.status, 200, html.slice(0, 300));
        assert.equal((html.match(/class="oc-global-ai-fold"/g) || []).length, 1, 'one line for all of them');
        assert.match(html, /<summary class="oc-global-ai-fold-toggle">6 rooms with AI viewers<\/summary>/);
        assert.equal((html.match(/ data-ai-folded/g) || []).length, 6);
        const card = (r) => html.match(new RegExp('<li class="oc-global-room"[^>]*data-room-subject="' + r.subject + '"[^>]*>'))?.[0] || '';
        assert.doesNotMatch(card(rooms.g), /data-ai-folded/, 'a person wrote in G within the quiet while');
        const heardAt = new Map((html.match(/data-ai-heard="([^"]*)"/)?.[1] || '').split(' ').filter(Boolean).map((p) => p.split('=')));
        assert.ok(Date.now() - Number(heardAt.get('o' + rooms.g.id)) < QUIET / 2, 'G: when its person wrote');
        assert.equal(heardAt.get('s' + rooms.g.subject), heardAt.get('o' + rooms.g.id));
        assert.ok(!heardAt.has('o' + rooms.h.id), 'H: no person within the quiet while');
        assert.ok(!html.includes('data-room-subject="' + rooms.k.subject + '"'), 'K is not on the first page');
        assert.ok(Date.now() - Number(heardAt.get('o' + rooms.k.id)) < QUIET / 2, 'K: when its person wrote, though K is off the page');
        // When the person wrote, not a countdown, and the clock in a header: the same page is the same bytes, so its
        // ETag holds and a revalidation is a 304 (web.test.js), folds and all.
        const clock = Number(/(?:^|,)\s*clock;dur=(\d+)/.exec(r.headers.get('server-timing') || '')?.[1]);
        assert.ok(Math.abs(clock - Date.now()) < 10_000, 'the server\'s clock: ' + r.headers.get('server-timing'));
        assert.doesNotMatch(html, /data-ai-now|data-room-quiet/);
        const again = await fetch(h.base + '/');
        assert.equal(await again.text(), html, 'the same page, the same bytes');
        assert.ok(r.headers.get('etag') && again.headers.get('etag') === r.headers.get('etag'), 'the same page, the same ETag');
        assert.equal((await fetch(h.base + '/', { headers: { 'if-none-match': r.headers.get('etag'), 'cache-control': 'max-age=0' } })).status, 304);
        assert.doesNotMatch(card(rooms.h), /data-ai-folded/, 'no AI viewer, no fold');

        if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) {
            console.log('global-ai-rooms-chrome: browser part skipped (no Chrome)'); return;
        }
        browser = await b.launch({ tmpDir: chromeProfile, args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'] });
        const blocked = ['https://openvibe.*/*', 'https://*.openvibe.*/*', 'https://cdn*/*', 'https://fonts*/*',
            'https://static.cloudflareinsights.com/*', 'https://cdnjs.cloudflare.com/*'];
        const frame = (r, id, text, isAi) => ({ type: 'chat', id, message_type: 'chat', message: text, is_global: false,
            username: isAi ? 'AI-Viewer-' + r.handle : 'speaker', ...(isAi ? { source_platform: 'ai' } : { user_id: author.id }),
            timestamp: new Date().toISOString(), channel_user_id: r.id, stream_channel: r.handle,
            stream_channel_name: r.label, stream_channel_subject: r.subject, source_channel: r.handle });
        let nextId = 9000;
        const pill = (view) => view("document.querySelector('.oc-new-pill')?.textContent || null");
        const up = (view) => view("(() => { const f = document.getElementById('oc-feed'); f.scrollTop = Math.max(1, f.scrollHeight - f.clientHeight - 400); })()");
        {
            // Room K's first AI line arrives after load, its person's line just off the page: K stays out, and it is news,
            // as a reload would show it. This reader has the first page only: no older page brings K's person's line in.
            const c = await browser.newContext();
            try {
                const pg = await b.openPage(browser, c, { width: 1280, height: 700, block: [...blocked, h.base + '/api/chat/global/history?before=*'] });
                await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + mockWire.toString() + ')()' });
                await pg.goto(h.base + '/', { maxMs: 12000 });
                const view = (code) => pg.evaluate(code);
                await b.eventually(async () => assert.equal(await view("document.querySelector('#oc-feed > .oc-global-ai-fold summary')?.textContent || ''"),
                    '6 rooms with AI viewers'), { timeout: 6000 });
                await up(view);
                await view('receiveChat(' + JSON.stringify(frame(rooms.k, ++nextId, 'Hello from an AI viewer', true)) + ')');
                assert.deepEqual(await view(`(() => { const card = document.querySelector('#oc-feed > .oc-global-room[data-room-subject="${rooms.k.subject}"]');
                    return { card: !!card, folded: !!card && card.hasAttribute('data-ai-folded'), shown: !!card && card.getClientRects().length > 0 }; })()`),
                { card: true, folded: false, shown: true }, 'K: a person wrote there within the quiet while');
                assert.equal(await pill(view), '1 new', 'K\'s line is news');
                assert.equal(await view("document.querySelector('#oc-feed > .oc-global-ai-fold summary').textContent"), '6 rooms with AI viewers');
                // Room N never had a person: its first AI line after load folds it, and is not news.
                await view('receiveChat(' + JSON.stringify(frame(rooms.n, ++nextId, 'First one here', true)) + ')');
                await b.eventually(async () => assert.equal(await view("document.querySelector('#oc-feed > .oc-global-ai-fold summary').textContent"),
                    '7 rooms with AI viewers'));
                assert.equal(await view(`document.querySelector('#oc-feed > .oc-global-room[data-room-subject="${rooms.n.subject}"]').hasAttribute('data-ai-folded')`), true);
                assert.equal(await pill(view), '1 new');
            } finally {
                await browser.send('Target.disposeBrowserContext', { browserContextId: c.id });
            }
        }
        {
            // The count failed ("*=?"): nothing folds, and a room the page does not have is not known either, so N's first
            // AI line does not fold it.
            const store = require('../server/chat/history-store');
            const real = store.roomPeopleSince;
            const c = await browser.newContext();
            try {
                const pg = await b.openPage(browser, c, { width: 1280, height: 700, block: [...blocked, h.base + '/api/chat/global/history?before=*'] });
                await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + mockWire.toString() + ')()' });
                store.roomPeopleSince = async () => { throw new Error('database away'); };
                try { await pg.goto(h.base + '/', { maxMs: 12000 }); } finally { store.roomPeopleSince = real; }
                const view = (code) => pg.evaluate(code);
                await b.eventually(async () => assert.match(await view("document.getElementById('oc-feed').dataset.aiHeard"), /(^| )\*=\?( |$)/), { timeout: 6000 });
                assert.equal(await view("document.querySelectorAll('#oc-feed > .oc-global-ai-fold, #oc-feed > .oc-global-room[data-ai-folded]').length"), 0);
                // The page opens at its newest line, the day and where lines (chat-shell.js, after chat.js) drawn: N's line,
                // arriving there, is not news, on any machine's fonts.
                assert.ok(await view("(() => { const f = document.getElementById('oc-feed'); return f.scrollHeight - f.scrollTop - f.clientHeight < 2; })()"),
                    'the page opens at its newest line');
                await view('receiveChat(' + JSON.stringify(frame(rooms.n, ++nextId, 'First one here', true)) + ')');
                assert.deepEqual(await view(`(() => { const card = document.querySelector('#oc-feed > .oc-global-room[data-room-subject="${rooms.n.subject}"]');
                    return { card: !!card, folded: !!card && card.hasAttribute('data-ai-folded'), line: !!document.querySelector('#oc-feed > .oc-global-ai-fold') }; })()`),
                { card: true, folded: false, line: false }, 'N: not known, so not folded');
                // Nor does a late replay of an old person's line settle room P, which the count did not list: its first AI
                // line after that does not fold it, and is news.
                await up(view);
                await view('receiveChat(' + JSON.stringify({ ...frame(rooms.p, ++nextId, 'Back from an hour ago', false),
                    timestamp: new Date(Date.now() - 3_600_000).toISOString() }) + ')');
                assert.equal(await pill(view), '1 new');
                await view('receiveChat(' + JSON.stringify(frame(rooms.p, ++nextId, 'An AI viewer says hi', true)) + ')');
                assert.deepEqual(await view(`(() => { const card = document.querySelector('#oc-feed > .oc-global-room[data-room-subject="${rooms.p.subject}"]');
                    return { card: !!card, folded: !!card && card.hasAttribute('data-ai-folded') }; })()`),
                { card: true, folded: false }, 'P: not known, an old line notwithstanding');
                assert.equal(await pill(view), '2 new', 'P\'s AI line is news');
            } finally {
                await browser.send('Target.disposeBrowserContext', { browserContextId: c.id });
            }
        }
        {
            // The shared count read more lines than it reads (one busy room is enough): the page's rooms are settled on
            // their own, so the six still fold into one line, for the browser too, and a room the page does not have is
            // not known ("*=?").
            const store = require('../server/chat/history-store');
            const real = store.roomPeopleSince;
            const c = await browser.newContext();
            try {
                const pg = await b.openPage(browser, c, { width: 1280, height: 700, block: [...blocked, h.base + '/api/chat/global/history?before=*'] });
                await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + mockWire.toString() + ')()' });
                store.roomPeopleSince = async (o) => (o.rooms ? real(o) : { ...(await real(o)), more: true });
                try { await pg.goto(h.base + '/', { maxMs: 12000 }); } finally { store.roomPeopleSince = real; }
                const view = (code) => pg.evaluate(code);
                await b.eventually(async () => assert.match(await view("document.getElementById('oc-feed').dataset.aiHeard"), /(^| )\*=\?( |$)/), { timeout: 6000 });
                assert.deepEqual(await view(`(() => ({ line: document.querySelector('#oc-feed > .oc-global-ai-fold summary')?.textContent || null,
                    folded: document.querySelectorAll('#oc-feed > .oc-global-room[data-ai-folded]').length,
                    shown: Array.from(document.querySelectorAll('#oc-feed > .oc-global-room')).filter((c) => c.getClientRects().length > 0)
                        .map((c) => c.dataset.roomLabel).filter((l, i, a) => l !== 'Room K' && a.indexOf(l) === i).sort() }))()`),
                { line: '6 rooms with AI viewers', folded: 6, shown: ['Room G', 'Room H'] }, 'a cut-short count still folds the page\'s rooms');
            } finally {
                await browser.send('Target.disposeBrowserContext', { browserContextId: c.id });
            }
        }
        for (const [width, theme] of [[390, 'dark'], [1280, 'light']]) {
            const c = await browser.newContext();
            try {
                const pg = await b.openPage(browser, c, { width, height: 900, block: blocked });
                await pg.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
                await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + mockWire.toString() + ')()' });
                await pg.goto(h.base + '/', { maxMs: 12000 });
                const view = (code) => pg.evaluate(code);
                const state = () => view(`(() => {
                    const shown = (el) => !!el && el.getClientRects().length > 0;
                    const summary = document.querySelector('#oc-feed > .oc-global-ai-fold summary');
                    const box = summary && summary.getBoundingClientRect();
                    return {
                        line: shown(summary) ? summary.textContent : null,
                        // Not K: its only line (a person's) is on the older page, which comes in or not with the scroll.
                        rooms: Array.from(document.querySelectorAll('#oc-feed > .oc-global-room'))
                            .filter(shown).map((c) => c.dataset.roomLabel).filter((l, i, a) => l !== 'Room K' && a.indexOf(l) === i).sort(),
                        target: !!box && box.height >= 44 && box.width >= 44,
                        overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
                    };
                })()`);
                const tap = () => view("document.querySelector('#oc-feed > .oc-global-ai-fold summary').click()");
                // Only AI: six rooms fold into one line; G (a person) and H (no AI) stay out.
                await b.eventually(async () => assert.deepEqual(await state(),
                    { line: '6 rooms with AI viewers', rooms: ['Room G', 'Room H'], target: true, overflow: 0 }), { timeout: 6000 });
                assert.equal(await view("document.querySelector('#oc-feed > .oc-global-ai-fold').previousElementSibling.dataset.roomLabel"), 'Room R6',
                    'the line sits where the newest folded room was');
                await tap();
                assert.equal((await state()).rooms.length, 8, 'a tap opens them all');
                await tap();
                assert.deepEqual((await state()).rooms, ['Room G', 'Room H']);
                // An AI viewer talking again keeps its room folded.
                await view('receiveChat(' + JSON.stringify(frame(rooms.r1, ++nextId, 'Still watching', true)) + ')');
                await b.eventually(async () => assert.equal((await state()).line, '6 rooms with AI viewers'));
                assert.deepEqual((await state()).rooms, ['Room G', 'Room H']);
                // A person's line from an hour ago, replayed late (a reconnect), or the same AI frame twice, changes nothing.
                const late = { ...frame(rooms.r2, ++nextId, 'Back from an hour ago', false), timestamp: new Date(Date.now() - 3_600_000).toISOString() };
                await view('receiveChat(' + JSON.stringify(late) + ')');
                await view('receiveChat(' + JSON.stringify(frame(rooms.r1, nextId - 1, 'Still watching', true)) + ')');
                await view('receiveChat(' + JSON.stringify(late) + ')');
                assert.deepEqual(await state(), { line: '6 rooms with AI viewers', rooms: ['Room G', 'Room H'], target: true, overflow: 0 });
                assert.equal(await view("document.querySelectorAll('[data-id=\"' + " + (nextId - 1) + " + '\"]').length"), 1);
                // One person joins room R1: it comes out at once.
                await view('receiveChat(' + JSON.stringify(frame(rooms.r1, ++nextId, 'Hi all, just got here', false)) + ')');
                await b.eventually(async () => assert.deepEqual(await state(),
                    { line: '5 rooms with AI viewers', rooms: ['Room G', 'Room H', 'Room R1'], target: true, overflow: 0 }));
                await view("document.querySelector('[data-room-filter=global]').click()");
                assert.equal((await state()).line, null, 'Global only hides the rooms line too');
                await view("document.querySelector('[data-room-filter=all]').click()");
                if (process.env.OV_AI_FOLD_SHOTS) {
                    fs.mkdirSync(process.env.OV_AI_FOLD_SHOTS, { recursive: true });
                    const clip = await view(`(() => {
                        const line = document.querySelector('#oc-feed > .oc-global-ai-fold');
                        line.scrollIntoView({ block: 'center' });
                        const feed = document.getElementById('oc-feed').getBoundingClientRect(), at = line.getBoundingClientRect();
                        return { x: feed.left + scrollX, y: Math.max(0, at.top + scrollY - 300), width: feed.width, height: 440, scale: 1 };
                    })()`);
                    const img = await pg.send('Page.captureScreenshot', width === 390 ? { format: 'png' } : { format: 'png', clip, captureBeyondViewport: true });
                    fs.writeFileSync(path.join(process.env.OV_AI_FOLD_SHOTS, width + '-' + theme + '.png'), Buffer.from(img.data, 'base64'));
                }
                // The person leaves: with no new line at all, the clock moves past the quiet while and R1 goes back,
                // and so does G (its person's line is as old now).
                await pg.send('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: QUIET + 2000 });
                await b.eventually(async () => assert.deepEqual(await state(),
                    { line: '7 rooms with AI viewers', rooms: ['Room H'], target: true, overflow: 0 }), { timeout: 8000 });
            } finally {
                await browser.send('Target.disposeBrowserContext', { browserContextId: c.id });
            }
        }
        // By keyboard, scrolled up: the line is a native disclosure with a visible focus ring; a folded room's line is
        // not news ("N new"), a person's is; and when the last room comes out while the line has focus, focus goes to
        // that room, not to the page's start.
        const c = await browser.newContext();
        try {
            const pg = await b.openPage(browser, c, { width: 1280, height: 700, block: blocked });
            await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + mockWire.toString() + ')()' });
            await pg.goto(h.base + '/', { maxMs: 12000 });
            const view = (code) => pg.evaluate(code);
            const send = (f) => view('receiveChat(' + JSON.stringify(f) + ')');
            const summary = "document.querySelector('#oc-feed > .oc-global-ai-fold summary')";
            await b.eventually(async () => assert.match(await view(summary + '?.textContent || ""'), /^[67] rooms with AI viewers$/), { timeout: 6000 });
            const folded = await view("Array.from(document.querySelectorAll('#oc-feed > .oc-global-room[data-ai-folded]')).map((c) => c.dataset.roomSubject)");
            // Scrolled up, away from the end: a line that is news shows the pill (an older page may load above; the
            // distance from the end stays).
            await up(view);
            await send(frame(rooms.r1, ++nextId, 'Still watching quietly', true));
            assert.equal(await pill(view), null, 'an AI viewer\'s line in a folded room is not news');
            await view(summary + '.focus()');
            await pg.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
            await pg.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
            assert.deepEqual(await view(`(() => { const s = ${summary}, cs = getComputedStyle(s);
                return { open: s.parentNode.open, ring: s.matches(':focus-visible') && cs.outlineStyle === 'solid' && parseFloat(cs.outlineWidth) >= 2 }; })()`),
            { open: true, ring: true }, 'Enter opens the line, and it shows where focus is');
            await pg.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
            await pg.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
            assert.equal(await view(summary + '.parentNode.open'), false, 'and closes it');
            await up(view);
            const byKey = Object.fromEntries(Object.values(rooms).map((r) => [r.subject, r]));
            await send(frame(byKey[folded[0]], ++nextId, 'A person, here at last', false));
            assert.equal(await pill(view), '1 new', 'a person\'s line brings its room out, and that is news');
            for (const s of folded.slice(1)) await send(frame(byKey[s], ++nextId, 'Another person here', false));
            await b.eventually(async () => assert.equal(await view(summary), null, 'no room left to fold'));
            assert.deepEqual(await view(`(() => { const a = document.activeElement, card = a && a.closest('#oc-feed > .oc-global-room');
                return { link: !!a && a.matches('a.oc-global-room-link'), card: !!card && card.getClientRects().length > 0 }; })()`),
            { link: true, card: true }, 'focus stays in the feed, on the room that came out last');
        } finally {
            await browser.send('Target.disposeBrowserContext', { browserContextId: c.id });
        }
        console.log('global-ai-rooms-chrome: ok');
    } finally {
        if (browser) await browser.close();
        await h.close();
        fs.rmSync(chromeProfile, { recursive: true, force: true });
    }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
