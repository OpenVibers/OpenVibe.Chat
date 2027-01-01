'use strict';
// 12-31, the owner: "instead of showing a preview of oldest messages stacked like this, it should … show latest message
// from that room". A room's run of three or more lines in Global is one card with its newest line on it and a slim line
// under it (faces, "4 earlier in Alex’s room"); pressed, the earlier lines unfold above the newest, which keeps its place.
// The page is the server's own rows (renderRows + globalMessage) with Chat's real scripts and styles; only the socket is a
// stand-in. OV_ROOM_NEWEST_SHOTS=<dir> writes the 390 px shots.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('global-room-newest-chrome: skipped (no Chrome)'); process.exit(0); }
const { globalMessage } = require('../server/web/pages');
const globalRooms = require('../server/web/global-room-feed');
if (!globalRooms.mark) { console.log('global-room-newest-chrome: skipped (no room cards in this Shared)'); process.exit(0); }
const WEB = path.join(__dirname, '..', 'public', 'web');
const OWNER = 'usr_' + '3'.padStart(26, '0');
const ts = new Date(Date.now() - 60000).toISOString();
const room = { is_global: false, stream_id: 901, source_stream_id: 901, stream_channel: 'alex', stream_channel_name: 'Alex',
    stream_channel_subject: OWNER, channel_user_id: 3, message_type: 'chat', timestamp: ts };
const person = { alice: 11, bob: 12, carol: 13, dave: 14 };
const say = (id, who, message) => ({ id, user_id: person[who], username: who, display_name: who[0].toUpperCase() + who.slice(1), message, ...room });
const LONG = 'The newest line says a lot: ' + 'the room talked about the layout of the new stage, the lights and the sound check. '.repeat(9);
const RUN = [say(1, 'alice', 'first'), say(2, 'bob', 'second'), say(3, 'alice', 'third'), say(4, 'carol', 'fourth'), say(5, 'dave', LONG)];
// Global's own lines before the room, enough that the feed scrolls (a short feed cannot keep a line in place).
const GLOBAL = Array.from({ length: 12 }, (_, i) => ({ id: 100 + i, user_id: 30 + i, username: 'g' + i, display_name: 'Guest ' + i,
    message: 'A Global line before the room', is_global: true, message_type: 'chat', timestamp: ts }));
const frame = (m) => ({ type: 'chat', ...m });

function page(rows, theme) {
    const feed = globalRooms.renderRows(rows, globalMessage);
    const light = theme === 'light' ? '--bg-primary:#f3f6fb;--bg-secondary:#fff;--bg-tertiary:#eef2f8;--text-primary:#19233a;--text-secondary:#54647c;--border-color:#d4dfec;--accent:#255cbb;' : '';
    return `<!doctype html><html data-ov-motion="full" style="${light}color-scheme:${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/web/chat.css"></head><body><main><ol id="oc-feed" class="oc-feed" data-oc-global-feed data-room-filter="all" style="max-height:420px">
<li id="oc-history-state" hidden></li>${feed}</ol></main>
<script>window.__OV_PAGE={chat:${JSON.stringify({ view: 'global', roomCards: true, latest: 111, me: 9, signedIn: true, historyMore: false, post: false, role: 'member' })}};
window.WebSocket=class{constructor(){window.chatSocket=this;this.readyState=1;setTimeout(()=>this.onopen&&this.onopen(),0);}
send(t){if(JSON.parse(t).type==='join')queueMicrotask(()=>this.onmessage({data:'{"type":"auth"}'}));}close(){}};
window.receive=(...f)=>f.forEach((x)=>window.chatSocket.onmessage({data:JSON.stringify(x)}));</script>
<script src="/shared/chat-ai-mark-client.js"></script><script src="/web/global-room-feed.js"></script><script src="/web/chat-history.js"></script><script src="/web/chat.js"></script><script src="/web/chat-shell.js"></script></body></html>`;
}
const MARK = path.join(__dirname, '..', 'node_modules', 'openvibe-shared', 'chat-ai-mark-client.js');
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const file = /^\/web\/(chat\.js|chat-shell\.js|chat-history\.js|chat\.css|global-room-feed\.js)$/.exec(url.pathname);
    if (file) { res.writeHead(200, { 'content-type': file[1].endsWith('.css') ? 'text/css' : 'application/javascript' }); return res.end(fs.readFileSync(path.join(WEB, file[1]))); }
    if (url.pathname === '/shared/chat-ai-mark-client.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(fs.readFileSync(MARK)); }
    if (url.pathname === '/') {
        const rows = url.searchParams.get('rows') === 'none' ? GLOBAL : [...GLOBAL, ...RUN];
        res.writeHead(200, { 'content-type': 'text/html' }); return res.end(page(rows, url.searchParams.get('theme') || 'dark'));
    }
    res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}');
});

