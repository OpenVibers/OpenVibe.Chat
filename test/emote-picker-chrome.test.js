'use strict';
// The network's emote picker in Global's composer (public/web/emote-picker.js), in a real headless Chrome on the real
// page (the shell's own composer markup): the trigger and every choice are a finger wide (44px), a custom emote that
// lives on Media is drawn and really decodes (served here from a fixture: nothing leaves the machine), a pick replaces
// the selected text, Escape gives the focus back to the trigger, a pick into a blank draft lights the composer, an
// exact fit goes in, and a pick into a near-full draft keeps every character the person wrote and says in the picker
// why nothing went in (near-cap-unselected-text). At 390 and 1280, in Paper and Vibe. Skipped (exit 0) without Chrome or with OV_SKIP_BROWSER=1.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const h = require('openvibe-shared/browser-harness');
const shell = require('../server/web/shell');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('emote-picker-chrome: skipped (no Chrome)');
    process.exit(0);
}

const PUBLIC = path.join(__dirname, '..', 'public', 'web');
const SHARED = path.dirname(require.resolve('openvibe-shared/package.json'));
const THEMES = {
    vibe: BUILTIN_THEMES.find((t) => t.id === 'vibe').variables,
    paper: BUILTIN_THEMES.find((t) => t.id === 'paper').variables,
};
const MEDIA = 'https://openvibe.media/emotes/custom-7.png';
const OWN = '/api/emotes/ov/ovWave.svg?v=1';
// The Media emote's bytes: a real 32x32 PNG, built here, so the test proves the picture decodes and not only its src.
const png = (w, h) => {
    const chunk = (type, data) => {
        const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
        const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
        const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td));
        return Buffer.concat([len, td, crc]);
    };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
    const rows = Buffer.alloc((w * 3 + 1) * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) rows.set([200, 40, 120], y * (w * 3 + 1) + 1 + x * 3);
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
};
const MEDIA_PNG = png(32, 32).toString('base64');
// Every https request is answered in the tab: the Media emote from the fixture, anything else refused (inert).
const inert = async (p) => {
    const served = [];
    p.on('Fetch.requestPaused', (e) => {
        if (e.request.url === MEDIA) {
            served.push(e.request.url);
            p.send('Fetch.fulfillRequest', { requestId: e.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'image/png' }], body: MEDIA_PNG }).catch(() => {});
        } else {
            p.send('Fetch.failRequest', { requestId: e.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
        }
    });
    await p.send('Fetch.enable', { patterns: [{ urlPattern: 'https://*' }] });
    return served;
};
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
// The page's own policy (server/web/layout.js), so the picker is proved under the rules it really runs under.
const POLICY = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob: https:; font-src 'self' data:; connect-src 'self'";

const composer = shell.composer({ action: '/send', label: 'Message to everyone', placeholder: 'Message everyone on OpenVibe', max: 500 });
const page = (theme) => [
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>OpenVibe.Chat</title>',
    '<script>try{localStorage.setItem("ov_theme",' + JSON.stringify(JSON.stringify({ id: theme, variables: THEMES[theme] })) + ');}catch(e){}</script>',
    '<script src="/shared/theme-loader.js" defer></script>',
    '<link rel="stylesheet" href="/web/chat.css"><link rel="stylesheet" href="/web/chat-shell.css"></head>',
    '<body class="oc">',
    shell.shell({ rail: shell.rail({ global: true, anon: false }), side: '<nav class="oc-side-nav" aria-label="Global chat"></nav>', sideLabel: 'Global chat', main: '<ol class="oc-feed oc-bubbles" id="oc-feed"></ol>' + composer, mainLabel: 'Global chat' }),
    '<script src="/web/chat-shell.js" defer></script><script src="/web/emote-picker.js" defer></script></body></html>',
].join('');

