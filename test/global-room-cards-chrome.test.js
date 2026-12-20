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
    "preview: (document.querySelector('.oc-global-room-preview') || {}).textContent }))()";
const wire = (origin, id, text, ai = false) => ({ type: 'chat', id, message_type: 'chat', message: text,
    username: ai ? 'luckymuffin42' : 'Speaker', timestamp: '2026-12-19T11:00:00Z',
    is_global: origin === 'global', ...(ai ? { source_platform: 'ai' } : {}),
    ...(origin === 'room' ? { stream_channel: 'gravegatekeeper', stream_channel_name: 'GraveGateKeeper',
        stream_channel_subject: OWNER, channel_user_id: 100, source_stream_id: 200, stream_id: 200 } : {}) });
function mockWire() {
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
        if (typeof url === 'string' && url.startsWith('/api/chat/global/history?')) {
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
        for (let i = 0; i < 30; i++) {
            const human = i === 26;
            await save({ is_global: false, stream_id: stream, channel_user_id: owner.id, user_id: human ? author.id : null,
                username: human ? 'speaker' : 'AI-Viewer-' + (i % 4),
                source_platform: human ? null : 'ai',
                message: human ? 'Latest human preview ||only after a spoiler click||' : 'Only expand to read AI line ' + i });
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
            assert.match(html, /<details><summary><b class="oc-global-room-title">GraveGateKeeper’s room/);
            assert.match(html, /class="oc-global-room-preview">Latest human preview \[spoiler\]/);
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
        for (const width of [390, 1280]) {
            const c = await browser.newContext();
            try {
                const pg = await b.openPage(browser, c, { width, height: 900, block: blocked });
                await pg.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: width === 390 ? 'dark' : 'light' }] });
                await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + mockWire.toString() + ')()' });
                if (width === 390) await pg.send('Network.setCookie', { name: 'ov_embed', value: 'https%3A%2F%2Fopenvibe.live', url: h.base + '/' });
                await pg.goto(h.base + '/', { maxMs: 12000 });
                const first = await pg.evaluate(tally);
                assert.deepEqual(first, { cards: 1, global: 3, shown: 4, nested: 30, visibleAi: 0, overflow: 0, preview: 'Latest human preview [spoiler]' }, width + ' initial collapsed count, preview and bounds');
                assert.match(await pg.evaluate("document.querySelector('.oc-global-room-count').textContent"), /30 new · 4 AI viewers/);
                assert.equal(await pg.evaluate("document.querySelector('.oc-global-room-link').href"), 'https://openvibe.live/u/' + OWNER);
                const summary = "document.querySelector('.oc-global-room summary')";
                await pg.evaluate(summary + '.focus()');
                assert.equal(await pg.evaluate('document.activeElement === ' + summary), true, 'native summary is keyboard focusable');
                await pg.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', text: ' ', windowsVirtualKeyCode: 32 });
                await pg.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
                await b.eventually(async () => {
                    assert.equal(await pg.evaluate("document.querySelector('.oc-global-room details').open"), true, 'Space expands the native summary');
                    assert.equal((await pg.evaluate(tally)).visibleAi, 29, 'all AI viewer badges visible in expanded room');
                }, { timeout: 3000 });
                await pg.evaluate("document.querySelector('[data-room-filter=global]').click()");
                assert.equal((await pg.evaluate(tally)).shown, 3);
                assert.equal((await pg.evaluate(tally)).visibleAi, 0);
                await pg.evaluate("document.querySelector('[data-room-filter=rooms]').click()");
                assert.equal((await pg.evaluate(tally)).shown, 1);
                assert.equal((await pg.evaluate(tally)).visibleAi, 29, 'filter never discards expanded state');
                await pg.evaluate("document.querySelector('[data-room-filter=all]').click()");
                await pg.evaluate(summary + '.click()');
                assert.equal((await pg.evaluate(tally)).visibleAi, 0);
                await pg.evaluate('receiveChat(' + JSON.stringify(wire('room', 800, 'Live human preview')) + ')');
                await pg.evaluate('receiveChat(' + JSON.stringify(wire('room', 801, 'AI after hydration', true)) + ')');
                assert.deepEqual(await pg.evaluate(tally), { cards: 2, global: 3, shown: 5, nested: 32, visibleAi: 0, overflow: 0, preview: 'Latest human preview [spoiler]' }, width + ': adjacent socket rows form a second card after genuine Global rows');
                assert.equal(await pg.evaluate("document.querySelectorAll('.oc-global-room')[1].querySelector('.oc-global-room-preview').textContent"), 'Live human preview');
                await pg.evaluate("receiveChat({type:'delete-messages',ids:[800]})");
                assert.equal(await pg.evaluate("document.querySelectorAll('.oc-global-room')[1].querySelector('.oc-global-room-preview').hidden"), true, 'no stale human preview after its deletion');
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
                    assert.equal(s.cards, 2); assert.equal(s.global, 4); assert.equal(s.nested, 32); assert.equal(s.visibleAi, 0);
                    assert.equal(await pg.evaluate("document.querySelectorAll('.oc-global-room')[1].querySelector('.oc-global-room-preview').textContent"), 'Recovered human preview');
                    assert.deepEqual((await ids()).slice(-3), [801, 802, 803]);
                }, { timeout: 3500 });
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
                assert.ok(await pg.evaluate("document.querySelector('[data-id=\"801\"]').closest('details').open"), 'reply jump expands the AI parent room explicitly');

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
                console.log(width + 'px: collapsed SSR, keyboard, all filters, socket, deletion and reconnect passed');
            } finally { await browser.send('Target.disposeBrowserContext', { browserContextId: c.id }); }
        }
    } finally {
        if (browser) await browser.close();
        await h.close();
        fs.rmSync(chromeProfile, { recursive: true, force: true });
    }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