const CARD = "document.querySelector('#oc-feed > .oc-global-room')";
// What a person sees of the card: which lines, the slim line, the faces, the sizes.
const SEEN = `(() => {
    const card = ${CARD}, toggle = card.querySelector('.oc-global-room-toggle'), r = card.getBoundingClientRect();
    const top = card.querySelector('[data-room-top]'), text = top.querySelector('.oc-text');
    return {
        shown: [...card.querySelectorAll('.oc-global-room-lines > .oc-msg')].filter((x) => x.getClientRects().length).map((x) => Number(x.dataset.id)),
        top: Number(top.dataset.id), named: !!top.querySelector(':scope > .oc-name') && top.classList.contains('is-first') && !!top.querySelector(':scope > .oc-time'),
        room: top.querySelector('.oc-global-room-link')?.textContent || null,
        toggle: toggle.textContent, label: toggle.getAttribute('aria-label'), expanded: toggle.getAttribute('aria-expanded'), tag: toggle.tagName,
        toggleHeight: Math.round(toggle.getBoundingClientRect().height),
        faces: [...card.querySelectorAll('.oc-global-room-face')].map((f) => f.dataset.initial),
        clamped: text.scrollHeight > text.clientHeight + 1 && text.getBoundingClientRect().height <= 3 * parseFloat(getComputedStyle(text).lineHeight) + 2,
        height: Math.round(r.height), width: Math.round(r.width),
        overflow: Math.max(0, document.documentElement.scrollWidth - innerWidth, document.getElementById('oc-feed').scrollWidth - document.getElementById('oc-feed').clientWidth),
    };
})()`;
const at = (id) => `document.querySelector('[data-id="${id}"]').getBoundingClientRect().top`;
const focus = (p) => p.evaluate(CARD + ".querySelector('.oc-global-room-toggle').focus()");
const press = async (p) => {
    await focus(p);
    await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
};
// The newest line's place on every frame until the card stops moving.
const watch = (id) => `new Promise((done) => { const seen = []; const t0 = performance.now();
    (function tick() { seen.push(${at(id)}); if (performance.now() - t0 < 420) requestAnimationFrame(tick); else done(seen); })(); })`;
