'use strict';
/** Global room cards keep each room's AI viewers in their own card: first paint, the real HTTP replay after a reconnect,
 *  each room's own history, and the page without the room asset. Moved out of the global-room-cards Chrome tests, whose
 *  four viewports alone come near the runner's 60 s for one file on CI. */
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const b = require('openvibe-shared/browser-harness');
const { mark } = require('../server/web/global-room-feed');
const { boot } = require('./helpers');

assert.equal(typeof mark?.classifyGlobalRoomOrigin, 'function', 'the pinned Shared release must activate room cards');
if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) {
    console.log('global-room-scope-chrome: skipped (no Chrome)'); process.exit(0);
}

const OWNER = 'usr_01KKCNDTNGJF6J0A5T9F902Z8A';
const SITE = 'https://openvibe.chat';
const wire = (origin, id, text, ai = false) => ({ type: 'chat', id, message_type: 'chat', message: text,
    username: ai ? 'luckymuffin42' : 'Speaker', timestamp: '2026-12-19T11:00:00Z',
    is_global: origin === 'global', ...(ai ? { source_platform: 'ai' } : {}),
    ...(origin === 'room' ? { stream_channel: 'gravegatekeeper', stream_channel_name: 'GraveGateKeeper',
        stream_channel_subject: OWNER, channel_user_id: 100, source_stream_id: 200, stream_id: 200 } : {}) });
function mockSocket() {
    // Only the socket is a stand-in, so the test can close it and hand it frames; history is read over real HTTP.
    class LocalSocket {
        constructor() {
            window.chatSocket = this;
            this.readyState = 1;
            setTimeout(() => this.onopen(), 0);
        }
        send(text) {
            if (JSON.parse(text).type === 'join') queueMicrotask(() => this.onmessage({ data: '{"type":"auth"}' }));
        }
    }
    window.WebSocket = LocalSocket;
    window.receiveChat = (frame) => window.chatSocket.onmessage({ data: JSON.stringify(frame) });
}

