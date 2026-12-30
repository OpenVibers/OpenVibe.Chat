'use strict';
/**
 * Global's shipped-update and announcement cards on the home page (12-18, the UI fix from Codex's phone sweep at
 * 390x844: "the shipped cards truncate heavily (titles cut to a few words)"):
 * - a phone gives the body its own width again (the no-picture update card no longer puts its body in the 76 px
 *   thumbnail column), the title keeps two lines then an ellipsis, and the update card's long "See what shipped"
 *   control gets its own row under a full-width list;
 * - the LIVE and duration badges stay whole inside the thumbnail; the kicker/time badge never breaks mid-time and
 *   nothing is clipped;
 * - both the phone width (390) and a desktop width (1280) lay out cleanly with no sideways scroll.
 *   node test/home-shipped-cards-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');
const b = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) { console.log('home-shipped-cards-chrome: skipped (no Chrome)'); process.exit(0); }

const WEB = path.join(__dirname, '..', 'public', 'web');
const { rowHtml, eventOf } = require('../server/web/event-cards');
const { publicRows } = require('../server/chat/public-rows');
const thumb = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
const time = (m) => ({ iso: `2026-12-18T09:${String(m).padStart(2, '0')}:00.000Z`, text: `09:${String(m).padStart(2, '0')}` });
const updates = Array.from({ length: 12 }, (_, i) => [
    'Streams keep their first frame for the feed',
    'Calls relay-only through OpenVibe\'s TURN',
    'Chat: wrap long room titles in the sidebar',
    'Home: show more of the feed on a phone and a computer',
    'Audio events: serve per-object sound descriptions',
    'Timeline: emit internal marker and range events',
    'Frames: serve JPEG and AVIF variants with negotiation',
    'Recordings: one saved-broadcast card per recording',
    'Markets: agent discovery and command line',
    'Network: right-now cards record views',
    'Live: AI viewers follow the live count',
    'Link: release signing checks pass on macOS',
][i]);
const stored = (subjects) => eventOf(publicRows([{ message_type: 'system', metadata: JSON.stringify({ kind: 'deploy', commits: subjects.map((subject) => ({ subject })) }) }])[0]);
const FEED = [
    rowHtml({ kind: 'live', url: 'https://openvibe.live/@alex', thumb, title: 'Alex is live', sub: 'Building a tiny robot arm with a Raspberry Pi and a stack of old servos', action: 'Watch' }, 1, time(1)),
    rowHtml({ kind: 'vod', url: 'https://openvibe.live/vod/1', thumb, title: 'Building a tiny robot arm from old printer parts with servos, a Raspberry Pi and a very long late-night stream archive edition', sub: 'Alex saved a broadcast', badge: '1h 07m', action: 'Watch' }, 2, time(2)),
    // 12-29: a stored card read as a page reads it (public-rows.js): the lines still switched off are left out, and a card
    // whose every line is off is the short card.
    rowHtml(stored(['Calls: screen share (still off)', 'Rooms: polls behind CHAT_POLLS', ...updates]), 3, time(3)),
    rowHtml(stored(['Calls: new relay (still off)']), 5, time(5)),
    rowHtml({ kind: 'rundown', url: 'https://openvibe.live/rundown/e/1', title: 'Alex Decodes the Amazon Job Role Maze', sub: "From Alex's stream", action: 'Read' }, 4, time(4)),
].join('\n');
const PAGE = `<!doctype html><html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/web/chat.css"><link rel="stylesheet" href="/web/chat-shell.css"></head>
<body><main class="oc-main" data-oc-app><section class="oc-room"><ul class="oc-feed" data-oc-global-feed>${FEED}</ul></section></main><script src="/web/chat-shell.js"></script></body></html>`;

const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(PAGE); }
    const f = { '/web/chat-shell.js': 'chat-shell.js', '/web/chat-shell.css': 'chat-shell.css', '/web/chat.css': 'chat.css' }[u.pathname];
    if (f) { res.writeHead(200, { 'content-type': f.endsWith('.js') ? 'text/javascript' : 'text/css' }); return res.end(fs.readFileSync(path.join(WEB, f))); }
    res.writeHead(404); res.end();
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}/`;
    const browser = await b.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-shipped-')) });
    try {
        for (const width of [390, 1280]) {
            const context = await browser.newContext();
            const pg = await b.openPage(browser, context, { width, height: 900 });
            await pg.goto(base, { maxMs: 10000 });
            await b.eventually(async () => assert.ok(await pg.evaluate('!!document.querySelector(".oc-feed.is-grouped")'), 'grouped feed'), { timeout: 8000 });
            const s = await pg.evaluate(`(() => {
                const rect = (el) => { const r = el.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width, h: r.height }; };
                const card = (kind) => document.querySelector('.oc-feed.is-grouped > .oc-ev-row--' + kind + ' > .oc-ev');
                const info = (kind) => {
                    const c = card(kind), body = c.querySelector('.oc-ev-body'), title = c.querySelector('.oc-ev-title'), go = c.querySelector('.oc-ev-go');
                    const cs = getComputedStyle(title), cardStyle = getComputedStyle(c);
                    const contentWidth = c.clientWidth - parseFloat(cardStyle.paddingLeft) - parseFloat(cardStyle.paddingRight);
                    return { card: rect(c), contentWidth, body: rect(body), title: { ...rect(title), text: title.textContent, clamp: cs.webkitLineClamp || cs.getPropertyValue('-webkit-line-clamp'), line: parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.3, scrollH: title.scrollHeight, clientH: title.clientHeight }, go: { ...rect(go), text: go.textContent, scrollW: go.scrollWidth, clientW: go.clientWidth } };
                };
                const pic = (kind) => {
                    const c = card(kind), p = c.querySelector('.oc-ev-pic'), pr = p.getBoundingClientRect();
                    const inside = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { text: el.textContent, l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width, h: r.height, inside: r.left >= pr.left - .5 && r.right <= pr.right + .5 && r.top >= pr.top - .5 && r.bottom <= pr.bottom + .5 && el.scrollWidth <= el.clientWidth + 1 }; };
                    const kick = c.querySelector('.oc-ev-kick'), at = c.querySelector('.oc-ev-at'), cr = c.getBoundingClientRect();
                    const ar = at ? at.getBoundingClientRect() : null;
                    return { pic: { w: pr.width, h: pr.height }, live: inside(p.querySelector('.oc-ev-live')), len: inside(p.querySelector('.oc-ev-len')),
                        kick: kick ? { text: kick.textContent, h: kick.getBoundingClientRect().height, overflow: getComputedStyle(kick).overflow } : null,
                        at: at ? { text: at.textContent, w: ar.width, h: ar.height, r: ar.right, b: ar.bottom, cardR: cr.right, cardB: cr.bottom,
                            inside: ar.left >= cr.left - .5 && ar.right <= cr.right + .5 && ar.top >= cr.top - .5 && ar.bottom <= cr.bottom + .5,
                            whiteSpace: getComputedStyle(at).whiteSpace } : null };
                };
                const dep = card('deploy'), items = [...dep.querySelectorAll('.oc-ev-items li')];
                const short = document.querySelector('.oc-feed.is-grouped > .oc-ev-row--deploy[data-id="5"] > .oc-ev');
                const sr = short.getBoundingClientRect(), sg = short.querySelector('.oc-ev-go').getBoundingClientRect();
                return {
                    overflow: document.documentElement.scrollWidth - innerWidth,
                    live: info('live'), vod: info('vod'), deploy: info('deploy'), rundown: info('rundown'),
                    pic: { live: pic('live'), vod: pic('vod') },
                    short: { list: !!short.querySelector('.oc-ev-items'), title: short.querySelector('.oc-ev-title').textContent, goInside: sg.left >= sr.left - .5 && sg.right <= sr.right + .5, goH: sg.height },
                    deployItems: items.map((li) => ({ text: li.textContent, w: li.getBoundingClientRect().width, sh: li.scrollHeight, ch: li.clientHeight })),
                };
            })()`);
            if (process.env.SHOTS) { const { data } = await pg.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }); fs.writeFileSync(path.join(process.env.SHOTS, `shipped-cards-${width}.png`), Buffer.from(data, 'base64')); }
            assert.ok(s.overflow <= 0, `${width}: no sideways scroll (${s.overflow})`);
            assert.deepStrictEqual(s.deployItems.map((it) => it.text), [...updates.slice(0, 3), 'and 9 more'], `${width}: only what people can use now`);
            assert.ok(!s.short.list && s.short.title === 'Updates shipped' && s.short.goInside, `${width}: every line off is the short card, no empty list`);
            // The phone gives every card body room; the update card's full width lets its list read and its control sit below.
            for (const [kind, minBody] of [['live', 120], ['vod', 120], ['deploy', 230], ['rundown', 190]]) {
                assert.ok(s[kind].body.w >= minBody, `${width}: ${kind} body is readable (${s[kind].body.w})`);
            }
            if (width === 390) {
                // The live card is full-bleed; compare the shipped list to its own available content box.
                assert.ok(Math.abs(s.deploy.body.w - s.deploy.contentWidth) <= 1, `390: shipped body fills its card (${s.deploy.body.w} of ${s.deploy.contentWidth})`);
                assert.ok(s.deploy.go.t > s.deploy.title.b && s.deploy.go.l < s.deploy.body.l + 4, '390: See what shipped sits on its own row under the full-width list');
                assert.ok(s.deployItems.every((it) => it.w >= s.deploy.body.w - 2), '390: update items use the card width');
                assert.ok(s.vod.title.h <= s.vod.title.line * 2 + 2, '390: the saved-broadcast title keeps two lines');
                assert.ok(s.vod.title.text.startsWith('Building a tiny') && s.vod.title.w >= 120, '390: the saved-broadcast title is not cut to a few characters');
                assert.ok(s.deploy.title.w >= 240 && s.deploy.title.text === '12 updates shipped', '390: the shipped title reads across the card');
                assert.ok(s.pic.vod.kick.h <= 34, '390: the saved-broadcast kicker/time badge stays compact and whole');
                assert.strictEqual(s.pic.vod.at.whiteSpace, 'nowrap', '390: the time badge never breaks mid-time');
                assert.ok(s.pic.vod.at.w > 20 && s.pic.vod.at.inside, '390: the time badge is visible and not clipped');
            } else {
                assert.ok(s.deploy.title.w >= 350 && s.vod.title.w >= 300, '1280: desktop titles keep their wide column');
            }
            // Two-line clamp with ellipsis on long titles; no clipped badges anywhere.
            for (const kind of ['live', 'vod', 'deploy', 'rundown']) {
                assert.strictEqual(String(s[kind].title.clamp), '2', `${width}: ${kind} title clamps at two lines`);
                assert.ok(s[kind].title.h <= s[kind].title.line * 2 + 2.5, `${width}: ${kind} title does not grow past two lines (${s[kind].title.h})`);
                assert.ok(s[kind].go.scrollW <= s[kind].go.clientW + 1 && s[kind].go.r <= s[kind].card.r + 1, `${width}: ${kind} action stays whole inside its card`);
            }
            assert.ok(s.vod.title.scrollH > s.vod.title.clientH, `${width}: a too-long saved-broadcast title is clamped with an ellipsis after two lines`);
            for (const kind of ['live', 'vod']) {
                const p = s.pic[kind];
                assert.ok(p.pic.w >= 56 && p.pic.h >= 31, `${width}: ${kind} thumbnail is a real picture`);
                if (kind === 'live') { assert.ok(p.live && p.live.inside, `${width}: LIVE badge sits whole inside the thumbnail`); assert.ok(p.live.w > 20 && p.live.h > 10); }
                if (kind === 'vod') { assert.ok(p.len && p.len.inside, `${width}: duration badge sits whole inside the thumbnail`); assert.ok(p.len.w > 30 && p.len.h > 10); }
                assert.ok(p.at && p.at.inside && p.at.w > 15, `${width}: ${kind} time badge is inside its kicker`);
            }
            await pg.close();
            if (context.dispose) await context.dispose();
        }
        console.log('home-shipped-cards-chrome: shipped and announcement cards readable at 390 and 1280, two-line titles, whole badges');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