const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    if (p.startsWith('/web/')) {
        const name = p.slice('/web/'.length);
        const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : '';
        const base = ext ? name.slice(0, name.length - ext.length - 1) : name;
        const file = (ext === 'js' || ext === 'css') && /^[a-z0-9-]+$/.test(base) && path.join(PUBLIC, name);
        if (file && fs.existsSync(file)) {
            res.writeHead(200, { 'content-type': ext === 'css' ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8' });
            return res.end(fs.readFileSync(file));
        }
        res.writeHead(404); return res.end();
    }
    if (p.startsWith('/shared/')) {
        const name = p.slice('/shared/'.length);
        const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : '';
        const base = ext ? name.slice(0, name.length - ext.length - 1) : name;
        const file = ext === 'js' && /^[a-z0-9.-]+$/.test(base) && path.join(SHARED, name);
        if (file && fs.existsSync(file)) { res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' }); return res.end(fs.readFileSync(file)); }
        res.writeHead(404); return res.end();
    }
    if (p.startsWith('/api/emotes/ov/')) {
        res.writeHead(200, { 'content-type': 'image/svg+xml' });
        return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28"><circle cx="14" cy="14" r="12" fill="gold"/></svg>');
    }
    if (p === '/api/emotes/global') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ emotes: [
            { id: 'ov-wave', code: 'ovWave', url: OWN, width: 28, height: 28, title: 'Wave' },
            { id: 'custom-7', code: 'Media', url: MEDIA, width: 32, height: 32 },
        ] }));
    }
    const theme = u.searchParams.get('theme') === 'paper' ? 'paper' : 'vibe';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': POLICY });
    res.end(page(theme));
});

const openPicker = async (p) => {
    await p.evaluate("document.getElementById('oc-emote-btn').click()");
    await wait(400);
};

