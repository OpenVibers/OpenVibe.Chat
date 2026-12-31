'use strict';
/**
 * The line that names a room above its messages on /logs, in a real Chrome at 390 and 320 px (12-31, seen on the live page:
 * a long room name squeezed the badge to "R" over "S" and broke the site's name to "RobotStreame" and "r"):
 *   one line; the badge and "on RobotStreamer" whole; the name shortened with its link still 44 px tall to a finger;
 *   a short name and a room without a platform as before.
 *   node test/logs-room-line-phone-chrome.test.js
 */
const assert = require('assert');
const h = require('openvibe-shared/browser-harness');
const look = require('../server/archive/look');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('logs-room-line-phone-chrome: skipped (no Chrome)'); process.exit(0); }

const line = (p) => `<li class="ov-logs-in">${look.placeHtml(p)}</li>`;
const page = `<!doctype html><meta name="viewport" content="width=device-width"><style>body{margin:0;padding:0 16px;font:16px/1.5 sans-serif;--dim:#888}${look.CSS || ''}${look.START_CSS}</style>
<div class="ov-logs ov-logs-start"><ul class="ov-logs-list">${line({ platform: 'rs', href: '/logs/a', name: 'Merry Christmas and a Happy New Year to every robot and every person here', key: 'a' })}
${line({ platform: 'kick', href: '/logs/b', name: 'Short', key: 'b' })}${line({ platform: null, href: null, name: 'A public room', key: 'c' })}</ul></div>`;

(async () => {
    const browser = await h.launch({});
    try {
        for (const width of [390, 320]) {
            const p = await h.openPage(browser, await browser.newContext(), { width, height: 700 });
            await p.goto('data:text/html;charset=utf-8,' + encodeURIComponent(page));
            const seen = await p.evaluate(`[...document.querySelectorAll('.ov-logs-in')].map((li) => { const box = (e) => e && e.getBoundingClientRect(), one = (e) => { const r = document.createRange(); r.selectNodeContents(e); return new Set([...r.getClientRects()].map((x) => Math.round(x.top))).size; };
                const a = li.querySelector('a'), badge = li.querySelector('.ov-logs-plat'), on = li.querySelector('small'), name = (a || li).querySelector('span:not([class])');
                return { height: Math.round(box(li).height), badge: badge && one(badge), on: on && [one(on), on.scrollWidth <= on.clientWidth + 1, box(on).right <= innerWidth], name: one(name), cut: name.scrollWidth > name.clientWidth,
                    tap: a && (() => { const r = box(a), hit = (y) => a.contains(document.elementFromPoint(r.left + r.width / 2, y)); let n = 0; for (let y = r.top - 24; y < r.bottom + 24; y++) n += hit(y); return n; })() }; })`);
            const [long, short, plain] = seen, L = `${width}px ${JSON.stringify(seen)}`;
            assert.deepStrictEqual([long.badge, long.on, long.name, long.cut], [1, [1, true, true], 1, true], `the badge and the site whole, the name shortened: ${L}`);
            assert.deepStrictEqual([short.badge, short.on, short.name, short.cut], [1, [1, true, true], 1, false], `a short name stands whole: ${L}`);
            assert.ok(plain.name === 1 && !plain.cut && long.height === short.height, `one line each: ${L}`);
            assert.ok(long.tap >= 40, `the link keeps its place to tap: ${L}`);
            assert.ok(await p.evaluate('document.documentElement.scrollWidth <= innerWidth'), `no sideways scroll at ${width}px`);
        }
        console.log('logs-room-line-phone-chrome: ok');
    } finally { await browser.close(); }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
