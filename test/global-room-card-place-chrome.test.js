'use strict';
// Global names a room once, "in Alex’s room", on the line of the room's card that is always shown (12-27): the first, or
// the newest of a folded run (12-31). A name's card says where its
// line was said; every line of the card was said in that room, not only the first, and all three cards ask the same
// question: the relay card, the account card, and the shared Network card (the `where` it is handed).
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('global-room-card-place-chrome: skipped (no Chrome)'); process.exit(0); }
const { globalMessage } = require('../server/web/pages');
const globalRooms = require('../server/web/global-room-feed');
if (!globalRooms.mark) { console.log('global-room-card-place-chrome: skipped (no room cards in this Shared)'); process.exit(0); }
const WEB = path.join(__dirname, '..', 'public', 'web');
const OWNER = 'usr_' + '3'.padStart(26, '0'), BOB = 'usr_' + '2'.padStart(26, '0');
const ts = new Date().toISOString();
const room = { is_global: false, stream_id: 901, stream_channel: 'alex', stream_channel_name: 'Alex', stream_channel_subject: OWNER, channel_user_id: 3 };
const bob = (id, message) => ({ id, user_id: 2, subject: BOB, username: 'bob', display_name: 'Bob', timestamp: ts, message, ...room });
const relay = (id, name) => ({ id, user_id: null, username: '[Kick] ' + name, display_name: '[Kick] ' + name, source_platform: 'kick', timestamp: ts, message: 'from Kick', ...room });
// Two room cards: Alex's room (its lines 1-4), then a line of Global's own, so the second card is not the last row either.
const rows = [bob(1, 'first'), relay(2, 'early'), relay(3, 'later'), bob(4, 'fourth'),
    { id: 5, user_id: 2, subject: BOB, username: 'bob', display_name: 'Bob', timestamp: ts, message: 'global', is_global: true }];
// A page the release before room cards drew: each line carries its stream's chip.
const chipped = [relay(6, 'chipped'), bob(7, 'chipped')].map((m) => globalMessage({ ...m, stream_channel_name: 'Alex' })).join('');
const feed = globalRooms.renderRows(rows, globalMessage) + chipped;
assert.match(chipped, /class="oc-where/, 'the older lines carry the chip');
assert.match(feed, /class="oc-global-room-link"[^>]*>in Alex’s room</, 'the fixture is a room card');
// `shared`: a stand-in for the shared Network card that records what it was handed.
const page = (shared) => `<!doctype html><html data-ov-motion="off"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/web/chat.css"></head><body><main><ol id="oc-feed" class="oc-feed" data-oc-global-feed data-room-filter="all">
<li id="oc-history-state" hidden></li>${feed}</ol></main>
<script>window.__OV_PAGE={chat:${JSON.stringify({ view: 'global', latest: 7, me: 9, signedIn: true, historyMore: false, post: false, role: 'member' })}};
${shared ? `window.__shown=[];window.OpenVibeUserCard={init:function(){},close:function(){},show:function(s,a,o){window.__shown.push(o&&o.where);return Promise.resolve();}};
window.OVUser={show:function(){},register:function(){}};` : ''}</script>
<script src="/web/chat.js"></script><script src="/web/global-room-feed.js"></script></body></html>`;
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const file = /^\/web\/(chat\.js|chat\.css|global-room-feed\.js)$/.exec(url.pathname);
    if (file) { res.writeHead(200, { 'content-type': file[1].endsWith('.css') ? 'text/css' : 'application/javascript' }); return res.end(fs.readFileSync(path.join(WEB, file[1]))); }
    if (url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(page(url.searchParams.has('shared'))); }
    res.writeHead(404); res.end();
});
const said = (p) => p.evaluate(`(() => { const w = document.querySelector('.oc-pcard .oc-pcard-where'); return w ? w.textContent.replace(/\\s+/g, ' ').trim() : ''; })()`);
const press = (p, sel) => p.evaluate(`document.querySelector(${JSON.stringify(sel)}).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))`);
(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}/`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-room-place-'));
    const b = await h.launch({ tmpDir: tmp });
    try {
        const p = await h.openPage(b, await b.newContext(), { width: 1280, height: 800, block: ['https://*/*'] });
        await p.goto(base, { maxMs: 8000 });
        await h.eventually(async () => assert.ok(await p.evaluate("!!document.querySelector('.oc-global-room [data-id=\"3\"] button.oc-relay-name')")));
        const tags = await p.evaluate("[...document.querySelectorAll('.oc-global-room .oc-msg')].map((li) => li.dataset.id + ':' + !!li.querySelector('.oc-global-room-link'))");
        assert.deepStrictEqual(tags, ['1:false', '2:false', '3:false', '4:true'], 'the room is named once, on the newest line of its fold');
        for (const id of [2, 3]) {
            await press(p, `.oc-msg[data-id="${id}"] button.oc-relay-name`);
            assert.strictEqual(await said(p), 'Said in Alex’s room', `the relay card of line ${id} says where it was said`);
            await press(p, '.oc-pcard-x');
        }
        for (const id of [1, 4]) {
            await press(p, `.oc-msg[data-id="${id}"] a.oc-name`);
            assert.strictEqual(await said(p), 'in Alex’s room', `the account card of line ${id} says where it was said`);
            await press(p, '.oc-pcard-x');
        }
        await press(p, '.oc-msg[data-id="5"] a.oc-name');
        assert.strictEqual(await said(p), '', "a line of Global's own names no room");
        await press(p, '.oc-pcard-x');
        await press(p, '.oc-msg[data-id="6"] button.oc-relay-name');
        assert.match(await said(p), /^Said in Alex\b/, 'a chipped line still says its stream');
        await press(p, '.oc-pcard-x');
        await press(p, '.oc-msg[data-id="7"] a.oc-name');
        assert.match(await said(p), /^Alex\b/, 'the account card still shows the chip');
        await press(p, '.oc-pcard-x');

        await p.goto(base + '?shared', { maxMs: 8000 });
        await h.eventually(async () => assert.ok(await p.evaluate("!!document.querySelector('.oc-global-room [data-id=\"4\"] a.oc-name')")));
        for (const id of [1, 4, 5, 7]) { await press(p, `.oc-msg[data-id="${id}"] a.oc-name`); await p.evaluate('window.OpenVibeUserCard.close()'); }
        assert.deepStrictEqual(await p.evaluate('window.__shown'), ['in Alex’s room', 'in Alex’s room', '', 'in Alex'], 'the shared card is handed the room of every line in its card');
        await p.close();
        console.log('global-room-card-place-chrome: relay, account and shared cards name the room of every line of a room card');
    } finally { await b.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
