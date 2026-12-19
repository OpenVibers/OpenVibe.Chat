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
    class LocalSocket {
        constructor() { window.chatSocket = this; this.readyState = 1; setTimeout(() => this.onopen(), 0); }
        send() {}
    }
    window.WebSocket = LocalSocket;
    const originalFetch = window.fetch.bind(window);
    window.fetch = (url, opts) => {
        if (typeof url === 'string' && url.startsWith('/api/chat/global/history?')) {
            if (url.includes('after_id=')) return new Promise((resolve) => {
                window.replyHistory = (body) => resolve({ ok: true, json: async () => body });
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
                await pg.evaluate('window.chatSocket.onclose()');
                await b.eventually(async () => assert.equal(await pg.evaluate('typeof replyHistory'), 'function'), { timeout: 3500 });
                const recovered = wire('room', 802, 'Recovered human preview');
                const fresh = wire('global', 803, 'Global during reconnect');
                await pg.evaluate('receiveChat(' + JSON.stringify(fresh) + ')');
                await pg.evaluate('replyHistory(' + JSON.stringify({ messages: [recovered], deleted_ids: [], latest_id: 802 }) + ')');
                await b.eventually(async () => {
                    const s = await pg.evaluate(tally);
                    assert.equal(s.cards, 2); assert.equal(s.global, 4); assert.equal(s.nested, 32); assert.equal(s.visibleAi, 0);
                    assert.equal(await pg.evaluate("document.querySelectorAll('.oc-global-room')[1].querySelector('.oc-global-room-preview').textContent"), 'Recovered human preview');
                }, { timeout: 3500 });
                console.log(width + 'px: collapsed SSR, keyboard, all filters, socket, deletion and reconnect passed');
            } finally { await browser.send('Target.disposeBrowserContext', { browserContextId: c.id }); }
        }
    } finally {
        if (browser) await browser.close();
        await h.close();
        fs.rmSync(chromeProfile, { recursive: true, force: true });
    }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
