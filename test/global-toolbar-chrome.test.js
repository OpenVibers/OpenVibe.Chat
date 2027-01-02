'use strict';
/** The actual Chat app inside a loopback Live-shaped host: Global's menu, compact toolbar and live-card overlays. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const b = require('openvibe-shared/browser-harness');
// A 44px target. Chrome reads a box under a transform in float32, so a 44px Reply can measure 43.99994 (CI 52973023549,
// 360px dark): the rect may miss 44 by rounding noise only, and where the CSS size was read it must be 44 itself.
const NOISE = 1 / 1024;
const hit = (r) => !!r && r.width >= 44 - NOISE && r.height >= 44 - NOISE && (!r.css || (r.css.width >= 44 && r.css.height >= 44));
assert.equal(hit({ width: 44, height: 43.99993896484375, css: { width: 44, height: 44 } }), true, 'float32 noise on a 44px box is 44');
assert.equal(hit({ width: 44, height: 43.99993896484375 }), true, 'the same noise without a CSS reading');
assert.equal(hit({ width: 44, height: 43 }), false, 'a 43px box is not a target');
assert.equal(hit({ width: 44, height: 43.99, css: { width: 44, height: 43.99 } }), false, 'more than rounding noise is short');
assert.equal(hit({ width: 44, height: 44, css: { width: 44, height: 43 } }), false, 'a 43px CSS size fails even if the rect rounds up');
if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) {
    console.log('global-toolbar-chrome: skipped (no Chrome)');
    process.exit(0);
}
const { boot } = require('./helpers');
const { ids } = require('openvibe-contracts');

const FIRST = 9182, RUNTIME = 9183, BROKEN = 9184, PREVIEW = 9185, ROOM = 9187;
const LIVE_AVATAR = 'https://openvibe.media/o/med_01M6SV8E153JZRS9AJHBGS6XYV';
const firstTime = new Date(Date.now() - 10_000).toISOString();
const shotDir = process.env.OV_GLOBAL_TOOLBAR_SHOTS;
const thumb = 'https://openvibe.live/api/thumbnails/';
const firstMeta = { kind: 'live_link', url: 'https://openvibe.live/@alex', name: 'Alex', title: 'Not Supreme', thumb: thumb + 'stream-' + FIRST + '-1.jpg' };
const channelPreview = { kind: 'live', url: 'https://openvibe.live/@alex', site_name: 'OpenVibe.Live', title: 'Alex’s channel', description: 'Not Supreme', image: 'https://openvibe.media/o/med_01M6SV8E153JZRS9AJHBGS6XYZ', live: true };
const picture = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><defs><linearGradient id="a" x2="1" y2="1"><stop stop-color="#10364b"/><stop offset="1" stop-color="#c7b285"/></linearGradient></defs><rect width="960" height="540" fill="url(#a)"/><circle cx="640" cy="172" r="110" fill="#f3d6a4"/><path fill="#294c56" d="M0 482 236 220 420 430 525 309 680 452 728 397 960 482v58H0z"/><path fill="#183644" d="m0 482 175-136 122 159 240-111 154 88 269-91v149H0z"/></svg>').toString('base64');
const palettes = {
    light: { '--bg-primary': '#f5f4f0', '--bg-secondary': '#ffffff', '--bg-tertiary': '#ebeef1', '--bg-card': '#f8f9fa', '--bg-hover': '#e9edf0', '--text-primary': '#20242a', '--text-secondary': '#44505c', '--text-muted': '#566575', '--border-color': '#c7ced4', '--accent': '#234c97', '--success': '#17834f' },
    dark: { '--bg-primary': '#14191e', '--bg-secondary': '#1e2730', '--bg-tertiary': '#25313b', '--bg-card': '#1e2730', '--bg-hover': '#26323c', '--text-primary': '#eef2f5', '--text-secondary': '#b8c8d6', '--text-muted': '#a0b6c7', '--border-color': '#465767', '--accent': '#b8d6ff', '--success': '#22c55e' },
};
const fixtureHost = (open, theme) => "<!doctype html><html><head><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><title>Live /chat fixture</title>"
    + '<style>html{color-scheme:' + theme + ';' + Object.entries(palettes[theme]).map(([key, value]) => key + ':' + value).join(';') + ';background:var(--bg-primary);color:var(--text-primary)}body{margin:0;font:14px system-ui}.fixture-head{box-sizing:border-box;height:48px;padding:13px 16px;border-bottom:1px solid #75859544;font-weight:700}.chat-voice-layout{height:calc(100dvh - 48px)}.chat-app-frame{height:100%}iframe{display:block;width:100%;height:100%;border:0}.global-chat-main[hidden]{display:none}.chat-app-wait{display:none}</style></head>'
    + '<body><header class=fixture-head>OpenVibe.Live · Chat</header><section id=page-chat><div class=chat-voice-layout><div class=global-chat-main hidden></div></div></section>'
    + '<script>' + open + '</script></body></html>';

function mockSocket(user, liveSubject) {
    // The viewer is deliberately first on the wire. Display order (live first) is the client's.
    const roster = { logged: [
        { subject: user.subject_id, username: user.username, display_name: user.display_name,
            avatar_url: user.avatar_url, presence: { state: 'online' } },
        { subject: liveSubject, username: 'fixturelive', display_name: 'Fixture Live', avatar_url: LIVE_AVATAR,
            presence: { state: 'live', channel_url: 'https://openvibe.live/@fixturelive' } },
    ], anonCount: 3, hiddenCount: 0 };
    const messages = [RUNTIME, BROKEN].map((id) => ({
        id, type: 'chat', message_type: 'system', is_global: true, timestamp: new Date(Date.now() + id - RUNTIME).toISOString(),
        message: '🔴 Alex is live', metadata: { ...firstMeta, title: id === BROKEN ? 'Audio only (no still)' : 'A second stream', thumb: thumb + 'stream-' + id + '-1.jpg' },
    }));
    messages.push({ id: 9186, type: 'chat', message_type: 'chat', is_global: true, timestamp: new Date().toISOString(),
        username: 'Alex', message: 'Here is another stream link', embeds: [{ ...channelPreview, title: 'Alex’s channel, just shared' }] });
    messages.push({ id: ROOM, type: 'chat', message_type: 'chat', is_global: false, timestamp: new Date().toISOString(),
        username: 'fixturelive', message: 'Hello from the other room', stream_id: 100, source_stream_id: 100,
        stream_channel: 'fixturelive', stream_channel_name: 'Fixture Live', stream_channel_subject: liveSubject, channel_user_id: 101 });
    return '(' + function (roster, messages, me) {
        if (location.pathname !== '/') return;
        class FixtureSocket {
            constructor() {
                this.readyState = 1;
                window.fixtureSocket = this;
                setTimeout(() => this.onopen && this.onopen(), 0);
            }
            emit(message) { if (this.onmessage) this.onmessage({ data: JSON.stringify(message) }); }
            send(raw) {
                const type = JSON.parse(raw).type;
                // As the server does (chat-server.js): a join is answered with who this is. The live dot waits for it.
                if (type === 'join') queueMicrotask(() => this.emit({ type: 'auth', authenticated: true, user_id: me.id,
                    username: me.display_name, core_username: me.username, subject: me.subject, role: 'user' }));
                if (type === 'get-users') queueMicrotask(() => this.emit({ type: 'users-list', users: roster }));
            }
            close() {}
        }
        window.WebSocket = FixtureSocket;
        document.addEventListener('fixture-append-live', () => messages.forEach((message) => window.fixtureSocket.emit(message)));
        document.addEventListener('fixture-single-anon-roster', () => window.fixtureSocket.emit({
            type: 'users-list', users: { ...roster, anonCount: 1 },
        }));
        document.addEventListener('fixture-restore-roster', () => window.fixtureSocket.emit({ type: 'users-list', users: roster }));
        document.addEventListener('fixture-hidden-roster', () => window.fixtureSocket.emit({
            type: 'users-list', users: { ...roster, anonCount: 0, hiddenCount: 1 },
        }));
    }.toString() + ')(' + JSON.stringify(roster) + ',' + JSON.stringify(messages) + ','
        + JSON.stringify({ id: user.id, username: user.username, display_name: user.display_name, subject: user.subject_id }) + ');';
}

async function frameOf(page, base) {
    let id;
    await b.eventually(async () => {
        const { frameTree } = await page.send('Page.getFrameTree');
        id = frameTree.childFrames?.find(({ frame }) => frame.url === base + '/')?.frame.id;
        assert.ok(id, 'the actual Chat bootstrap reached the framed Global page');
    }, { timeout: 12000 });
    const { executionContextId: contextId } = await page.send('Page.createIsolatedWorld', { frameId: id, worldName: 'global-toolbar-check' });
    return async (expression) => {
        const out = await page.send('Runtime.evaluate', { contextId, expression, returnByValue: true, awaitPromise: true });
        if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text);
        return out.result.value;
    };
}

// Chrome lays out in 1/64 px, but getBoundingClientRect hands the edges back through single-precision floats: far down
// the page (y near 1020) an edge is off by one float step, and a 44 px button measured 43.99994 (CI, 360 px dark, the
// live card's Reply). Each edge is read back on the layout grid it was placed on, so a size is the size the page drew.
const layoutBox = function (r) {
    if (!r) return null;
    const grid = (v) => Math.round(v * 64) / 64;
    const x = grid(r.x), y = grid(r.y), right = grid(r.right), bottom = grid(r.bottom);
    const width = right - x, height = bottom - y;
    return { x, y, width, height, right, bottom, mid: y + height / 2 };
};
// reply-on-grid: the rect CI measured for that Reply is the 44 px it was drawn at. No browser needed.
{
    const ci = layoutBox({ x: 69, y: 1020.7422485351562, right: 113, bottom: 1064.7421875 });
    assert.deepStrictEqual([ci.width, ci.height], [44, 44], 'reply-on-grid: a 44 px button off by one float step reads 44: ' + JSON.stringify(ci));
    assert.strictEqual(layoutBox({ x: 0, y: 10, right: 44, bottom: 53.5 }).height, 43.5, 'reply-on-grid: a button really drawn short still reads short');
}
const measure = '(' + function (roomMessage, layoutBox) {
    const box = (node) => node ? layoutBox(node.getBoundingClientRect()) : null;
    const head = document.querySelector('.oc-col-main > .oc-chan-head');
    const picCards = [...document.querySelectorAll('.oc-ev--live:not(.oc-ev--nopic)')].map((a) => {
        const pic = a.querySelector('img'), title = box(a.querySelector('.oc-ev-title')), go = box(a.querySelector('.oc-ev-go')), rect = box(a);
        const time = a.querySelector('.oc-ev-at');
        return { rect, pic: box(pic), title, go, loaded: pic.complete && pic.naturalWidth > 0,
            timeColor: time ? getComputedStyle(time).color : null,
            gradient: getComputedStyle(a, '::after').backgroundImage, href: a.getAttribute('href'), rel: a.rel, target: a.target };
    });
    const previewFacts = (a) => {
        const button = a.querySelector('.oc-card-reply'), label = button?.querySelector('.oc-card-reply-label'), icon = button?.querySelector('svg');
        const geometry = () => ({ card: box(a), pic: box(a.querySelector('img')), title: box(a.querySelector('.ovlc-title')) });
        const before = geometry(), reply = box(button);
        if (reply) { const css = getComputedStyle(button); reply.css = { width: parseFloat(css.width), height: parseFloat(css.height) }; }
        const replyLabel = !!button && (label ? !!label.getClientRects().length : !!button.textContent.trim());
        const replyIcon = !!icon?.getClientRects().length;
        let noShift = true;
        if (button) {
            const previous = button.style.display;
            button.style.display = 'none';
            noShift = JSON.stringify(before) === JSON.stringify(geometry());
            button.style.display = previous;
        }
        return { live: !!a.querySelector('.ovlc-live'), ...before, reply, replyLabel, replyIcon, noShift,
            replyName: button?.getAttribute('aria-label'), gradient: getComputedStyle(a, '::after').backgroundImage,
            watch: getComputedStyle(a, '::before').content, href: a.querySelector('a').href, rel: a.querySelector('a').rel };
    };
    const previews = [...document.querySelectorAll('.ovlc[data-kind="live"]')].map(previewFacts);
    // A container breakpoint, not a phone breakpoint. Resize the actual rendered preview in the same wide frame.
    const samplePreview = innerWidth === 1280 && document.querySelector('.ovlc[data-kind="live"]:has(.ovlc-live) > .oc-card-reply')?.parentElement;
    const previewWidths = [];
    if (samplePreview) {
        const maxWidth = samplePreview.style.maxWidth;
        for (const pixels of [299, 300]) { samplePreview.style.maxWidth = pixels + 'px'; previewWidths.push(previewFacts(samplePreview)); }
        samplePreview.style.maxWidth = maxWidth;
    }
    const here = head?.querySelector('#oc-here'), label = here?.querySelector('.oc-here-n'), title = head?.querySelector('h1');
    const identity = head?.querySelector('.oc-global-identity');
    const range = document.createRange();
    range.selectNodeContents(title);
    const titleText = range.getBoundingClientRect();
    const pile = [...here.querySelectorAll('.oc-here-faces > .oc-here-face')].map((face) => ({
        state: face.dataset.state ?? null, avatar: face.querySelector('img')?.getAttribute('src') ?? null,
        guest: face.classList.contains('oc-here-guest'), glyph: !!face.querySelector('[data-ov-icon="user"] svg'),
        count: face.classList.contains('oc-here-more-n') ? face.textContent : null,
        font: parseFloat(getComputedStyle(face).fontSize), ring: getComputedStyle(face).boxShadow, rect: box(face),
    }));
    const feed = document.querySelector('#oc-feed'), room = feed.querySelector(`[data-id="${roomMessage}"]`)?.closest('.oc-global-room');
    const sizes = (scope, selector) => [...scope.querySelectorAll(selector)].filter(n => n.getClientRects().length).map(box);
    const fonts = [...feed.querySelectorAll('.oc-ev-kick,.oc-ev-at,.oc-ev-live,.oc-ev-len,.oc-ev-go,.oc-global-room-count,.oc-global-room-link')]
        .filter(n => n.getClientRects().length).map(n => [n.className, parseFloat(getComputedStyle(n).fontSize)]);
    const composer = document.querySelector('#oc-compose'), input = composer.querySelector('textarea');
    const sample = document.createElement('span'); sample.style.color = 'var(--oc-muted)';
    composer.appendChild(sample);
    const muted = getComputedStyle(sample).color; sample.remove();
    return {
        head: box(head), title: box(title), titleLabel: title.innerText, titleText: { left: titleText.left, right: titleText.right, width: titleText.width, height: titleText.height, lineHeight: parseFloat(getComputedStyle(title).lineHeight) },
        identity: box(identity), hereWidth: box(here).width, tracking: parseFloat(getComputedStyle(title).letterSpacing) || 0,
        toolbar: !!head?.classList.contains('oc-global-toolbar'), dot: box(head?.querySelector('#oc-live')),
        personCardScripts: [...document.scripts].filter(s => /\/shared\/(?:ov-user|user-card|ov-glyphs)\.js(?:\?|$)/.test(s.src)).map(s => new URL(s.src).pathname),
        controls: ['.oc-global-nav-toggle', '#oc-find', '#oc-here', '.oc-insight summary', 'a[href="/settings"]'].map((s) => head.querySelector(s)).filter(n => n?.getClientRects().length).map(box),
        sparkle: !!head.querySelector('.oc-insight summary')?.getClientRects().length,
        glyphSizes: sizes(head, '.oc-icon-btn > svg').map(r => [r.width, r.height]),
        pile, label: label.textContent, labelWidth: box(label).width, a11y: here.getAttribute('aria-label'),
        ownFallback: box(here.querySelector('.oc-global-self')), palette: getComputedStyle(document.documentElement).getPropertyValue('--bg-secondary').trim(),
        cards: picCards, previews, previewWidths, fonts, eventGlyphs: sizes(feed, ':is(.oc-ev-ico,.oc-ev-mark) > svg'), roomLinks: room ? sizes(room, 'a.oc-global-room-link') : [],
        roomToggle: room ? sizes(room, '.oc-global-room-toggle') : [],
        filters: sizes(document, '.oc-global-filters button'), composer: sizes(composer, '.ovt-c-tools > button,.ovt-send,.oc-send'),
        placeholder: getComputedStyle(input, '::placeholder').color, muted,
        overflow: Math.max(document.documentElement.scrollWidth - innerWidth, feed.scrollWidth - feed.clientWidth), width: innerWidth, height: innerHeight,
    };
}.toString() + ')(' + ROOM + ', ' + layoutBox.toString() + ')';

function assertTitle(f, key) {
    const geometry = JSON.stringify({ text: f.titleText, title: f.title, dot: f.dot, whoWidth: f.hereWidth, overflow: f.overflow });
    assert.ok(f.titleText.height <= f.titleText.lineHeight + 3, key + ' title stays on one line: ' + geometry);
    assert.deepEqual(f.personCardScripts, ['/shared/user-card.js', '/shared/ov-user.js', '/shared/ov-glyphs.js'], key + ' card and glyph scripts each load once');
    assert.ok(f.titleText.width > 0 && f.titleText.right <= f.title.right + 1, key + ' title is uncut: ' + geometry);
    assert.ok(f.dot.width > 0 && f.dot.x >= f.titleText.right, key + ' online dot is separate from the title: ' + geometry);
    assert.ok(f.overflow <= 1, key + ' no sideways overflow: ' + geometry);
}

const pileOrder = (f) => f.pile.map(face => face.state || (face.guest ? 'guest' : face.count));

(async () => {
    let h, chrome, host, fixtureToken;
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-global-toolbar-'));
    const observed = [];
    try {
        host = http.createServer((req, res) => {
            const request = new URL(req.url, 'http://127.0.0.1');
            if (request.pathname !== '/chat') { res.writeHead(404); return res.end(); }
            const theme = request.searchParams.get('testTheme') === 'dark' ? 'dark' : 'light';
            const base = h.base;
            const setup = 'window.OV_CHAT_APP_ORIGIN=' + JSON.stringify(base) + ';window.getStoredAuthToken=()=>'
                + JSON.stringify(fixtureToken) + ';';
            const actualHostCode = process.env.OV_LIVE_CHAT_SCRIPT ? fs.readFileSync(process.env.OV_LIVE_CHAT_SCRIPT, 'utf8') : null;
            const fixture = 'const f=document.createElement("iframe"); f.title="OpenVibe.Chat";f.referrerPolicy="origin";'
                + 'f.src=window.OV_CHAT_APP_ORIGIN+"/embed/app?path=%2F";document.querySelector(".chat-voice-layout").append(f);'
                + 'addEventListener("message",e=>{if(e.origin===window.OV_CHAT_APP_ORIGIN&&e.source===f.contentWindow&&e.data?.type==="ov-chat-hello"){'
                + 'e.source.postMessage({type:"ov-chat-token",token:getStoredAuthToken()},e.origin);'
                + 'e.source.postMessage({type:"ov-chat-theme",scheme:' + JSON.stringify(theme) + ',vars:' + JSON.stringify(palettes[theme]) + ',blend:true},e.origin);}});';
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end(fixtureHost(setup + (actualHostCode ? actualHostCode + '\nloadChatPage();' : fixture), theme));
        });
        await new Promise((resolve) => host.listen(0, '127.0.0.1', resolve));
        const parentBase = 'http://127.0.0.1:' + host.address().port;
        const booking = http.createServer();
        await new Promise((resolve) => booking.listen(0, '127.0.0.1', resolve));
        const chatPort = booking.address().port;
        await new Promise((resolve) => booking.close(resolve));
        // The real embed session POST comes from the Chat document's own origin (which is loopback here).
        const standaloneDb = globalThis.__ovChatTestDbReady || globalThis.__ovChatTestDb
            ? {} : { CHAT_PGLITE_DIR: path.join(scratch, 'db'), DATABASE_URL: '', DATABASE_DIRECT_URL: '' };
        // The archive off: Global's quiet line is then the overview opener (insight-block dayStrip), the banner this checks.
        // With the archive on it is the Full day link instead (test/global-overview-archive-chrome.test.js).
        h = await boot({ env: { ...standaloneDb, PORT: String(chatPort), CHAT_WEB_URL: 'http://127.0.0.1:' + chatPort, ALLOWED_ORIGINS: parentBase, CHAT_ARCHIVE_PAGES: '0' } });
        const me = h.addUser('alex', { display_name: 'Alex', subject: ids.newId('user') });
        me.avatar_url = 'https://openvibe.media/o/med_01M6SV8E153JZRS9AJHBGS6XYT';
        h.live.users.get(me.id).avatar_url = me.avatar_url;
        await h.ctx.upsertUser(h.live.users.get(me.id));
        h.netModules.subjects.add(me.subject_id);
        fixtureToken = me.token;
        await h.db.run('INSERT INTO chat_messages (id, user_id, username, message, message_type, is_global, timestamp, metadata) OVERRIDING SYSTEM VALUE VALUES (?, NULL, ?, ?, ?, 1, ?, ?)',
            [FIRST, 'OpenVibe.Live', '🔴 Alex is live', 'system', firstTime, JSON.stringify(firstMeta)]);
        await h.db.run('INSERT INTO chat_messages (id, user_id, username, message, message_type, is_global, timestamp) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, ?, 1, ?)',
            [PREVIEW, me.id, 'alex', 'Here is Alex’s channel', 'chat', firstTime]);
        // Global shows an overview only while every line it was written from is still public (chat-ai
        // getVerifiedGlobalSummary): this one is stamped with Alex's line.
        const [source] = await h.db.getPublicGlobalTimelineSources([PREVIEW]);
        assert.ok(source, 'Alex’s line is a public Global source');
        await h.db.upsertChatAiSummary({
            scope: 'global', window: 'global', overview: 'The room discussed soup.',
            people: 1, window_message_count: 2, window_end: firstTime.slice(0, 19).replace('T', ' '),
            global_sources_json: JSON.stringify([[PREVIEW, require('../server/ai/chat-ai')._sourceStamp(source)]]),
        });
        for (const [i, row] of [channelPreview, { ...channelPreview, title: 'Offline channel', live: false }].entries()) {
            await h.db.run('INSERT INTO link_previews (message_scope, message_id, position, url, data) VALUES (?, ?, ?, ?, ?)',
                ['chat', PREVIEW, i, row.url, JSON.stringify(row)]);
        }
        // The toolbar fixture does not use third-party emotes. Keep the server side loopback-only too.
        require('../server/chat/emotes-routes')._fetchJSON = async () => ({});
        chrome = await b.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        const liveSubject = ids.newId('user');
        for (const width of [360, 390, 1280]) for (const theme of ['light', 'dark']) {
            const ctx = await chrome.newContext();
            let page;
            try {
                page = await b.openPage(chrome, ctx, { width, height: width <= 390 ? 844 : 900 });
                page.on('Fetch.requestPaused', ({ requestId, request }) => {
                    const missing = request.url.includes('/first-' + BROKEN + '.jpg');
                    page.send('Fetch.fulfillRequest', { requestId, responseCode: missing ? 404 : 200,
                        responseHeaders: [{ name: 'Content-Type', value: 'image/svg+xml' }], body: missing ? '' : picture }).catch(() => {});
                });
                await page.send('Fetch.enable', { patterns: [{ urlPattern: thumb + '*' }, { urlPattern: me.avatar_url + '*' }, { urlPattern: LIVE_AVATAR + '*' }, { urlPattern: channelPreview.image + '*' }] });
                await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
                await page.send('Page.addScriptToEvaluateOnNewDocument', { source: mockSocket(me, liveSubject) });
                await page.goto(parentBase + '/chat?testTheme=' + theme, { maxMs: 12000, quietMs: 120 });
                const view = await frameOf(page, h.base);
                await b.eventually(async () => assert.ok(await view('!!document.querySelector(".oc-col-main .oc-chan-head a[href=\\"/settings\\"]") && !document.getElementById("oc-find").hidden && document.querySelector(".oc-ev--live img")?.naturalWidth > 0'), 'signed-in toolbar and server-rendered card'), { timeout: 10000 });
                // The WebSocket shim is in the frame's main world; trigger it from a real DOM event in either world.
                await view('document.dispatchEvent(new Event("fixture-append-live"))');
                await b.eventually(async () => assert.ok(await view('!!document.querySelector("[data-id=\\"9183\\"] .oc-ev--live img")?.naturalWidth && !!document.querySelector("[data-id=\\"9184\\"] .oc-ev--nopic")'), 'realtime picture and broken-image fallback'), { timeout: 10000 });
                await b.eventually(async () => {
                    assert.ok(await view('String(document.getElementById("oc-here").getAttribute("aria-label")).includes("5 here")'), 'the synthetic presence roster has arrived');
                    assert.ok(await view('!!document.querySelector(".oc-global-room[data-oc-global-room], #oc-feed > .oc-global-room")'), 'the signed-in Global page folds the channel line');
                }, { timeout: 6000 });
                await view('(document.querySelector("#oc-feed").scrollTop = 0)');
                await view('document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => resolve(true))))');
                // Measure the feed once it stands still. Shared's address card comes in with ovlc-in (6px up over .28s);
                // in its last frames the card is a hundredth of a pixel low, and a box under a transform is read in
                // float32: at y ≈ 1020 the 44px Reply then measures 43.99994 (CI, 2026-12-30). The pulses loop forever.
                await b.eventually(async () => assert.deepEqual(await view('document.querySelector("#oc-feed").getAnimations({ subtree: true })'
                    + '.filter(a => a.playState === "running" && a.effect?.getTiming().iterations !== Infinity)'
                    + '.map(a => a.animationName || a.transitionProperty)'), [], 'the feed has finished coming in'), { timeout: 5000 });
                const facts = await view(measure);
                assert.equal(facts.titleLabel.trim(), width < 600 ? 'Global' : 'Global chat', width + 'px responsive title');
                if (shotDir) {
                    const { data } = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
                    fs.writeFileSync(path.join(shotDir, 'global-chat-' + width + '-' + theme + '.png'), Buffer.from(data, 'base64'));
                }
                const popovers = await view('(' + async function () {
                    const rect = (node) => { const r = node.getBoundingClientRect(); return { width: r.width, height: r.height, left: r.left, right: r.right, bottom: r.bottom }; };
                    const settled = (node) => Promise.allSettled(node.getAnimations().map(anim => anim.finished));
                    const escape = (node) => node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
                    const here = document.querySelector('#oc-here');
                    here.click();
                    const pop = document.querySelector('#oc-here-pop');
                    await settled(pop);
                    const roster = { box: rect(pop), close: rect(pop.querySelector('.oc-here-x')),
                        labels: [...pop.querySelectorAll('.oc-here-h')].map(n => n.textContent),
                        names: [...pop.querySelectorAll('.oc-here-name')].map(n => n.textContent),
                        links: [...pop.querySelectorAll('.oc-here-who,.oc-here-watch')].map(rect),
                        watch: pop.querySelector('.oc-here-watch').getAttribute('href'), guests: pop.querySelector('.oc-here-more').textContent };
                    document.dispatchEvent(new Event('fixture-single-anon-roster'));
                    roster.oneAnon = pop.querySelector('.oc-here-more').textContent;
                    document.dispatchEvent(new Event('fixture-restore-roster'));
                    escape(pop);
                    roster.closed = !document.querySelector('#oc-here-pop') && document.activeElement === here;
                    const find = document.querySelector('#oc-find'); find.click();
                    const search = document.querySelector('.oc-find-pop');
                    await settled(search);
                    const searchFacts = { box: rect(search), input: rect(search.querySelector('input')), close: rect(search.querySelector('button')),
                        focus: document.activeElement === search.querySelector('input') };
                    escape(search);
                    searchFacts.closed = !document.querySelector('.oc-find-pop') && document.activeElement === find;
                    // Both openers show the one Global overview & timeline dialog (global-timeline.js); the inline
                    // panel stays shut behind it, and closing it gives focus back to the opener.
                    const insight = document.querySelector('.oc-global-toolbar .oc-insight');
                    const ticker = document.querySelector('[data-oc-ticker]');
                    const dialog = document.getElementById('oc-global-timeline');
                    // The dialog's close event, where focus goes back, comes after close() returns.
                    const closeDialog = () => new Promise((resolve) => { dialog.addEventListener('close', () => setTimeout(resolve), { once: true }); dialog.querySelector('[data-timeline-close]').click(); });
                    ticker.click();
                    await settled(dialog);
                    const openedFromBanner = dialog.open && !insight.open && ticker.getAttribute('aria-expanded') === 'true';
                    const overview = rect(dialog);
                    await closeDialog();
                    const dismissesToBanner = !dialog.open && !insight.open && document.activeElement === ticker && ticker.getAttribute('aria-expanded') === 'false';
                    const sparkle = insight.querySelector('summary');
                    const desktopTool = sparkle.getClientRects().length > 0;
                    if (desktopTool) sparkle.click();
                    const opensFromSparkle = desktopTool && dialog.open && !insight.open;
                    if (dialog.open) await closeDialog();
                    return { roster, search: searchFacts, overview, openedFromBanner, dismissesToBanner, opensFromSparkle };
                }.toString() + ')()');
                let nav = null;
                if (facts.toolbar) {
                    nav = await view('(() => { const opener=document.querySelector(".oc-global-nav-toggle"), app=document.querySelector("[data-oc-app]"), feed=document.querySelector("#oc-feed"), before=location.href; opener.focus(); opener.click(); const open=[app.dataset.ocPanel,opener.getAttribute("aria-expanded"),app.querySelector(".oc-rail [aria-current=page]")?.innerText,document.activeElement.classList.contains("oc-rail-global")]; document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true})); return {open,closed:app.dataset.ocPanel,focus:document.activeElement===opener,same:location.href===before && document.querySelector("#oc-feed")===feed}; })()');
                }
                let resized = null, hiddenGuest = null, widerFont = null;
                if (width === 360) {
                    await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
                    await b.eventually(async () => {
                        const now = await view(measure);
                        assert.equal(now.width, 390);
                        assert.ok(now.pile.length > facts.pile.length, 'the same iframe adds faces when 360 → 390 makes room');
                        resized = pileOrder(now);
                    });
                }
                if (width === 390) {
                    // Model a wider user/system font: use up the measured slack plus 5 px. One fewer
                    // overlapping face is sufficient. This exercises the resize/font path without changing the roster.
                    const slack = Math.max(0, facts.identity.right - facts.dot.right);
                    const spread = facts.tracking + (slack + 5) / facts.titleLabel.length;
                    await view("document.getElementById('oc-h').style.letterSpacing = " + JSON.stringify(spread + 'px'));
                    await b.eventually(async () => {
                        const now = await view(measure);
                        assertTitle(now, width + 'px ' + theme + ' wider font');
                        assert.ok(now.head.height <= 104, 'wider font still fits the title and filters');
                        assert.equal(now.pile.length, facts.pile.length - 1, 'give back only one face to the wider title');
                        assert.ok(now.controls.every(r => r.width >= 44 && r.height >= 44 && r.right <= width), 'wider font leaves every 44 px tool reachable');
                        assert.equal(now.pile.at(-1).count, '+' + (6 - now.pile.length), 'overflow still counts the hidden faces');
                        widerFont = { text: now.titleText.width, dot: now.dot.x, who: now.hereWidth };
                    });
                    await view("document.getElementById('oc-h').style.removeProperty('letter-spacing')");
                    await b.eventually(async () => assert.deepEqual(pileOrder(await view(measure)), pileOrder(facts), 'original font restores the faces'));
                    await view('document.dispatchEvent(new Event("fixture-hidden-roster"))');
                    hiddenGuest = await view('[!!document.querySelector(".oc-here-guest"),document.querySelector(".oc-here-more-n")?.textContent]');
                }
                if (width === 1280 && theme === 'dark') {
                    for (const limit of [599, 600, 899, 900]) {
                        await page.send('Emulation.setDeviceMetricsOverride', { width: limit, height: 900, deviceScaleFactor: 1, mobile: false });
                        await b.eventually(async () => {
                            const current = await view(measure);
                            assert.equal(current.width, limit);
                            assert.equal(current.titleLabel.trim(), limit < 600 ? 'Global' : 'Global chat');
                            assert.equal(current.sparkle, limit >= 900);
                        });
                    }
                }
                if (width === 390) {
                    // A phone held sideways (the owner, 12-28: "This interface is terrible on mobile."): the messages had 16 px of
                    // 170 and the filters lay over the day's line. The host's own bar is 48 px here.
                    const low = async (height, why, check) => {
                        await page.send('Emulation.setDeviceMetricsOverride', { width: 440, height: height + 48, deviceScaleFactor: 1, mobile: false });
                        await b.eventually(async () => {
                            const v = await view('(' + function () {
                                const r = (s) => { const n = document.querySelector(s); if (!n || !n.getClientRects().length) return null; const x = n.getBoundingClientRect(); return { top: x.top, bottom: x.bottom, h: x.height }; };
                                return { vh: innerHeight, head: r('.oc-chan-head'), filters: r('#oc-global-filters'), day: r('.oc-global-dayline'), feed: r('#oc-feed'), dock: r('.oc-dock'), box: r('#oc-compose textarea') };
                            }.toString() + ')()');
                            const key = why + ' ' + theme + ' ' + JSON.stringify(v);
                            assert.equal(v.vh, height, key);
                            assert.ok(v.box && v.box.bottom <= v.vh + 1, 'the box to write in is on the screen: ' + key);
                            assert.ok(v.feed.top >= (v.filters || v.head || { bottom: 0 }).bottom - 1 && v.feed.bottom <= v.dock.top + 1, 'no row lies over another: ' + key);
                            check(v, key);
                        });
                    };
                    await low(321, 'sideways', (v, key) => {
                        assert.ok(v.feed.h >= v.vh * 0.55, 'the messages have most of the height: ' + key);
                        assert.ok(v.head.h <= 46 && !v.filters && !v.day, 'one row over them: ' + key);
                    });
                    await view('document.querySelectorAll("#oc-global-filters button")[1].click()');
                    await low(320, 'a filter is on', (v, key) => assert.ok(v.filters && v.feed.h >= v.vh * 0.4, 'its row stays, to see it and to take it off: ' + key));
                    await view('document.querySelectorAll("#oc-global-filters button")[0].click()');
                    await low(150, 'with a keyboard', (v, key) => assert.ok(!v.head && v.feed.h >= v.vh * 0.5, 'only the talk and the box: ' + key));
                    await low(321, 'sideways again', (v, key) => assert.ok(v.head, key));
                    await view('document.getElementById("oc-find").click()');
                    await low(150, 'the search brings the keyboard', (v, key) => assert.ok(v.head, 'its field stays: ' + key));
                    assert.ok(await view('(() => { const f = document.querySelector(".oc-find-pop input"), r = f.getBoundingClientRect(); return r.height >= 40 && r.top >= 0 && r.bottom <= innerHeight && document.activeElement === f; })()'), 'the search field is whole on that screen');
                    await view('document.querySelector(".oc-find-pop").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))');
                    await low(150, 'the search is shut', (v, key) => assert.ok(!v.head, key));
                }
                observed.push({ approx: width, theme, facts, nav, popovers, resized, hiddenGuest, widerFont });
            } finally { try { if (page) await page.close(); } finally { await ctx.dispose(); } }
        }
    } finally {
        if (chrome) await chrome.close();
        if (h) await h.close();
        if (globalThis.__ovChatTestDbClose) await globalThis.__ovChatTestDbClose();
        if (host) await new Promise((resolve) => host.close(resolve));
        fs.rmSync(scratch, { recursive: true, force: true });
    }
    if (shotDir) fs.writeFileSync(path.join(shotDir, 'measurements.json'), JSON.stringify(observed, null, 2));
    for (const { approx, theme, facts: f, nav, popovers, resized, hiddenGuest, widerFont } of observed) {
        const key = approx + 'px ' + theme;
        assert.equal(f.width, approx, key + ' exact iframe width');
        assert.equal(f.palette, palettes[theme]['--bg-secondary'], key + ' uses the host’s palette');
        assert.ok(f.toolbar && f.head.height <= (approx < 900 ? 104 : 60), key + ' compact Global toolbar');
        const fits = (r) => r.width > 0 && r.left >= -1 && r.right <= f.width + 1 && r.bottom <= f.height + 1;
        assert.equal(f.titleLabel.trim(), approx < 600 ? 'Global' : 'Global chat', key + ' responsive title');
        assert.equal(f.sparkle, approx >= 900, key + ' desktop-only sparkle');
        assertTitle(f, key);
        assert.ok(f.controls.every((r) => r && hit(r) && Math.abs(r.mid - f.identity.mid) < 3), key + ' aligned 44 px tools');
        assert.ok(f.controls.every((r, i) => r.x >= 0 && r.right <= f.width + 1 && (i === 0 || r.x >= f.controls[i - 1].right - 1)), key + ' no clipped or overlapping tools');
        assert.ok(f.glyphSizes.length >= (approx >= 900 ? 4 : 3) && f.glyphSizes.every(([w, h]) => w === 22 && h === 22), key + ' matching 22 px toolbar glyphs');
        assert.equal(f.a11y.startsWith("5 here, 1 live: who's here"), true, key + ' accessible roster count');
        assert.equal(f.label, '5 here · 1 live');
        assert.equal(f.labelWidth > 1, approx === 1280, key + ' visible desktop count, mobile facepile');
        assert.equal(f.ownFallback.width, 0, key + ' no duplicate viewer face after load');
        const full = ['live', 'online', 'guest', '+2'], compact = ['live', 'online', '+3'];
        const expected = approx === 360 ? ['live', '+4'] : approx === 390 && f.pile.length === 3 ? compact : full;
        assert.deepEqual(pileOrder(f), expected, key + ' pile order and guest/overflow count');
        assert.equal(f.pile[0].avatar, LIVE_AVATAR);
        const who = f.controls[2];
        assert.ok(f.pile.every(face => face.rect.x >= who.x && face.rect.right <= who.right + 1), key + ' every face sits in its own control, not under settings');
        assert.ok(f.pile.at(-1).font >= 12, key + ' readable overflow count');
        if (approx !== 360) {
            assert.equal(f.pile[1].avatar, 'https://openvibe.media/o/med_01M6SV8E153JZRS9AJHBGS6XYT');
            assert.match(f.pile[1].ring, /rgb\(34, 197, 94\).*4px/, key + ' actual viewer face carries its online ring');
            if (expected.includes('guest')) assert.equal(f.pile[2].glyph, true, key + ' actual Shared guest glyph');
        }
        if (approx === 360) assert.deepEqual(resized, resized.length === 4 ? full : compact);
        if (approx === 390) assert.deepEqual(hiddenGuest, [false, '+1'], key + ' hidden people count without impersonating a guest');
        assert.ok(f.eventGlyphs.length && f.eventGlyphs.every(r => r.width === 24 && r.height === 24), key + ' event glyphs use 24 px art');
        assert.ok(f.fonts.length && f.fonts.every(([, size]) => size >= 12), key + ' event and room metadata remain readable: ' + JSON.stringify(f.fonts));
        assert.ok(f.roomLinks.length === 1 && f.roomLinks.every(r => hit(r) && r.x >= -1 && r.right <= f.width + 1), key + ' inline link to the source room ' + JSON.stringify(f.roomLinks));
        assert.equal(f.roomToggle.length, 0, key + ' a single room message needs no expand control');
        assert.ok(f.filters.length === 3 && f.filters.every(hit), key + ' filter targets');
        assert.ok(f.composer.length >= 3 && f.composer.every(hit), key + ' composer controls');
        assert.equal(f.placeholder, f.muted, key + ' composer inherits the host’s readable muted ink');
        const { roster, search, overview, openedFromBanner, dismissesToBanner, opensFromSparkle } = popovers;
        assert.ok(openedFromBanner, key + ' banner opens the overview & timeline dialog, not the inline panel');
        assert.ok(dismissesToBanner, key + ' closing the dialog returns focus to the banner');
        assert.equal(opensFromSparkle, approx >= 900, key + ' desktop sparkle opens the same dialog');
        assert.ok([roster.box, search.box, overview].every(fits), key + ' roster, search and AI menus stay inside the frame');
        assert.ok([roster.close, search.close, ...roster.links].every(hit) && search.input.height >= 44, key + ' overlay controls are reachable at 44 px');
        assert.deepEqual(roster.labels, ['Live now · 1', 'Here · 1']);
        assert.deepEqual(roster.names, ['Fixture Live', 'Alex']);
        assert.equal(roster.watch, 'https://openvibe.live/@fixturelive');
        assert.equal(roster.guests, '+ 3 anons');
        assert.equal(roster.oneAnon, '+ 1 anon');
        assert.ok(search.focus && search.closed && roster.closed, key + ' overlay focus returns on Escape');
        assert.deepEqual(nav, { open: ['side', 'true', 'Global', true], closed: 'main', focus: true, same: true }, key + ' side navigation opens and closes in place with Global selected');
        assert.equal(f.cards.length, 2, key + ' both server and realtime pictures');
        for (const { rect, pic, title, go, loaded, gradient, timeColor, href, rel, target } of f.cards) {
            assert.ok(loaded && pic.width >= rect.width - 3 && pic.height >= rect.height - 3, key + ' picture fills card');
            assert.ok(title.bottom > rect.y + rect.height * 0.66 && go.bottom > rect.y + rect.height * 0.8, key + ' title and Watch overlay the bottom');
            assert.match(gradient, /linear-gradient/, key + ' readable over a gradient');
            assert.equal(timeColor, 'rgb(228, 233, 238)', key + ' timestamp uses light ink on that gradient in both themes');
            assert.deepEqual([href, rel, target], ['https://openvibe.live/@alex', 'noopener', '_blank'], key + ' one safe link');
        }
        assert.equal(f.previews.length, 3, key + ' two live Shared previews plus an offline channel');
        assert.ok(f.previews.some(item => item.live && item.reply), key + ' a live address card offers Reply');
        const assertReply = item => {
            assert.ok(hit(item.reply) && item.reply.x >= item.card.x && item.reply.right <= item.card.right && item.reply.y >= item.card.y && item.reply.bottom <= item.title.y, key + ' Reply fits above the caption without shifting it: ' + JSON.stringify(item));
            const compact = item.card.width < 300;
            assert.equal(item.replyLabel, !compact, key + ' live preview Reply text only at 300px or wider: ' + JSON.stringify(item));
            assert.equal(item.replyIcon, compact, key + ' narrow live preview has only the Reply icon');
            assert.equal(item.replyName, 'Reply to card', key + ' accessible Reply name at both sizes');
            assert.ok(item.noShift, key + ' the picture and caption do not move when Reply is hidden');
        };
        for (const item of f.previews) {
            assert.equal(item.href, 'https://openvibe.live/@alex', key + ' keeps the Shared preview href');
            assert.ok(item.rel.includes('noopener'), key + ' keeps the Shared link safety');
            if (item.live) {
                assert.ok(item.pic.width >= item.card.width - 3 && item.title.bottom > item.card.y + item.card.height * .66, key + ' live previews fill the card behind their caption');
                if (item.reply) assertReply(item);
                assert.match(item.gradient, /linear-gradient/, key + ' shared preview captions sit on a gradient');
                assert.match(item.watch, /Watch/, key + ' shows Watch without introducing another link');
            } else {
                assert.ok(item.pic.width < item.card.width - 10, key + ' an offline channel keeps the regular preview');
            }
        }
        if (approx === 1280) {
            assert.deepEqual(f.previewWidths.map(item => item.card.width), [299, 300], key + ' exact card-width boundary');
            f.previewWidths.forEach(assertReply);
        }
        console.log('global-toolbar-chrome: ' + key + ', title ' + f.titleText.width.toFixed(2) + 'px, dot x '
            + f.dot.x.toFixed(2) + ', who ' + f.hereWidth.toFixed(2) + 'px'
            + (widerFont ? ', wider title ' + widerFont.text.toFixed(2) + 'px, dot x ' + widerFont.dot.toFixed(2) + ', who ' + widerFont.who.toFixed(2) + 'px' : '')
            + '; facepile, overlay focus, 44px tools, compact header and live cards');
    }
})().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
