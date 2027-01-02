'use strict';
// Real Chrome with the actual SSR row renderer and the browser's real /ws/chat path. All data and network are local.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { WebSocketServer } = require('ws');
const b = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) {
    console.log('global-grouped-identity-chrome: skipped (no Chrome)');
    process.exit(0);
}
const { globalMessage } = require('../server/web/pages');
const WEB = path.join(__dirname, '..', 'public', 'web');
const which = (assoc) => 'usr_0000000000000000000000000' + assoc;
const ALICE = which(1), BOB = which(2), HOST = which(3);
const liveUrl = (subject) => 'https://openvibe.live/u/' + subject;
const media = 'https://openvibe.media/o/med_01M6SV8E153JZRS9AJHBGS6XYT';
const channel = { channel_user_id: 72, stream_channel: 'studio', stream_channel_name: 'Studio', stream_channel_subject: HOST, source_stream_title: 'Evening', source_is_live: true };
const stream = { ...channel, stream_id: 914 };
const room = { ...channel, stream_id: 915 };
const at = (id) => new Date(Date.UTC(2026, 11, 18, 9, id)).toISOString();
const msg = (id, fields) => ({ id, type: 'chat', timestamp: at(id), message: 'Line ' + id, ...fields });
const a = { user_id: 11, subject: ALICE, username: 'one', display_name: 'Same name', avatar_url: media };
const other = { user_id: 12, subject: BOB, username: 'two', display_name: 'Same name' };
const relay = { username: '[Twitch] FieldGuide', display_name: 'Visible alias', source_platform: 'twitch' };
const SSR = [
    msg(1, { ...a, ...stream }),
    msg(2, { ...other, ...stream }),
    msg(3, { ...other, ...stream, display_name: 'New spelling', source_stream_title: 'Changed title' }),
    msg(4, { ...other, ...room, display_name: 'New spelling' }),
    msg(5, { username: 'Visitor', is_global: true }),
    msg(6, { username: 'Visitor', is_global: true }),
    msg(7, { ...relay, ...room }),
    msg(8, { ...relay, ...room, username: '[Twitch] FIELDGUIDE', display_name: 'Different visible alias' }),
];
const LIVE = [
    msg(9, { ...relay, ...channel, source_stream_id: 915, source_stream_title: 'Renamed after load', display_name: 'Third alias' }),
    msg(10, { ...relay, ...room, username: '[Kick] FieldGuide', source_platform: 'kick' }),
    msg(11, { ...relay, ...room, username: '[Kick] DifferentHandle', source_platform: 'kick' }),
    msg(12, { ...other, ...room, display_name: 'New spelling' }),
    msg(13, { ...other, ...channel, source_stream_id: 914, display_name: 'Same name' }),
    msg(14, { ...other, ...channel, display_name: 'Same name' }),
    msg(15, { ...other, ...channel, stream_channel_name: 'Retitled offline channel' }),
];
const FILES = new Set(['relay-platforms.js', 'chat.js', 'chat-shell.js', 'chat-history.js', 'chat.css', 'chat-shell.css']);
function page(rows) {
    return `<!doctype html><html lang="en" data-theme="dark"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/web/chat.css"><link rel="stylesheet" href="/web/chat-shell.css">
<div class="oc-app" data-oc-app><main class="oc-col-main"><span id="oc-live" hidden></span>
<ol class="oc-feed" id="oc-feed" data-oc-global-feed><li id="oc-history-state" hidden></li>${rows.map(globalMessage).join('')}</ol>
</main></div>
<script>window.__OV_PAGE={chat:{view:"global",latest:${rows.length ? rows.at(-1).id : 0},historyMore:false,signedIn:false}};</script>
<script src="/web/chat-history.js"></script><script src="/web/relay-platforms.js"></script><script src="/web/chat.js"></script><script src="/web/chat-shell.js"></script></html>`;
}
const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://test').pathname;
    const file = pathname.startsWith('/web/') && pathname.slice(5);
    if (FILES.has(file)) {
        res.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' : 'text/css');
        return res.end(fs.readFileSync(path.join(WEB, file)));
    }
    if (pathname === '/' || pathname === '/reload' || pathname === '/empty') {
        res.setHeader('Content-Type', 'text/html');
        return res.end(page(pathname === '/empty' ? [] : pathname === '/reload' ? [...SSR, ...LIVE] : SSR));
    }
    res.statusCode = 404; res.end();
});
const ws = new WebSocketServer({ server, path: '/ws/chat' });
const joined = [];
ws.on('connection', (socket) => socket.on('message', (bytes) => {
    if (JSON.parse(bytes).type === 'join') joined.push(socket);
}));
const snapshot = (pg) => pg.evaluate(`(() => {
    const f = document.querySelector('#oc-feed');
    return {
        rows: Object.fromEntries([...f.querySelectorAll(':scope > .oc-msg')].map(r => [r.dataset.id, {
            cont: r.classList.contains('is-cont'),
            who: r.querySelector(':scope > .oc-name')?.getAttribute('href') || null,
            where: r.querySelector(':scope > .oc-where')?.getAttribute('href') || null,
            stream: r.dataset.stream || null, relay: r.dataset.authorRelay || null,
            whereTitle: r.querySelector('.oc-where-t')?.textContent || null,
            badge: r.querySelectorAll(':scope > .oc-plat.is-end').length,
            avatar: r.style.getPropertyValue('--av-img'),
        }])),
        dividers: [...f.querySelectorAll(':scope > .oc-where-div')].map(d => [
            d.nextElementSibling.dataset.id,
            d.querySelector('.oc-where-n, .oc-where--global')?.textContent,
            d.querySelector('.oc-where')?.getAttribute('href') || null,
        ]),
        overflow: document.documentElement.scrollWidth - innerWidth,
    };
})()`);
(async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-group-identities-'));
    const browser = await b.launch({ tmpDir });
    try {
        for (const width of [390, 1280]) {
            const context = await browser.newContext();
            const pg = await b.openPage(browser, context, { width, height: 850 });
            let joinedBefore = joined.length;
            await pg.goto(base + '/', { maxMs: 10000 });
            await b.eventually(async () => assert.ok(joined.length > joinedBefore));
            let state = await snapshot(pg);
            assert.equal(state.rows[2].cont, false, 'different immutable people with the same visible name get separate headers');
            assert.equal(state.rows[3].cont, true, 'renaming the same author AND same stream does not start another group');
            assert.equal(state.rows[4].cont, false, 'identical channel/title with a new stream id gets a new group');
            assert.equal(state.rows[6].cont, false, 'two unknown senders are not assumed to be the same');
            assert.equal(state.rows[8].cont, true, 'relays use platform and handle, not the badge or visible alias');
            assert.equal(state.rows[1].who, liveUrl(ALICE));
            assert.equal(state.rows[2].who, liveUrl(BOB));
            assert.match(state.rows[1].avatar, /med_01M6SV8E153JZRS9AJHBGS6XYT\?w=80&fmt=webp/);
            assert.deepEqual(state.dividers.slice(0, 2), [['1', 'Studio', liveUrl(HOST)], ['4', 'Studio', liveUrl(HOST)]]);

            for (const item of LIVE) joined.at(-1).send(JSON.stringify(item));
            await b.eventually(async () => assert.ok((await snapshot(pg)).rows[15], 'new rows really arrive through the socket'));
            state = await snapshot(pg);
            assert.equal(state.rows[8].cont, true, 'a regroup after moving the badge does not change the first pass');
            assert.equal(state.rows[9].cont, true, 'the same relay and real stream fold across SSR and live transport');
            assert.equal(state.rows[9].badge, 1, 'the moved badge stays exactly once');
            assert.equal(state.rows[9].stream, '915', 'the live path accepts the actual source stream id');
            assert.equal(state.rows[9].where, liveUrl(HOST), 'live and history keep the immutable channel route');
            assert.equal(state.rows[10].cont, false, 'same handle on another platform is another person');
            assert.equal(state.rows[11].cont, false, 'different handles with the same display name are separate');
            assert.equal(state.rows[12].who, liveUrl(BOB));
            assert.equal(state.rows[13].cont, false, 'a move back to a different real stream is another group');
            assert.equal(state.rows[14].cont, false, 'the offline channel is its own stable location');
            assert.equal(state.rows[15].cont, true, 'renaming the offline channel does not move the conversation');
            assert.deepEqual(state.dividers.map(r => r[0]), ['1', '4', '5', '7', '13', '14']);
            assert.ok(state.overflow <= 0, 'no sideways scrolling');

            await pg.goto(base + '/reload', { maxMs: 10000 });
            await b.eventually(async () => assert.equal((await snapshot(pg)).rows[15]?.cont, true));
            assert.deepEqual(await snapshot(pg), state, 'reloading through SSR yields the same grouping, routes, avatars and dividers');

            joinedBefore = joined.length;
            await pg.goto(base + '/empty', { maxMs: 10000 });
            await b.eventually(async () => assert.ok(joined.length > joinedBefore));
            joined.at(-1).send(JSON.stringify(LIVE[0]));
            await b.eventually(async () => {
                const first = await snapshot(pg);
                assert.equal(first.rows[9]?.badge, 1, 'an initially empty Global feed groups and moves the first arriving badge');
                assert.deepEqual(first.dividers[0], ['9', 'Studio', liveUrl(HOST)]);
            });
            await context.dispose();
        }
        console.log('global-grouped-identity-chrome: 390 and 1280, real socket append/reload, immutable sender and channel keys, stable relay and stream dividers');
    } finally {
        await browser.close().catch(() => {});
        for (const socket of ws.clients) socket.terminate();
        ws.close(); server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