(async () => {
    const h = await boot({ env: { CHAT_WEB_URL: SITE } });
    let browser;
    const chromeProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-global-scope-'));
    try {
        const owner = h.addUser('gravegatekeeper', { subject: OWNER, role: 'streamer', display_name: 'GraveGateKeeper' });
        const author = h.addUser('speaker');
        const channel = h.addChannel(owner.id);
        const stream = h.addStream(owner.id, channel);
        await h.ctx.sync();
        const db = require('../server/db/database');
        const save = (body) => db.saveChatMessage({ message_type: 'chat', user_id: author.id, username: 'speaker', ...body });
        browser = await b.launch({ tmpDir: chromeProfile, args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'] });
        const blocked = ['https://openvibe.*/*', 'https://*.openvibe.*/*', 'https://cdn*/*', 'https://fonts*/*',
            'https://static.cloudflareinsights.com/*', 'https://cdnjs.cloudflare.com/*'];

        const otherSubject = 'usr_01KKCNDTNGJF6J0A5T9F902Z8B';
        const other = h.addUser('nightgarden', { subject: otherSubject, role: 'streamer', display_name: 'Night Garden' });
        h.addChannel(other.id);
        await h.ctx.sync();
        const viewer = async (room, message, streamId) => Number((await save({
            stream_id: streamId, channel_user_id: room.id, is_global: false,
            username: 'SameViewerName', user_id: null, source_platform: 'ai', message,
        })).lastInsertRowid);
        const firstRoomLine = await viewer(owner, 'Sunroom before reconnect', stream);
        const secondRoomLine = await viewer(other, 'Night Garden before reconnect');
        const context = await browser.newContext();
        try {
            const pg = await b.openPage(browser, context, { width: 390, height: 900, block: blocked });
            await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + mockSocket.toString() + ')()' });
            const renderedRooms = (ids) => pg.evaluate(`(${JSON.stringify(ids)}).map(id => {
                const row = document.querySelector('#oc-feed [data-id="' + id + '"]');
                const card = row?.closest('.oc-global-room');
                return [card?.dataset.roomSubject || null, !!row?.querySelector('.chat-ai-badge')];
            })`);
            const expectedRooms = [[OWNER, true], [otherSubject, true]];
            await pg.send('Emulation.setScriptExecutionDisabled', { value: true });
            await pg.goto(h.base + '/', { maxMs: 12000 });
            assert.deepEqual(await renderedRooms([firstRoomLine, secondRoomLine]), expectedRooms, 'server-rendered scope');
            await pg.send('Emulation.setScriptExecutionDisabled', { value: false });
            await pg.goto(h.base + '/', { maxMs: 12000 });
            await b.eventually(async () => {
                assert.ok(await pg.evaluate('typeof window.chatSocket?.onclose === "function"'), 'socket can reconnect');
            }, { timeout: 4000 });

            const firstRecovered = await viewer(owner, 'Sunroom while offline', stream);
            const secondRecovered = await viewer(other, 'Night Garden while offline');
            await pg.evaluate('window.chatSocket.onclose()');
            await b.eventually(async () => {
                assert.deepEqual(await renderedRooms([firstRecovered, secondRecovered]), expectedRooms, 'actual HTTP replay scope');
            }, { timeout: 8000 });
            await pg.evaluate("document.querySelector('[data-room-filter=global]').click()");
            assert.deepEqual(await pg.evaluate(`(${JSON.stringify([firstRecovered, secondRecovered])}).map(id =>
                document.querySelector('#oc-feed [data-id="' + id + '"]').getClientRects().length)`), [0, 0]);

            for (const [subject, before, after] of [[OWNER, firstRoomLine, firstRecovered], [otherSubject, secondRoomLine, secondRecovered]]) {
                const roomHistory = '/api/chat/channel/by-subject/' + subject + '/history';
                const page = await h.http('GET', roomHistory);
                assert.equal(page.status, 200);
                assert.deepEqual(page.body.messages.filter((m) => m.username === 'SameViewerName').map((m) => m.id), [after, before]);
                const delta = await h.http('GET', roomHistory + '?after_id=' + before);
                assert.equal(delta.status, 200);
                assert.deepEqual(delta.body.messages.map((m) => [m.id, m.source_platform]), [[after, 'ai']]);
            }
        } finally {
            await browser.send('Target.disposeBrowserContext', { browserContextId: context.id });
        }
        const phrase = 'Room scope sample';
        const firstAi = await viewer(other, phrase + ' on first paint');
        const firstReply = Number((await save({ is_global: true, message: 'Reply on first paint', reply_to_id: firstAi })).lastInsertRowid);
        const fallback = await browser.newContext();
        try {
            const pg = await b.openPage(browser, fallback, { width: 390, height: 900,
                block: [...blocked, '*/web/global-room-feed.js*'] });
            await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + mockSocket.toString() + ')()' });
            await pg.goto(h.base + '/', { maxMs: 12000 });
            await b.eventually(async () => {
                assert.ok(await pg.evaluate('typeof window.chatSocket?.onclose === "function"'));
            }, { timeout: 4000 });
            assert.equal(await pg.evaluate('typeof window.OvGlobalRoomFeed'), 'undefined');
            assert.ok(await pg.evaluate("!!document.querySelector('.oc-global-room .chat-ai-badge')"),
                'server-rendered AI messages stay available in their own cards');
            const row = (id) => pg.evaluate(`!!document.querySelector('#oc-feed [data-id="${id}"]')`);
            const quote = (id) => pg.evaluate(`document.querySelector('#oc-feed [data-id="${id}"] .oc-reply-to')?.textContent || ''`);
            assert.ok(!(await quote(firstReply)).includes(phrase), 'first paint keeps the room text inside its card');
            const roomOnly = await viewer(other, phrase + ' while offline');
            const person = Number((await save({ is_global: true, reply_to_id: roomOnly, message: phrase + ' in ordinary Global' })).lastInsertRowid);
            const secondPerson = Number((await save({ is_global: true, reply_to_id: person, message: 'Ordinary Global reply' })).lastInsertRowid);
            await pg.evaluate('window.chatSocket.onclose()');
            await b.eventually(async () => {
                assert.ok(await row(person), 'ordinary Global messages still recover without the room asset');
            }, { timeout: 8000 });
            assert.equal(await row(roomOnly), false, 'a recovered AI viewer cannot appear outside a room card');
            assert.ok(!(await quote(person)).includes(phrase), 'the recovered quote cannot carry room text into Global');
            assert.match(await quote(secondPerson), /in ordinary Global/, 'ordinary quotes still carry their text');

            await pg.evaluate(`receiveChat(${JSON.stringify(wire('room', 900, phrase + ' live', true))})`);
            assert.equal(await row(900), false, 'a live AI viewer cannot appear outside a room card');
            await pg.evaluate(`document.querySelector('#oc-feed [data-id="${person}"]').remove();
                document.getElementById('oc-find').click();
                const field = document.querySelector('.oc-find-input');
                field.value = ${JSON.stringify(phrase)};
                field.dispatchEvent(new Event('input', { bubbles: true }));`);
            await b.eventually(async () => {
                assert.deepEqual(await pg.evaluate("Array.from(document.querySelectorAll('.oc-find-words'), x => x.textContent)"),
                    [phrase + ' in ordinary Global'], 'Find omits viewers while preserving ordinary Global matches');
            }, { timeout: 6000 });
            await pg.evaluate("document.querySelector('.oc-find-go').click()");
            await b.eventually(async () => {
                assert.equal(await pg.evaluate("document.querySelector('.oc-find-row.is-hit .oc-find-words')?.textContent"), phrase + ' in ordinary Global');
            }, { timeout: 6000 });
            assert.doesNotMatch(await pg.evaluate("document.querySelector('.oc-find-list').textContent"), /sample on first paint|while offline/,
                'older Find context cannot put room viewers in its flat list');
        } finally {
            await browser.send('Target.disposeBrowserContext', { browserContextId: fallback.id });
        }

    } finally {
        if (browser) await browser.close();
        await h.close();
        fs.rmSync(chromeProfile, { recursive: true, force: true });
    }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
