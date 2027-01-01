'use strict';
/** The real SSR route (including the default Live embed's Global target), then Chat's browser/socket renderer. */
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const b = require('openvibe-shared/browser-harness');
const { mark } = require('../server/web/global-room-feed');
const { boot } = require('./helpers');

// This source-only draft can be stored before the release-train pin, but a released pin must activate it.
const sharedPin = require('../package.json').dependencies['openvibe-shared'];
if (!mark && sharedPin.endsWith('/v4.472.0.tar.gz')) {
    const layout = fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'layout.js'), 'utf8');
    assert.match(layout, /o\.script && chatAiMark/);
    console.log('global-room-cards-chrome: actual v4.472.0 pin predates room cards; activation guarded');
    process.exit(0);
}
assert.equal(typeof mark?.classifyGlobalRoomOrigin, 'function', 'the pinned Shared release must activate room cards');
if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) {
    console.log('global-room-cards-chrome: skipped (no Chrome)'); process.exit(0);
}

const OWNER = 'usr_01KKCNDTNGJF6J0A5T9F902Z8A';
const SITE = 'https://openvibe.chat';
const tally = "(() => ({ cards: document.querySelectorAll('#oc-feed > .oc-global-room').length, " +
    "global: document.querySelectorAll('#oc-feed > .oc-msg').length, " +
    "shown: Array.from(document.querySelectorAll('#oc-feed > .oc-global-room, #oc-feed > .oc-msg')).filter(x => x.getClientRects().length).length, " +
    "nested: document.querySelectorAll('.oc-global-room-lines .oc-msg').length, " +
    "visibleAi: Array.from(document.querySelectorAll('.oc-global-room .chat-ai-badge')).filter(x => x.getClientRects().length).length, " +
    "overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth), " +
    "folds: document.querySelectorAll('.oc-global-room[data-room-fold]').length }))()";
const wire = (origin, id, text, ai = false) => ({ type: 'chat', id, message_type: 'chat', message: text,
    username: ai ? 'luckymuffin42' : 'Speaker', timestamp: '2026-12-19T11:00:00Z',
    is_global: origin === 'global', ...(ai ? { source_platform: 'ai' } : {}),
    ...(origin === 'room' ? { stream_channel: 'gravegatekeeper', stream_channel_name: 'GraveGateKeeper',
        stream_channel_subject: OWNER, channel_user_id: 100, source_stream_id: 200, stream_id: 200 } : {}) });
function mockWire(realHistory = false) {
    // Only the browser's transport is mocked, to control exact ordering; the HTML, CSP, routes, data and assets are real.
    window.chatSockets = [];
    window.historyReads = [];
    class LocalSocket {
        constructor() {
            window.chatSocket = this;
            window.chatSockets.push(this);
            this.readyState = 1;
            setTimeout(() => this.onopen(), 0);
        }
        send(text) {
            if (JSON.parse(text).type === 'join') queueMicrotask(() => this.onmessage({ data: '{"type":"auth"}' }));
        }
    }
    window.WebSocket = LocalSocket;
    const originalFetch = window.fetch.bind(window);
    window.fetch = (url, opts) => {
        if (!realHistory && typeof url === 'string' && url.startsWith('/api/chat/global/history?')) {
            if (url.includes('after_id=')) return new Promise((resolve) => {
                window.historyReads.push({
                    after: Number(new URL(url, location.href).searchParams.get('after_id')),
                    finish: (body) => resolve({ ok: !!body, json: async () => body }),
                });
            });
            if (window.pageOlder) {
                const body = window.pageOlder; window.pageOlder = null;
                return Promise.resolve({ ok: true, json: async () => body });
            }
        }
        return originalFetch(url, opts);
    };
    window.receiveChat = (frame) => window.chatSocket.onmessage({ data: JSON.stringify(frame) });
}