const GEO = "(() => { const btn = document.getElementById('oc-emote-btn'); const br = btn.getBoundingClientRect(); const panel = document.querySelector('.oc-emote-panel'); const choices = [...document.querySelectorAll('.oc-emote-choice')]; const pr = panel.getBoundingClientRect(); const fr = document.getElementById('oc-compose').getBoundingClientRect(); return { trigger: [Math.round(br.width), Math.round(br.height)], heights: choices.map((c) => Math.round(c.getBoundingClientRect().height)), widths: choices.map((c) => Math.round(c.getBoundingClientRect().width)), srcs: choices.map((c) => { const i = c.querySelector('img'); return i ? i.getAttribute('src') : ''; }), drawn: choices.map((c) => { const i = c.querySelector('img'); return !!(i && i.complete && i.naturalWidth > 0); }), above: pr.bottom <= fr.top + 1, shown: panel.getClientRects().length > 0, onScreen: pr.top >= 0 && pr.bottom <= window.innerHeight && pr.left >= 0 && pr.right <= window.innerWidth, screen: [window.innerWidth, window.innerHeight] }; })()";
// The Send button as drawn: its colours, its transform and its size on the screen (the transform included), and whether
// the page is under a finger (the harness emulates touch below 700 px).
const SEND = "(() => { const s = document.querySelector('.oc-send'); const cs = getComputedStyle(s); const r = s.getBoundingClientRect(); return { empty: document.getElementById('oc-compose').classList.contains('is-empty'), bg: cs.backgroundColor, color: cs.color, tr: cs.transform, size: [r.width, r.height], coarse: matchMedia('(pointer: coarse)').matches, value: document.getElementById('oc-input').value }; })()";

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-chat-emote-'));
    const browser = await h.launch({ tmpDir: tmp });
    const base = 'http://127.0.0.1:' + server.address().port;
    const grounds = {};
    try {
        const context = await browser.newContext();
        for (const width of [390, 1280]) {
            const p = await h.openPage(browser, context, { width, height: width < 700 ? 844 : 900 });
            const served = await inert(p);
            for (const theme of ['vibe', 'paper']) {
                const where = width + ' ' + theme;
                await p.goto(base + '/?theme=' + theme, { maxMs: 15000 });
                grounds[theme] = await p.evaluate("getComputedStyle(document.body).backgroundColor");

                await openPicker(p);
                // The custom emote on Media really decodes (its natural size is the fixture's), not just its src.
                const decoded = await p.evaluate("(async () => { const i = document.querySelectorAll('.oc-emote-choice img')[1]; try { await i.decode(); } catch (e) { return { error: String(e && e.message || e) }; } return { size: [i.naturalWidth, i.naturalHeight] }; })()");
                assert.deepStrictEqual(decoded, { size: [32, 32] }, where + ': the Media emote decodes: ' + JSON.stringify(decoded));
                assert.ok(served.includes(MEDIA), where + ': the Media emote came from the fixture');
                const geo = await p.evaluate(GEO);
                assert.ok(geo.shown, where + ': the picker is open');
                assert.ok(geo.trigger[0] >= 44 && geo.trigger[1] >= 44, where + ': the trigger is a finger wide: ' + geo.trigger.join('x'));
                assert.deepStrictEqual(geo.srcs, [OWN, MEDIA], where + ': both emotes are drawn, the Media one too');
                assert.strictEqual(geo.drawn[0], true, where + ": the network's own emote is really drawn");
                assert.strictEqual(geo.drawn[1], true, where + ': the Media emote is really drawn');
                assert.ok(geo.heights.every((x) => x >= 44), where + ': every choice is a finger tall: ' + geo.heights.join(','));
                assert.ok(geo.widths.every((x) => x >= 44), where + ': every choice is a finger wide: ' + geo.widths.join(','));
                assert.ok(geo.above, where + ': the picker is above the composer');
                assert.ok(geo.onScreen, where + ': the picker is on the screen ' + JSON.stringify(geo.screen));

                // A selection is replaced by the emote.
                await p.evaluate("(() => { const i = document.getElementById('oc-input'); i.focus(); i.value = 'hello world'; i.setSelectionRange(6, 11); })()");
                await p.evaluate("document.querySelector('.oc-emote-choice').click()");
                assert.strictEqual(await p.evaluate("document.getElementById('oc-input').value"), 'hello ovWave', where + ': the selected text is replaced by the code');

                // A pick into a blank draft lights Send (the composer listens for the box's input event).
                await p.evaluate("(() => { const i = document.getElementById('oc-input'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); })()");
                const grey = await p.evaluate(SEND);
                assert.strictEqual(grey.empty, true, where + ': an empty draft leaves Send grey');
                await openPicker(p);
                await p.evaluate("document.querySelector('.oc-emote-choice').click()");
                await wait(400);   // the Send button moves over a fifth of a second
                const lit = await p.evaluate(SEND);
                assert.strictEqual(lit.value, 'ovWave', where + ': the code is in the box');
                assert.strictEqual(lit.empty, false, where + ': a pick lights Send');
                // send-follows-draft: Send changes colour with the draft at every width. Under a finger it keeps its 44 px
                // empty and filled (chat.css: no scale(.9) on a coarse pointer, as the shared box's Send); with a mouse
                // the empty Send is still drawn a little smaller.
                assert.strictEqual(grey.coarse, width < 700, where + ': the harness emulates touch below 700 px');
                assert.notStrictEqual(lit.bg, grey.bg, where + ': send-follows-draft: the Send fill follows the draft: ' + grey.bg + ' then ' + lit.bg);
                assert.notStrictEqual(lit.color, grey.color, where + ': send-follows-draft: the Send ink follows the draft: ' + grey.color + ' then ' + lit.color);
                if (grey.coarse) {
                    for (const [state, s] of [['empty', grey], ['filled', lit]]) {
                        assert.ok(s.size[0] >= 44 && s.size[1] >= 44, where + ': send-follows-draft: the ' + state + ' Send stays a finger wide: ' + s.size.join('x') + ' ' + s.tr);
                    }
                } else {
                    assert.notStrictEqual(lit.tr, grey.tr, where + ': send-follows-draft: with a mouse the Send scale follows the draft: ' + grey.tr + ' then ' + lit.tr);
                }

                // near-cap-unselected-text: the box allows 500 characters and a near-full draft (496, the caret inside it)
                // has no room for a six-character emote. Every character the person wrote stays, the picker stays open
                // and says why, on the screen.
                const NEAR = "'a'.repeat(300) + 'TAIL'.repeat(49)";
                await p.evaluate("(() => { const i = document.getElementById('oc-input'); i.value = " + NEAR + "; i.focus(); i.setSelectionRange(300, 300); i.dispatchEvent(new Event('input', { bubbles: true })); })()");
                await openPicker(p);
                await p.evaluate("document.querySelector('.oc-emote-choice').click()");
                const near = await p.evaluate("(() => { const v = document.getElementById('oc-input').value; const panel = document.querySelector('.oc-emote-panel'); const s = panel && panel.querySelector('[role=status]'); const r = s && s.getBoundingClientRect(); return { kept: v === " + NEAR + ", len: v.length, tail: v.slice(-8), open: !!panel, says: s ? s.textContent : '', seen: !!(r && r.height > 0 && r.top >= 0 && r.bottom <= window.innerHeight) }; })()");
                assert.strictEqual(near.kept, true, where + ': near-cap-unselected-text: the draft keeps every character: ' + near.len + ' ' + near.tail);
                assert.strictEqual(near.open, true, where + ': the picker stays open to say why');
                assert.strictEqual(near.says, 'No room for ovWave: it takes 6 characters and the message has 4 left.', where + ': the refusal is said');
                assert.strictEqual(near.seen, true, where + ': the refusal is on the screen');
                await p.evaluate("document.getElementById('oc-emote-btn').click()");   // closes it

                // An exact fit goes in whole: 494 characters and the six-character emote make the box's 500.
                await p.evaluate("(() => { const i = document.getElementById('oc-input'); i.value = 'a'.repeat(250) + 'b'.repeat(244); i.focus(); i.setSelectionRange(250, 250); i.dispatchEvent(new Event('input', { bubbles: true })); })()");
                await openPicker(p);
                await p.evaluate("document.querySelector('.oc-emote-choice').click()");
                const exact = await p.evaluate("(() => { const v = document.getElementById('oc-input').value; return { ok: v === 'a'.repeat(250) + 'ovWave' + 'b'.repeat(244), len: v.length, open: !!document.querySelector('.oc-emote-panel') }; })()");
                assert.strictEqual(exact.ok, true, where + ': an exact fit goes in whole: ' + exact.len);
                assert.strictEqual(exact.open, false, where + ': and the picker closes');

                // Escape closes the picker and gives the focus back to the button that opened it.
                await openPicker(p);
                await p.evaluate("document.querySelector('.oc-emote-choice').focus()");
                await p.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
                const esc = await p.evaluate("(() => ({ panel: !!document.querySelector('.oc-emote-panel'), focus: document.activeElement ? document.activeElement.id : '' }))()");
                assert.strictEqual(esc.panel, false, where + ': Escape closes the picker');
                assert.strictEqual(esc.focus, 'oc-emote-btn', where + ': the focus goes back to the button');

                // Escape while the caret is in the box leaves the caret there.
                await openPicker(p);
                await p.evaluate("document.getElementById('oc-input').focus()");
                await p.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
                const caret = await p.evaluate("(() => ({ panel: !!document.querySelector('.oc-emote-panel'), focus: document.activeElement ? document.activeElement.id : '' }))()");
                assert.strictEqual(caret.panel, false, where + ': Escape closes the picker');
                assert.strictEqual(caret.focus, 'oc-input', where + ': the caret stays in the box');
            }
        }
        assert.notStrictEqual(grounds.vibe, grounds.paper, 'Paper and Vibe are different looks');
        console.log('emote-picker-chrome: a finger-wide trigger and choices, the Media emote decoded, the selection replaced, Send lit, a near-full draft kept whole and the refusal said, an exact fit in, Escape back to the button');
    } finally {
        await browser.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
