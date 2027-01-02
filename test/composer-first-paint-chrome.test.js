'use strict';
// The message box does not jump at first paint. Chat's pages draw a plain box (server/web/shell.js composer) that the
// shared box (OpenVibeComposer.mount, public/web/composer.js) takes the place of once its script runs. Before:
// - ov-composer.css came only with the script, so a slow sheet showed the mounted box without its look: 157 px tall
//   instead of 54, and Vibe's box grew by 40 px when the look arrived;
// - the server's box was 52.4 px (56 px in Global at 1280), the mounted one 54 px, so the feed moved when it mounted.
// Now server/web/layout.js links ov-composer.css (id ovc-styles, which the script then reuses) on every page with a box
// or the kit, and chat.css gives the server's box the mounted box's height. Real Chrome against Chat's real pages:
// Global, a room and a stream's chat at 390 px (touch, dark) and 1280 px (pointer, light), plus Vibe (the kit).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const b = require('openvibe-shared/browser-harness');
const { ids } = require('openvibe-contracts');
const { boot } = require('./helpers');
const fast = require('./helpers/browser');
if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) { console.log('composer-first-paint-chrome: skipped (no Chrome)'); process.exit(0); }

// Every frame from the first one: the box's height, whether it is the mounted one, and how far it reaches past the box
// around it (the dock).
const RECORD = `(() => { window.__ovcFrames = []; const t0 = performance.now();
  const tick = () => { const f = document.getElementById('oc-compose') || document.querySelector('.ovt-composer');
    if (f && f.isConnected) { const r = f.getBoundingClientRect(), p = f.parentElement.getBoundingClientRect();
      if (r.height) window.__ovcFrames.push({ h: Math.round(r.height * 10) / 10, mounted: f.matches('.ovt-composer'),
        spill: Math.round(Math.max(r.right - p.right, p.left - r.left, r.bottom - p.bottom, p.top - r.top)) }); }
    if (performance.now() - t0 < 8000) requestAnimationFrame(tick); };
  requestAnimationFrame(tick); })();`;
const MEASURE = `(() => { const f = document.getElementById('oc-compose'); if (!f) return null;
  const mounted = f.matches('.ovt-composer'), box = mounted ? f : f.querySelector('.oc-compose-box');
  const r = box.getBoundingClientRect(), dock = f.parentElement.getBoundingClientRect();
  const targets = [...f.querySelectorAll(mounted ? '.ovt-c-tools > .ovt-btn, .ovt-send' : '.oc-compose-add, .oc-compose-emote, .oc-send')]
    .map((e) => e.getBoundingClientRect()).filter((q) => q.width && q.height);
  const links = [...document.querySelectorAll('link#ovc-styles')];
  return { mounted, top: Math.round(r.top * 10) / 10, h: Math.round(r.height * 10) / 10, dockH: Math.round(dock.height * 10) / 10,
    spill: Math.round(Math.max(r.right - dock.right, dock.left - r.left, r.bottom - dock.bottom, dock.top - r.top)),
    small: targets.filter((q) => q.width < 43.5 || q.height < 43.5).map((q) => Math.round(q.width) + 'x' + Math.round(q.height)),
    links: links.length, inHead: links.every((l) => l.parentNode === document.head), sheet: links.every((l) => !!l.sheet),
    wide: document.documentElement.scrollWidth > innerWidth }; })()`;

// Holds every request matching the pattern until release() (CDP Fetch): the slow network the box must survive.
async function hold(p, pattern) {
    const held = [];
    await p.send('Network.setCacheDisabled', { cacheDisabled: true }); // a cached copy would not wait
    let open = false;
    p.on('Fetch.requestPaused', ({ requestId }) => { if (open) p.send('Fetch.continueRequest', { requestId }).catch(() => {}); else held.push(requestId); });
    await p.send('Fetch.enable', { patterns: [{ urlPattern: pattern }] });
    return {
        count: () => held.length,
        release: async () => { open = true; await Promise.all(held.splice(0).map((requestId) => p.send('Fetch.continueRequest', { requestId }).catch(() => {}))); },
    };
}