(async () => {
    const h = await boot({ env: { CHAT_WEB_URL: SITE } });
    let browser;
    const chromeProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-global-card-'));
    try {
        const owner = h.addUser('gravegatekeeper', { subject: OWNER, role: 'streamer', display_name: 'GraveGateKeeper' });
        const author = h.addUser('speaker');
        const channel = h.addChannel(owner.id);
        const stream = h.addStream(owner.id, channel);
        await h.ctx.sync();
        const db = require('../server/db/database');
        const save = (body) => db.saveChatMessage({ message_type: 'chat', user_id: author.id, username: 'speaker', ...body });
        for (let i = 0; i < 5; i++) {
            const human = i % 2 === 0;
            await save({ is_global: false, stream_id: stream, channel_user_id: owner.id, user_id: human ? author.id : null,
                username: human ? 'speaker' : 'AI-Viewer-' + (i % 4),
                source_platform: human ? null : 'ai',
                message: human ? 'We finished the new room layout. ||The stream is tomorrow.||' : 'The room looks good on my phone.' });
        }
        for (let i = 0; i < 3; i++) await save({ is_global: true, message: 'A true Global message number ' + i });
        await save({ is_global: true, user_id: null, source_platform: 'ai', message: 'Unbound AI must not become Global' });
        await save({ is_global: false, user_id: null, source_platform: 'ai', message: 'Unbound row must not show' });
        // Verify the real default Live entry point and both current and legacy embed cookies before any browser JS runs.
        const bootstrap = await fetch(h.base + '/embed/app?path=%2F', { headers: { referer: 'https://openvibe.live/chat' } });
        assert.equal(bootstrap.status, 200);
        assert.match(bootstrap.headers.get('content-security-policy'), /frame-ancestors https:\/\/openvibe\.live;/);
        assert.match(await bootstrap.text(), /id="oc-embed-boot" data-path="\/"/);
        const helper = await fetch(h.base + '/shared/chat-ai-mark-client.js');
        assert.equal(helper.status, 200, 'the released browser helper is actually served, not just installed on disk');
        assert.match(await helper.text(), /ovChatAiMark/);
        for (const cookie of [null, 'ov_embed=https%3A%2F%2Fopenvibe.live', 'ov_embed=1']) {
            const opts = cookie ? { headers: { cookie } } : {};
            const r = await fetch(h.base + '/', opts);
            const html = await r.text();
            assert.equal(r.status, 200, html.slice(0, 300));
            assert.equal((html.match(/class="oc-global-room"/g) || []).length, 1);
            assert.match(html, /class="oc-global-room-link" href="https:\/\/openvibe\.live\/u\/[^"]+" target="_blank" rel="noopener">in GraveGateKeeper’s room/);
            // The newest of the five is on the card; the four before it wait under one slim line with their writers' faces.
            assert.match(html, /<details class="oc-global-room-disclosure"><summary class="oc-global-room-toggle"><span class="oc-global-room-faces" aria-hidden="true">(<i class="oc-global-room-face"><\/i>){1,3}<\/span><span class="oc-global-room-say"><span class="oc-global-room-n">4<\/span><span class="oc-global-room-what"> earlier in GraveGateKeeper’s room<\/span><\/span><\/summary>/);
            assert.doesNotMatch(html, /oc-global-room-fade|class="oc-msg" hidden data-id/);
            assert.doesNotMatch(html, /oc-global-room-count|oc-global-room-preview/);
            assert.doesNotMatch(html, /Unbound row must not show|Unbound AI must not become Global/);
            assert.match(html, /chat-ai-mark-client\.js.*defer/);
            if (cookie) {
                assert.match(r.headers.get('content-security-policy'), /frame-ancestors [^;]*https:\/\/openvibe\.live/);
                assert.match(html, /data-embed-origins="[^"]*https:\/\/openvibe\.live/);
            }
        }
        browser = await b.launch({ tmpDir: chromeProfile, args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'] });
        const blocked = ['https://openvibe.*/*', 'https://*.openvibe.*/*', 'https://cdn*/*', 'https://fonts*/*',
            'https://static.cloudflareinsights.com/*', 'https://cdnjs.cloudflare.com/*'];
        const shots = process.env.OV_ROOM_ROW_SHOTS;
        for (const [width, theme] of [[390, 'dark'], [390, 'light'], [1280, 'dark'], [1280, 'light']]) {
            const c = await browser.newContext();
            try {
                const pg = await b.openPage(browser, c, { width, height: 900, block: [...blocked, '*/web/global-room-feed.js*'] });
                await pg.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
                await pg.send('Emulation.setScriptExecutionDisabled', { value: true });
                await pg.goto(h.base + '/', { maxMs: 12000 });
                const details = "document.querySelector('.oc-global-room-disclosure')";
                const summary = details + '.querySelector("summary")';
                const last = details + '.querySelector(".oc-msg:last-child")';
                await b.eventually(async () => {
                    assert.equal(await pg.evaluate(details + '?.open ?? null'), false);
                    assert.equal(await pg.evaluate(`getComputedStyle(${summary}).minBlockSize`), '44px');
                }, { timeout: 6000 });
                await pg.evaluate(summary + '.textContent += " ' + 'LongRoomName'.repeat(8) + '’s room"');
                assert.equal(await pg.evaluate(`(() => {
                    const feed = document.getElementById('oc-feed');
                    const control = ${summary}.getBoundingClientRect();
                    return control.width >= 44 && control.height >= 44 && control.right <= feed.getBoundingClientRect().right
                        && feed.scrollWidth <= feed.clientWidth;
                })()`), true, 'native disclosure label wraps even without spaces');
                await pg.evaluate(summary + '.click()');
                assert.deepEqual(await pg.evaluate(`[location.pathname, ${details}?.open]`), ['/', true]);
                assert.ok(await pg.evaluate(last + '.getBoundingClientRect().height > 0'), 'the fifth message is reachable with scripts disabled');
            } finally {
                await browser.send('Target.disposeBrowserContext', { browserContextId: c.id });
            }
        }
        for (const [width, theme] of [[390, 'dark'], [390, 'light'], [1280, 'dark'], [1280, 'light']]) {
            const c = await browser.newContext();
            try {
                const pg = await b.openPage(browser, c, { width, height: 900, block: blocked });
                await pg.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
                await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + mockWire.toString() + ')()' });
                if (width === 390) await pg.send('Network.setCookie', { name: 'ov_embed', value: 'https%3A%2F%2Fopenvibe.live', url: h.base + '/' });
                await pg.goto(h.base + '/', { maxMs: 12000 });
                const view = (code) => pg.evaluate(code);
                const room = "document.querySelector('.oc-global-room')";
                const toggle = room + ".querySelector('.oc-global-room-toggle')";
                const visible = "Array.from(" + room + ".querySelectorAll('.oc-msg'), row => !!row.getClientRects().length)";
                await b.eventually(async () => {
                    assert.equal(await view(room + ".querySelector('.oc-msg.is-first')?.dataset.initial"), 'S', 'the ordinary sender avatar is applied to room rows');
                }, { timeout: 4000 });
                await view(`(() => {
                    const html = document.documentElement;
                    html.style.colorScheme = '${theme}';
                    ${theme === 'light' ? `for (const [key, value] of Object.entries({
                        '--bg-primary': '#f3f6fb', '--bg-secondary': '#fff', '--bg-tertiary': '#eef2f8',
                        '--text-primary': '#19233a', '--text-secondary': '#54647c', '--border-color': '#d4dfec', '--accent': '#255cbb',
                    })) html.style.setProperty(key, value);` : ''}
                })()`);
                const shot = async (state) => {
                    if (!shots || width !== 390) return;
                    fs.mkdirSync(shots, { recursive: true });
                    const clip = await view(`(() => {
                        const feed = document.getElementById('oc-feed').getBoundingClientRect();
                        return { x: feed.left + scrollX, y: feed.top + scrollY,
                            width: feed.width, height: Math.min(460, feed.height), scale: 1 };
                    })()`);
                    const img = await pg.send('Page.captureScreenshot', { format: 'png', clip });
                    fs.writeFileSync(path.join(shots, theme + '-' + state + '.png'), Buffer.from(img.data, 'base64'));
                };
                assert.deepEqual(await view(tally), { cards: 1, global: 3, shown: 4, nested: 5, visibleAi: 0, overflow: 0, folds: 1 });
                assert.deepEqual(await view(visible), [false, false, false, false, true], 'the newest line is the one shown');
                assert.equal(await view(room + ".querySelector('details') === null"), true);
                assert.equal(await view("getComputedStyle(" + room + ").borderTopWidth"), '0px', 'the card is a shade, not a border inside a border');
                assert.equal(await view("getComputedStyle(" + room + ").maskImage"), 'none', 'no fade over its words');
                const checkRoomLink = async (card) => {
                    assert.deepEqual(await view(`(() => {
                        const link = ${card}.querySelector('.oc-global-room-link');
                        const { width, height } = link.getBoundingClientRect();
                        return [link.href, link.target, link.rel, width >= 44, height >= 44];
                    })()`), ['https://openvibe.live/u/' + OWNER, '_blank', 'noopener', true, true]);
                };
                await checkRoomLink(room);
                assert.equal(await view(room + ".querySelectorAll('.oc-global-room-link').length"), 1);
                assert.ok(await view(room + ".querySelector('.oc-spoiler') !== null"), 'normal room text retains its spoiler control');
                assert.equal(await view(toggle + '.textContent'), '4 earlier in GraveGateKeeper’s room');
                await shot('collapsed');
                await view("document.documentElement.dataset.ovMotion = 'reduced'");
                await view(toggle + '.click()');
                assert.deepEqual(await view(visible), [true, true, true, true, true]);
                assert.equal(await view(toggle + '.textContent'), 'Fold');
                assert.ok(await view(room + ".getAnimations({ subtree: true }).length > 0"), 'Calm still unfolds the earlier lines');
                await view('Promise.all(' + room + '.getAnimations({ subtree: true }).map((a) => a.finished))');
                await shot('expanded');
                await view("document.querySelector('[data-room-filter=global]').click()");
                assert.equal((await view(tally)).shown, 3);
                assert.equal((await view(tally)).visibleAi, 0);
                await view("document.querySelector('[data-room-filter=rooms]').click()");
                assert.equal((await view(tally)).shown, 1);
                assert.equal((await view(tally)).visibleAi, 2, 'filter preserves expanded state');
                await view("document.querySelector('[data-room-filter=all]').click()");
                await view("document.documentElement.dataset.ovMotion = 'off'");
                await view(toggle + '.focus()');
                await pg.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', text: ' ', windowsVirtualKeyCode: 32 });
                await pg.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
                await b.eventually(async () => assert.deepEqual(await view(visible), [false, false, false, false, true]), { timeout: 3000 });
                assert.equal(await view('document.activeElement === ' + toggle), true, 'collapse keeps focus on the native button');
                assert.equal(await view(room + ".getAnimations({ subtree: true }).length"), 0, 'Off moves nothing');
                const parentId = await view('Number(' + room + '.querySelectorAll(".oc-msg")[0].dataset.id)');
                await view('receiveChat(' + JSON.stringify({ ...wire('global', 799, 'A reply to the fifth room line'),
                    reply_to: { id: parentId, username: 'Speaker', message: 'A room message' } }) + ')');
                await view("document.querySelector('[data-id=\"799\"] .oc-reply-to').click()");
                assert.deepEqual(await view(visible), [true, true, true, true, true], 'reply jump expands a folded source');
                await view(toggle + '.click()');
                await view("receiveChat({type:'delete-messages',ids:[799]})");
                // The newest is on screen while folded, but cut after three lines: a jump to it opens the run as well.
                const newestId = await view('Number(' + room + '.querySelectorAll(".oc-msg")[4].dataset.id)');
                assert.deepEqual(await view(visible), [false, false, false, false, true]);
                await view('receiveChat(' + JSON.stringify({ ...wire('global', 798, 'A reply to the newest room line'),
                    reply_to: { id: newestId, username: 'Speaker', message: 'A room message' } }) + ')');
                await view("document.querySelector('[data-id=\"798\"] .oc-reply-to').click()");
                assert.deepEqual(await view(visible), [true, true, true, true, true], 'a jump to the newest line opens its run too');
                await view(toggle + '.click()');
                await view("receiveChat({type:'delete-messages',ids:[798]})");
                // A second press while the fold is closing opens it again.
                await view("document.documentElement.dataset.ovMotion = 'full'");
                await view(toggle + '.click()');
                await view('Promise.all(' + room + '.getAnimations({ subtree: true }).map((a) => a.finished))');
                await view(toggle + '.click(), ' + toggle + '.click()');
                await view('Promise.all(' + room + '.getAnimations({ subtree: true }).map((a) => a.finished))');
                assert.deepEqual(await view(visible), [true, true, true, true, true], 'pressed twice while closing: open');
                // A jump to one of its lines while it is closing keeps it open.
                await view('receiveChat(' + JSON.stringify({ ...wire('global', 797, 'A reply while it closes'),
                    reply_to: { id: parentId, username: 'Speaker', message: 'A room message' } }) + ')');
                await view(toggle + ".click(), document.querySelector('[data-id=\"797\"] .oc-reply-to').click()");
                await view('Promise.all(' + room + '.getAnimations({ subtree: true }).map((a) => a.finished))');
                assert.deepEqual(await view(visible), [true, true, true, true, true], 'a jump while closing: open');
                await view("receiveChat({type:'delete-messages',ids:[797]})");
                await view("document.documentElement.dataset.ovMotion = 'off'");
                await view(toggle + '.click()');
                await view('receiveChat(' + JSON.stringify(wire('room', 800, 'A room message after true Global rows')) + ')');
                const second = "document.querySelectorAll('.oc-global-room')[1]";
                await b.eventually(async () => {
                    assert.equal(await view(second + ".querySelector('.oc-msg.is-first')?.dataset.initial"), 'S', 'a singleton gets the same avatar as a normal row');
                }, { timeout: 4000 });
                assert.equal(await view(second + ".querySelector('.oc-global-room-toggle')"), null);
                assert.equal(await view(second + ".querySelector('.oc-global-room-link').textContent"), 'in GraveGateKeeper’s room');
                await checkRoomLink(second);
                await shot('singleton');
                await view('receiveChat(' + JSON.stringify(wire('room', 801, 'AI after hydration', true)) + ')');
                assert.deepEqual(await view(tally), { cards: 2, global: 3, shown: 5, nested: 7, visibleAi: 1, overflow: 0, folds: 1 });
                await view("receiveChat({type:'delete-messages',ids:[800]})");
                assert.equal(await view(second + ".querySelector('.oc-global-room-link').closest('.oc-msg').dataset.id"), '801',
                    'the quiet room tag moves to the first remaining row after a deletion');
                const read = (i) => b.eventually(async () => {
                    const after = await pg.evaluate(`historyReads[${i}]?.after ?? null`);
                    assert.notEqual(after, null, 'expected history request ' + i);
                    return after;
                }, { timeout: 6000 });
                const close = () => pg.evaluate('window.chatSocket.onclose()');
                const inject = (m) => pg.evaluate('receiveChat(' + JSON.stringify(m) + ')');
                const respond = (i, body) => pg.evaluate(`historyReads[${i}].finish(${JSON.stringify(body)})`);
                const ids = () => pg.evaluate("Array.from(document.querySelectorAll('#oc-feed .oc-msg[data-id]'), x => Number(x.dataset.id))");
                const recovered = wire('room', 802, 'Recovered human preview');
                const fresh = wire('global', 803, 'Global during reconnect');
                await close();
                await read(0);
                assert.equal(await pg.evaluate('historyReads[0].after'), 801);
                await inject(fresh);
                await respond(0, { messages: [recovered], deleted_ids: [], latest_id: 802, complete: true });
                await b.eventually(async () => {
                    const s = await pg.evaluate(tally);
                    assert.equal(s.cards, 2); assert.equal(s.global, 4); assert.equal(s.nested, 7); assert.equal(s.visibleAi, 1);
                    assert.deepEqual((await ids()).slice(-3), [801, 802, 803]);
                }, { timeout: 3500 });
                await checkRoomLink(second);
                const humanReply = { ...wire('global', 804, 'A reply to a person'), reply_to: { id: 802, username: 'Speaker', message: 'Recovered human preview' } };
                const aiReply = { ...wire('global', 805, 'A reply to an AI viewer'), reply_to: { id: 801, username: 'luckymuffin42', message: 'AI after hydration', source_platform: 'ai' } };
                const liveCard = { ...wire('global', 806, 'A live announcement'), message_type: 'system',
                    metadata: { kind: 'live_link', url: 'https://openvibe.live/@gravegatekeeper', name: 'GraveGateKeeper' } };
                await inject(humanReply);
                await inject(aiReply);
                await inject(liveCard);
                assert.match(await pg.evaluate("document.querySelector('[data-id=\"804\"] .oc-reply-to').textContent"), /SpeakerRecovered human preview/);
                assert.match(await pg.evaluate("document.querySelector('[data-id=\"805\"] .oc-reply-to').textContent"), /someonean earlier message/);
                assert.ok(await pg.evaluate("document.querySelector('#oc-feed > [data-id=\"806\"] .oc-ev--live') !== null"), 'live announcement is a card');
                await pg.evaluate("document.querySelector('[data-id=\"805\"] .oc-reply-to').click()");
                assert.ok(await pg.evaluate("document.querySelector('[data-id=\"801\"]').getClientRects().length"), 'the AI parent remains visible in its short run');

                // When a second socket joins during a pending read, that first snapshot is not enough.
                await close();
                await read(1);
                const recoveredCard = { ...wire('global', 808, 'Before the second reconnect'), message_type: 'system',
                    metadata: { kind: 'deploy', commits: [{ subject: 'Keep the reconnect chronological' }] } };
                await inject(recoveredCard);
                const oldSocketCount = await pg.evaluate('chatSockets.length');
                await close();
                await b.eventually(async () => assert.equal(await pg.evaluate('chatSockets.length'), oldSocketCount + 1), { timeout: 3500 });
                await inject(wire('global', 810, 'Tail after the second reconnect'));
                assert.equal(await pg.evaluate('historyReads.length'), 2, 'only one history request is in flight');
                await respond(1, { messages: [wire('global', 807, 'From the first gap')], deleted_ids: [], latest_id: 807, complete: true });
                await read(2);
                assert.equal(await pg.evaluate('historyReads[2].after'), 807, 'the later connection resumes only from the committed page');
                assert.ok(!(await ids()).includes(810), 'later socket has not advanced the history cursor or rendered out of order');
                const recoveredSound = { ...wire('room', 809, 'played !sustina'), message_type: 'channel-sound',
                    metadata: { sound: { command: 'sustina' } } };
                await respond(2, { messages: [recoveredCard, recoveredSound,
                    wire('global', 810, 'Tail after the second reconnect')], deleted_ids: [806], latest_id: 810, complete: true });
                await b.eventually(async () => {
                    assert.deepEqual((await ids()).slice(-4), [807, 808, 809, 810]);
                    assert.ok(!(await ids()).includes(806), 'deletion from the recovered page is applied');
                    assert.equal(await pg.evaluate(`document.querySelector('#oc-feed > [data-id="808"] .oc-ev--deploy')?.textContent.includes('Keep the reconnect chronological')`), true,
                        'history restores the event card itself, not just its row or original text');
                }, { timeout: 3500 });
                const sound = "[data-id=\"809\"]";
                const soundState = () => pg.evaluate(`(() => {
                    const row = document.querySelector('${sound}'), pill = row.querySelector('.channel-sound-pill'), chip = row.querySelector('.oc-where');
                    return { direct: row.parentElement.id === 'oc-feed', pill: pill.textContent.trim(), chip: chip.textContent,
                        visible: !!(pill.getClientRects().length && chip.getClientRects().length), audio: !!document.querySelector('audio,video') };
                })()`);
                assert.deepEqual(await soundState(), { direct: true, pill: 'played !sustina', chip: 'GraveGateKeeper', visible: true, audio: false });
                await pg.evaluate("document.querySelector('[data-room-filter=global]').click()");
                assert.equal((await soundState()).visible, false, 'sound is a room event, not Global-only');
                await pg.evaluate("document.querySelector('[data-room-filter=rooms]').click()");
                assert.equal((await soundState()).visible, true, 'Rooms shows the sound without expanding conversations');
                await pg.evaluate("document.querySelector('[data-room-filter=all]').click()");

                if (width === 390) {
                    // An ordinary burst during a stalled history read must stay bounded, without dropping
                    // the first response, skipping another page, reviving a deletion, or committing a socket ID.
                    await close();
                    await read(3);
                    assert.equal(await pg.evaluate('historyReads[3].after'), 810);
                    const burst = Array.from({ length: 301 }, (_, n) => wire('global', 820 + n, 'During the reconnect ' + n));
                    await pg.evaluate(JSON.stringify(burst) + '.forEach(receiveChat)');
                    await inject({ type: 'delete-messages', ids: [803, 812] });
                    assert.ok(!(await ids()).includes(803), 'the known rendered deletion is not held indefinitely');
                    assert.ok(!(await ids()).includes(1120), 'buffer limit cannot render the fast socket tail');
                    await respond(3, { messages: [wire('global', 811, 'First page survived'), wire('global', 812, 'Deleted while waiting')],
                        deleted_ids: [807], latest_id: 812, complete: false });
                    await read(4);
                    assert.equal(await pg.evaluate('historyReads[4].after'), 812, 'the bounded next page uses the committed history cursor');
                    assert.ok((await ids()).includes(811) && !(await ids()).some((id) => id === 807 || id === 812), 'history insert and both deletions survive overflow');
                    await respond(4, null); // a transient HTTP failure must retry the same, still uncommitted page
                    await read(5);
                    assert.equal(await pg.evaluate('historyReads[5].after'), 812);
                    assert.ok(!(await ids()).includes(1120));
                    await respond(5, { messages: [wire('global', 813, 'Second page survived'), burst.at(-1)], deleted_ids: [], latest_id: 1120, complete: true });
                    await b.eventually(async () => assert.deepEqual((await ids()).slice(-3), [811, 813, 1120]), { timeout: 3500 });
                    await inject(wire('global', 1121, 'Live after recovery'));
                    assert.deepEqual((await ids()).slice(-2), [1120, 1121]);
                }
                console.log(width + 'px ' + theme + ': blended rows, keyboard, filters, socket, deletion and reconnect passed');
            } finally { await browser.send('Target.disposeBrowserContext', { browserContextId: c.id }); }
        }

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
            await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + mockWire.toString() + ')(true)' });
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
            await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + mockWire.toString() + ')(true)' });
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