const still = (p) => h.eventually(async () => assert.equal(await p.evaluate('document.getAnimations().length'), 0, 'nothing moves while nothing happens'), { timeout: 3000 });

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}/`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-room-newest-'));
    const shots = process.env.OV_ROOM_NEWEST_SHOTS;
    const b = await h.launch({ tmpDir: tmp });
    try {
        for (const [width, theme] of [[390, 'dark'], [390, 'light'], [1280, 'dark'], [1280, 'light']]) {
            const key = width + ' ' + theme;
            const p = await h.openPage(b, await b.newContext(), { width, height: 900, block: ['https://*/*'] });
            const shot = async (name) => {
                if (!shots || width !== 390) return;
                fs.mkdirSync(shots, { recursive: true });
                const clip = await p.evaluate(`(() => { const f = document.getElementById('oc-feed').getBoundingClientRect(); return { x: f.left, y: f.top, width: f.width, height: f.height, scale: 1 }; })()`);
                fs.writeFileSync(path.join(shots, theme + '-' + name + '.png'), Buffer.from((await p.send('Page.captureScreenshot', { format: 'png', clip })).data, 'base64'));
            };
            await p.goto(base + '?theme=' + theme, { maxMs: 8000 });
            await h.eventually(async () => assert.ok(await p.evaluate("!!window.chatSocket?.onmessage && !!document.querySelector('.oc-global-room-face[data-initial=\"C\"]')"),
                'the page draws the card: ' + JSON.stringify(p.state.errors)), { timeout: 6000 });
            await still(p);

            // The newest line is the one shown, whole to three lines, with its writer's face, name and time and the room.
            const folded = await p.evaluate(SEEN);
            assert.deepStrictEqual({ shown: folded.shown, top: folded.top, named: folded.named, room: folded.room, toggle: folded.toggle, expanded: folded.expanded, tag: folded.tag, faces: folded.faces },
                { shown: [5], top: 5, named: true, room: 'in Alex’s room', toggle: '4 earlier in Alex’s room', expanded: 'false', tag: 'BUTTON', faces: ['C', 'A', 'B'] }, key);
            assert.ok(folded.clamped, key + ' the newest line stops after three lines');
            assert.ok(folded.toggleHeight >= 44, key + ' the slim line is a 44 px target');
            assert.strictEqual(folded.overflow, 0, key + ' no sideways scroll');
            await shot('folded');

            // Open: the newest line holds its place on every frame, the earlier ones come in above it, 30 ms apart, 260 ms in all.
            await p.evaluate("document.getElementById('oc-feed').scrollTop = 1e6");
            await focus(p);
            const before = await p.evaluate(at(5));
            await press(p);
            const frames = await p.evaluate(watch(5));
            assert.ok(frames.every((y) => Math.abs(y - before) <= 1), key + ' the newest line stays where it is: ' + before + ' ' + frames.join(','));
            const open = await p.evaluate(SEEN);
            assert.deepStrictEqual([open.shown, open.toggle, open.label, open.expanded], [[1, 2, 3, 4, 5], 'Fold', 'Fold 4 earlier in Alex’s room', 'true'], key);
            // Today's card, measured on the open run: the two oldest lines, the faded third (3.8rem at most) and its pill.
            const today = await p.evaluate(`(() => { const rows = [1, 2, 3].map((id) => document.querySelector('[data-id="' + id + '"]').getBoundingClientRect().height);
                return rows[0] + rows[1] + Math.min(rows[2], 3.8 * parseFloat(getComputedStyle(document.documentElement).fontSize)) + 48; })()`);
            assert.ok(folded.height + 11 < today, key + ' the folded card takes less height than today’s two and a half rows: ' + folded.height + ' vs ' + today);
            await still(p);
            await shot('open');

            // A new line while open: it stays open; the count follows.
            await p.evaluate('receive(' + JSON.stringify(frame(say(6, 'bob', 'a new line while open'))) + ')');
            assert.deepStrictEqual((await p.evaluate(SEEN)).shown, [1, 2, 3, 4, 5, 6], key + ' an opened run stays open');
            assert.strictEqual((await p.evaluate(SEEN)).label, 'Fold 5 earlier in Alex’s room');
            // The opened newest line shows all its words, so the reader is above the end: the "1 new" pill takes them there.
            await p.evaluate("document.querySelector('.oc-new-pill')?.click(); document.getElementById('oc-feed').scrollTop = 1e6");
            await still(p);

            // Fold it back: the newest keeps its place again.
            await focus(p);
            const last = await p.evaluate(at(6));
            await press(p);
            const back = await p.evaluate(watch(6));
            await still(p);
            assert.ok([...back, await p.evaluate(at(6))].every((y) => Math.abs(y - last) <= 1), key + ' folding keeps the newest line: ' + last + ' ' + back.join(','));
            assert.deepStrictEqual([(await p.evaluate(SEEN)).shown, (await p.evaluate(SEEN)).toggle], [[6], '5 earlier in Alex’s room'], key);
            assert.strictEqual(await p.evaluate(CARD + '.contains(document.activeElement) && document.activeElement.matches(".oc-global-room-toggle")'), true, key + ' focus stays on the slim line');

            // Two new lines at once while folded: one move, from what was on top to the newest; the count ticks.
            await p.evaluate('receive(' + JSON.stringify(frame(say(7, 'carol', 'seven'))) + ', ' + JSON.stringify(frame(say(8, 'alice', 'eight'))) + ')');
            const moved = await p.evaluate(`new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done({
                leaving: [...document.querySelectorAll('[data-room-leaving]')].map((x) => Number(x.dataset.id)),
                moving: [...${CARD}.querySelectorAll('.oc-msg')].filter((x) => x.getAnimations().length).map((x) => Number(x.dataset.id)),
                count: ${CARD}.querySelector('.oc-global-room-n').getAnimations().length }))))`);
            assert.deepStrictEqual(moved, { leaving: [6], moving: [6, 8], count: 1 }, key + ' one move, not a queue');
            await still(p);
            const after = await p.evaluate(SEEN);
            assert.deepStrictEqual([after.shown, after.toggle, after.faces], [[8], '7 earlier in Alex’s room', ['C', 'B', 'D']], key);
            assert.strictEqual(await p.evaluate("document.querySelectorAll('[data-room-leaving]').length"), 0);

            // Calm: the same ways, shorter; Off: nothing moves.
            await p.evaluate("document.documentElement.dataset.ovMotion = 'reduced'");
            await press(p);
            assert.match(await p.evaluate(`document.querySelector('[data-id="7"]').getAnimations()[0].effect.getKeyframes()[0].transform`), /translateY\(3\.5px\)/, key + ' Calm moves less');
            await still(p);
            // A line that comes while the fold is closing: the fold still closes, on the newest line.
            await press(p);
            await p.evaluate('receive(' + JSON.stringify(frame(say(9, 'bob', 'nine'))) + ')');
            await still(p);
            assert.deepStrictEqual([(await p.evaluate(SEEN)).shown, (await p.evaluate(SEEN)).toggle], [[9], '8 earlier in Alex’s room'], key);
            await p.evaluate("document.documentElement.dataset.ovMotion = 'off'");
            await press(p);
            assert.strictEqual(await p.evaluate('document.getAnimations().length'), 0, key + ' Off moves nothing');
            assert.deepStrictEqual((await p.evaluate(SEEN)).shown, [1, 2, 3, 4, 5, 6, 7, 8, 9], key);
            await press(p);
            assert.deepStrictEqual((await p.evaluate(SEEN)).shown, [9], key);
            await p.close();

            // A link to a line inside the fold opens the fold.
            const q = await h.openPage(b, await b.newContext(), { width, height: 900, block: ['https://*/*'] });
            await q.goto(base + '?theme=' + theme + '&message=2', { maxMs: 8000 });
            await h.eventually(async () => assert.deepStrictEqual((await q.evaluate(SEEN)).shown, [1, 2, 3, 4, 5]), { timeout: 6000 });
            // A link to the newest line opens it too: folded, it is cut after three lines.
            await q.goto(base + '?theme=' + theme + '&message=5', { maxMs: 8000 });
            await h.eventually(async () => assert.deepStrictEqual((await q.evaluate(SEEN)).shown, [1, 2, 3, 4, 5]), { timeout: 6000 });
            await q.close();

            // The server and the browser draw the same card: this page gets the run from the socket alone.
            const s = await h.openPage(b, await b.newContext(), { width, height: 900, block: ['https://*/*'] });
            await s.goto(base + '?rows=none&theme=' + theme, { maxMs: 8000 });
            await h.eventually(async () => assert.ok(await s.evaluate('!!window.chatSocket?.onmessage')), { timeout: 6000 });
            await s.evaluate("document.documentElement.dataset.ovMotion = 'off'");
            await s.evaluate('receive(...' + JSON.stringify(RUN.map(frame)) + ')');
            await h.eventually(async () => {
                const live = await s.evaluate(SEEN);
                assert.deepStrictEqual(live, folded, key + ' first paint and live page look the same');
            }, { timeout: 4000 });
            await s.close();
            console.log('global-room-newest-chrome ' + key + ': the newest line on the card, opened in place, folded back, moved once');
        }
    } finally { await b.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