(async () => {
    const port = await fast.freePort();
    // One Chrome per cell (a second tab in the same window gets no animation frames), started while the server boots;
    // the shared files' minified copies are kept between runs (test-only cache).
    const launched = [0, 1].map(() => b.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-first-paint-')) }));
    launched.forEach((l) => l.catch(() => {}));
    fast.cacheSharedMinify();
    const h = await boot({ env: { PORT: String(port), ALLOWED_ORIGINS: `http://127.0.0.1:${port}` } });
    try {
        const rooms = require('../server/rooms/rooms');
        const alice = h.addUser('alice', { subject: ids.newId('user') });
        const bob = h.addUser('bob', { subject: ids.newId('user') });
        for (const u of [alice, bob]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
        try { await rooms.create(alice, { name: 'First Paint', slug: 'first-paint', topic: 'The box stays put' }); } catch (e) { if (e.code !== 'rooms.taken') throw e; }
        try { await rooms.join(await rooms.bySlug('first-paint'), bob); } catch (e) { if (!/already|member/i.test(String(e.code || e.message))) throw e; }

        // The served page: one ovc-styles link in the head where there is a box or the kit, none where there is neither.
        const html = async (url, token) => (await fetch(h.base + url, { headers: token ? { cookie: `ov_token=${token}` } : {} })).text();
        const head = (t) => t.slice(0, t.indexOf('</head>'));
        const assets = new Set();
        for (const url of ['/', '/r/first-paint', '/channel/alice', '/vibe']) {
            const t = await html(url, bob.token);
            for (const m of t.matchAll(/(?:href|src)="(\/[^"/][^"]*\.(?:css|js)(?:\?[^"]*)?)"/g)) assets.add(m[1]);
            const tags = head(t).match(/<link id="ovc-styles" rel="stylesheet" href="[^"]*ov-composer\.css(\?v=[0-9a-f]+)?">/g) || [];
            assert.strictEqual(tags.length, 1, `${url}: ov-composer.css is linked once in the head as ovc-styles`);
        }
        // Every file the pages load, asked for once first: a cold server minifies each on its first request, and on a busy
        // machine that held the page's own requests (the box's script among them) for seconds.
        await Promise.all([...assets].map((u) => fetch(h.base + u).then((r) => r.arrayBuffer()).catch(() => null)));
        const signedOut = await html('/r/first-paint');
        assert.ok(!signedOut.includes('id="oc-compose"') && !signedOut.includes('ovc-styles'), 'a room read signed out has no box and no box look');

        const browsers = await Promise.all(launched);
        const cells = [{ width: 390, height: 844, scheme: 'dark' }, { width: 1280, height: 850, scheme: 'light' }];
        const report = [];
        // A page signed in as bob, with the requests matching `pattern` held, loading (not awaited: a held script keeps it
        // loading) until the first of them is asked for.
        const open = async (url, { width, height, scheme, browser }, pattern, record) => {
            const p = await b.openPage(browser, { id: undefined }, { width, height, block: ['*://openvibe.network/*'] });
            await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
            await p.send('Network.setCookie', { name: 'ov_token', value: bob.token, url: h.base + '/', path: '/' });
            if (record) await p.send('Page.addScriptToEvaluateOnNewDocument', { source: RECORD });
            const held = await hold(p, pattern);
            p.goto(h.base + url, { maxMs: 30000 }).catch(() => {});
            await b.eventually(async () => assert.ok(held.count() >= 1, `${url}: ${pattern} was asked for`), { timeout: 30000 }).catch(async (e) => {
                const seen = await p.evaluate('JSON.stringify({ box: !!document.getElementById("oc-compose"), ready: document.readyState, title: document.title, scripts: [...document.scripts].map((x) => x.src.replace(/^.*\\//, "")).filter(Boolean).slice(-12) })').catch((x) => String(x));
                throw new Error(`${e.message}: ${JSON.stringify(p.state.doc)} ${seen}`);
            });
            return { p, held };
        };
        const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
        const READY = `!!(window.OpenVibeComposer && document.getElementById('ovc-styles') && document.getElementById('ovc-styles').sheet
            && (!document.getElementById('oc-compose') || document.getElementById('oc-compose').matches('.ovt-composer')))`;
        // The two cells run side by side, each in its own tab.
        await Promise.all(cells.map(async (c, i) => {
            const cell = { ...c, browser: browsers[i] };
            const mountedHeight = {};
            const { width, scheme } = cell;
            for (const url of ['/', '/r/first-paint', '/channel/alice']) {
                const where = `${url} at ${width} px (${scheme})`;
                // 1. The box's script is slow: the server's box is what shows, and it is the mounted box's height.
                const { p, held: script } = await open(url, cell, '*ov-composer.js*', false);
                let drawn;
                await b.eventually(async () => { drawn = await p.evaluate(MEASURE); assert.ok(drawn && !drawn.mounted, `${where}: the server's box shows while the script is on its way`); }, { timeout: 20000 });
                await wait(300);
                drawn = await p.evaluate(MEASURE);
                assert.deepStrictEqual({ links: drawn.links, inHead: drawn.inHead, sheet: drawn.sheet }, { links: 1, inHead: true, sheet: true }, `${where}: the box's look is there before its script`);
                if (width < 700) assert.deepStrictEqual(drawn.small, [], `${where}: every button of the server's box is 44 px under a finger`);
                await script.release();
                let mounted;
                await b.eventually(async () => { mounted = await p.evaluate(MEASURE); assert.ok(mounted && mounted.mounted, `${where}: the shared box mounted`); }, { timeout: 20000 });
                await wait(300);
                mounted = await p.evaluate(MEASURE);
                assert.strictEqual(mounted.links, 1, `${where}: the script used the page's link and added no second one`);
                assert.ok(Math.abs(drawn.h - mounted.h) <= 1, `${where}: the server's box is the mounted box's height (${drawn.h} vs ${mounted.h} px)`);
                assert.ok(Math.abs(drawn.top - mounted.top) <= 1 && Math.abs(drawn.dockH - mounted.dockH) <= 1,
                    `${where}: nothing moves when it mounts (top ${drawn.top} → ${mounted.top}, dock ${drawn.dockH} → ${mounted.dockH})`);
                assert.ok(drawn.spill <= 1 && mounted.spill <= 1, `${where}: the box stays inside its dock (${drawn.spill}, ${mounted.spill} px past it)`);
                assert.ok(!drawn.wide && !mounted.wide, `${where}: no sideways scroll`);
                await p.close();
                mountedHeight[url] = mounted.h;
                report.push(`${url} ${width}: ${drawn.h}→${mounted.h} px`);
            }
            // 2. The shared box never comes (its script fails): the server's box stays, the same height, and on a phone its
            // empty Send (chat-shell.js marks it is-empty) is still 44 px under a finger.
            if (width < 700) {
                const p = await b.openPage(cell.browser, { id: undefined }, { width, height: cell.height, block: ['*://openvibe.network/*', '*ov-composer.js*'] });
                await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
                await p.send('Network.setCookie', { name: 'ov_token', value: bob.token, url: h.base + '/', path: '/' });
                p.goto(h.base + '/r/first-paint', { maxMs: 30000 }).catch(() => {});
                const where = `/r/first-paint at ${width} px without the shared box`;
                await b.eventually(async () => assert.ok(await p.evaluate(`!!document.querySelector('#oc-compose.is-empty:not(.ovt-composer)')`), `${where}: the page marked the empty box`), { timeout: 20000 });
                await wait(300);
                const alone = await p.evaluate(MEASURE);
                assert.deepStrictEqual(alone.small, [], `${where}: every button is 44 px under a finger`);
                assert.ok(Math.abs(alone.h - mountedHeight['/r/first-paint']) <= 1, `${where}: it is the shared box's height (${alone.h} vs ${mountedHeight['/r/first-paint']} px)`);
                await p.close();
            }
            // 3. The box's look is slow, in a room and on Vibe (the kit's box, which ov-thread.js mounts): no frame shows the
            // box without its look, so from the first frame to the last it keeps one height and stays inside its dock.
            for (const url of ['/r/first-paint', '/vibe']) {
                const where = `${url} at ${width} px (${scheme})`;
                const { p: q, held: look } = await open(url, cell, '*ov-composer.css*', true);
                await wait(600);
                await look.release();
                await b.eventually(async () => assert.ok(await q.evaluate(READY), `${where}: the box's script ran with its look`), { timeout: 20000 });
                await wait(300);
                const frames = await q.evaluate('window.__ovcFrames || []');
                assert.ok(frames.length > 0, `${where}: frames were recorded`);
                const last = frames[frames.length - 1].h;
                const off = frames.filter((fr) => Math.abs(fr.h - last) > 1 || fr.spill > 1);
                assert.deepStrictEqual(off.slice(0, 3), [], `${where}: every frame shows the box at its ${last} px, inside its dock (${off.length} of ${frames.length} frames did not)`);
                await q.close();
                report.push(`${url} ${width}, look held: ${last} px in ${frames.length} frames`);
            }
        }));
        console.log(`composer-first-paint-chrome: the box keeps its height from the first frame (${report.join('; ')})`);
    } finally {
        await Promise.all(launched.map((l) => l.then((x) => x.close()).catch(() => {})));
        await h.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
