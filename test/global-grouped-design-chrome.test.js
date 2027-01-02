'use strict';
/**
 * Global chat's grouped feed (12-18, the owner's phone shots: "avatars … not showing", the channel names "waste hella
 * space and not intuitive", "move badges like Twitch and kick etc to the right", the announcement cards "improve layout"):
 * - a person's mark is their picture: the line's own (data-av) first, else Network's /avatar/<data-handle> (names link
 *   to /u/<subject> now, so the old /@name match never found a handle and every mark was a letter);
 * - where the talk is shows once, as a divider where it moves to another stream (or back to Global), not on every name;
 * - a relayed line's platform badge sits at the end of the name line;
 * - an announcement's time joins its card's kicker and the card keeps Watch on its own row's right at phone width.
 *   node test/global-grouped-design-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');
const b = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) { console.log('global-grouped-design-chrome: skipped (no Chrome)'); process.exit(0); }

const WEB = path.join(__dirname, '..', 'public', 'web');
const SUBJ = 'usr_01KKCNDTNGJF6J0A5T9F902Z8A', MATICUS = 'usr_01KKCNDTNGJF6J0A5T9F902Z8B';
const row = (id, at, name, handle, where, text, extra = '', subject = handle === 'Maticus' ? MATICUS : SUBJ) => `<li class="oc-msg" data-id="${id}"${where ? ` data-stream="${where.id}"` : ''}${extra}><time class="oc-time" datetime="${at}">x</time> <a class="oc-name" href="https://openvibe.live/u/${subject}" data-subject="${subject}" data-handle="${handle}"><span class="oc-name-text">${name}</span></a>${where ? ` <a class="oc-where${where.live ? ' is-live' : ''}" href="#"><span class="oc-where-ic"></span><b class="oc-where-n">${where.n}</b><span class="oc-where-t">${where.t}</span></a>` : ''} <span class="oc-text">${text}</span></li>`;
const relay = (id, at, where) => `<li class="oc-msg" data-id="${id}" data-stream="${where.id}" data-author-relay="twitch:p00p"><time class="oc-time" datetime="${at}">x</time> <button type="button" class="oc-name oc-anon oc-relay-name" data-relay-platform="twitch" data-relay-name="P00P"><span class="oc-plat" title="From Twitch">Twitch</span>P00P</button> <a class="oc-where is-live" href="#"><span class="oc-where-ic"></span><b class="oc-where-n">${where.n}</b><span class="oc-where-t">${where.t}</span></a> <span class="oc-text">isopropyl?</span></li>`;
const ev = (id, at) => `<li class="oc-msg oc-ev-row oc-ev-row--live" data-id="${id}"><span class="oc-ev-mark"></span><span class="oc-ev-from">OpenVibe<span class="oc-ev-dot">.</span><span class="oc-ev-tld">Live</span></span> <time class="oc-time" datetime="${at}">09:12</time> <a class="oc-ev oc-ev--live" href="#"><span class="oc-ev-pic"><img alt="" width="128" height="72" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></span><span class="oc-ev-body"><span class="oc-ev-kick">Live now</span><span class="oc-ev-title">Alex is live</span><span class="oc-ev-sub">Overhead</span></span><span class="oc-ev-go">Watch</span></a></li>`;
const T = (m) => `2026-12-18T09:${String(m).padStart(2, '0')}:00.000Z`;
const ALEX = { id: 81, n: 'Alex', t: 'Overhead', live: true }, MAT = { id: 92, n: 'Maticus', t: 'ShrimpQuest' };
const FEED = [
    row(1, T(1), 'Maticus', 'Maticus', ALEX, 'BABY??!', ' data-av="https://openvibe.media/o/med_01M6SV8E153JZRS9AJHBGS6XYT?w=80&amp;fmt=webp"'),
    row(2, T(2), 'GraveGateKeeper', 'GraveGateKeeper', ALEX, 'No, my other brother did'),
    row(3, T(3), 'GraveGateKeeper', 'GraveGateKeeper', ALEX, 'it a baby girl'),
    ev(4, T(4)),
    row(5, T(5), 'Maticus', 'Maticus', MAT, 'are we there yet?'),
    relay(6, T(6), ALEX),
    row(7, T(7), 'Maticus', 'Maticus', null, 'back in Global'),
].join('\n');
const PAGE = `<!doctype html><html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/web/chat.css"><link rel="stylesheet" href="/web/chat-shell.css"></head>
<body><div data-oc-app class="oc-app"><main class="oc-col-main"><ul class="oc-feed">${FEED}</ul></main></div><script src="/web/chat-shell.js"></script></body></html>`;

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
    const browser = await b.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-grouped-')) });
    try {
        for (const width of [390, 1280]) {
            const context = await browser.newContext();
            const pg = await b.openPage(browser, context, { width, height: 900 });
            await pg.goto(base, { maxMs: 10000 });
            await b.eventually(async () => assert.ok(await pg.evaluate('!!document.querySelector(".oc-feed.is-grouped")'), 'grouped'), { timeout: 8000 });
            const s = await pg.evaluate(`(() => {
                const feed = document.querySelector('.oc-feed');
                const kids = [...feed.children].map((li) => li.className.includes('oc-where-div') ? 'div:' + [...li.querySelectorAll('.oc-where-n, .oc-where-t, .oc-where--global')].map((x) => x.textContent.trim()).join(' ') : li.className.includes('oc-day') ? 'day' : (li.className.includes('is-first') ? 'first:' : 'cont:') + li.dataset.id);
                const av = (id) => (document.querySelector('.oc-msg[data-id="' + id + '"]').style.getPropertyValue('--av-img') || '');
                const r6 = document.querySelector('.oc-msg[data-id="6"]');
                const plat = r6.querySelector(':scope > .oc-plat.is-end');
                const go = document.querySelector('.oc-ev-go').getBoundingClientRect(), title = document.querySelector('.oc-ev-title').getBoundingClientRect();
                const whereShown = [...document.querySelectorAll('.oc-feed > .oc-msg > .oc-where')].filter((w) => getComputedStyle(w).display !== 'none').length;
                return { kids, av1: av(1), av2: av(2), plat: !!plat, platInName: !!r6.querySelector('.oc-name .oc-plat'), platRight: plat ? plat.getBoundingClientRect().right > r6.getBoundingClientRect().right - 60 : false,
                    evAt: (document.querySelector('.oc-ev-at') || {}).textContent || '', evHead: getComputedStyle(document.querySelector('.oc-ev-row > .oc-ev-from')).display,
                    goBeside: Math.abs((go.top + go.bottom) / 2 - (title.top + title.bottom) / 2) < 40 && go.left > title.left, whereShown,
                    overflow: document.documentElement.scrollWidth - innerWidth };
            })()`);
            if (process.env.SHOTS) { const { data } = await pg.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }); fs.writeFileSync(path.join(process.env.SHOTS, `global-grouped-${width}.png`), Buffer.from(data, 'base64')); }
            assert.deepStrictEqual(s.kids, ['day', 'div:Alex Overhead', 'first:1', 'first:2', 'cont:3', 'first:4', 'div:Maticus ShrimpQuest', 'first:5', 'div:Alex Overhead', 'first:6', 'div:Global chat', 'first:7'], `${width}: one divider where the talk moves, none on every name (${JSON.stringify(s.kids)})`);
            assert.ok(s.av1.includes('openvibe.media/o/med_01M6SV8E153JZRS9AJHBGS6XYT'), `${width}: the line's own picture is the mark (${s.av1})`);
            assert.ok(s.av2.includes('openvibe.network/avatar/u/usr_01KKCNDTNGJF6J0A5T9F902Z8A'), `${width}: else Network's avatar by the person's subject (${s.av2})`);
            assert.strictEqual(s.whereShown, 0, `${width}: no where chip beside a name`);
            assert.ok(s.plat && !s.platInName && s.platRight, `${width}: the Twitch badge sits at the end of the name line (${JSON.stringify(s)})`);
            assert.strictEqual(s.evAt, '09:12', `${width}: the announcement's time is in its kicker`);
            assert.strictEqual(s.evHead, 'none', `${width}: no "OpenVibe.Live 09:12" line above the card`);
            assert.ok(s.goBeside, `${width}: Watch stays beside the title, not on a row of its own`);
            assert.ok(s.overflow <= 0, `${width}: no sideways scroll (${s.overflow})`);
            await (context.close ? context.close() : Promise.resolve()).catch(() => {});
        }
        console.log('global-grouped-design-chrome: pictures as marks, one divider per move, platform badge at the end, compact announcements');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
