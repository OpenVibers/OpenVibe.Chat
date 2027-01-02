'use strict';
// M4-1220-A: public Global does not load chat-shell.css, while the
// embedded application does. Run both real header shapes and actual layout
// stylesheet selection without a server session, account, or messages.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const b = require('openvibe-shared/browser-harness');
// "Show chat in my language" (server/chat/reader-translate.js) is off by default; turned on here, so its button in both
// headers is measured and reached like the others (chat.js reveals it when the browser speaks one of its languages).
process.env.CHAT_READER_TRANSLATION = '1';
if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) {
    console.log('chat-polish-targets-chrome: skipped (no Chrome)');
    process.exit(0);
}
const { renderPage } = require('../server/web/layout');
const { insightBlock } = require('../server/web/insight-block');
const { globalTitle, globalToolbar, globalNavigation, langButton } = require('../server/web/global-toolbar');
const globalRooms = require('../server/web/global-room-feed');
const shellView = require('../server/web/shell');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const publicDir = path.join(__dirname, '..', 'public', 'web');
const sharedDir = path.dirname(require.resolve('openvibe-shared/package.json'));
const insight = { state: 'ready', overview: { text: 'Fixture summary on openvibe.chat & 2 < 3' }, timeline: [] };
// pages.js owns the guest header inline. Take its exact template with the real
// overview renderer, rather than inventing button markup.
const pages = fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'pages.js'), 'utf8');
// The header grows (#1194: its own class, a live badge in the h2, the room filters after the overview; #989: the
// title from globalTitle()): match its shape, not its exact words, and fill each slot the way pages.js does.
const guestTemplate = pages.match(/<div class="oc-room-title[^"]*"><h2 id="oc-h">(?:Global chat|\$\{globalTitle\(\)\})[\s\S]*?<\/h2>[^\n]*?\$\{insightHtml\}(?:\$\{filters\})?<\/div>/);
assert.ok(guestTemplate, 'public Global header source');
const guest = guestTemplate[0].replace('$' + '{globalTitle()}', () => globalTitle())
    .replace('$' + '{langButton()}', () => langButton())
    .replace('$' + '{insightHtml}', () => insightBlock(insight))
    .replace('$' + '{filters}', () => (globalRooms.mark ? globalRooms.filterHtml() : ''))
    .replace('$' + '{langButton()}', () => langButton())
assert.ok(!/\$\{/.test(guest), 'every slot of the public Global header is filled');
assert.ok(guest.includes('id="oc-lang"'), 'the public Global header has the my-language button when the switch is on');
const keys = ['#oc-find', '#oc-lang', '#oc-here', '.oc-insight summary'];
const keyEvent = async (page, key, code) => {
    await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code: key, windowsVirtualKeyCode: code });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: code });
};

(async () => {
    let chrome;
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        const asset = /^\/(web|shared)\/([\w.-]+\.css)$/.exec(u.pathname);
        if (asset) {
            const root = asset[1] === 'web' ? publicDir : sharedDir;
            try { res.writeHead(200, { 'Content-Type': 'text/css' }); return res.end(fs.readFileSync(path.join(root, asset[2]))); }
            catch { return res.end(''); }
        }
        if (!['/guest', '/embed'].includes(u.pathname)) { res.writeHead(404); return res.end(); }
        const shell = u.pathname === '/embed';
        const theme = BUILTIN_THEMES.find(t => t.slug === u.searchParams.get('theme'));
        const vars = Object.entries(theme.variables).map(([k, v]) => k + ':' + v).join(';');
        const body = shell ? shellView.shell({ rail: shellView.rail({ global: true, anon: true }), panel: 'main',
            side: globalNavigation(), sideLabel: 'Global chat navigation', main: globalToolbar({ insight }), mainLabel: 'Global chat' })
            : '<section class="oc-room" aria-labelledby="oc-h">' + guest + '</section>';
        const html = renderPage({ config: { web: { baseUrl: 'http://127.0.0.1' } }, path: '/', robots: 'noindex',
            body, shell, embedded: shell, footer: 'none', actor: { kind: 'anonymous' },
            inlineStyles: [':root{color-scheme:' + theme.mode + ';' + vars + '}'] });
        // CSS/DOM only: the fixture reveals controls as the roster/search UI
        // would. No script, real session, request or external content is needed.
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ''));
    });
    try {
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const base = 'http://127.0.0.1:' + server.address().port;
        chrome = await b.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        const facts = [];
        for (const route of ['/guest', '/embed']) for (const width of [390, 1280]) for (const theme of ['paper', 'vibe']) {
            const ctx = await chrome.newContext();
            let page;
            try {
                page = await b.openPage(chrome, ctx, { width, height: 900 });
                await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme === 'paper' ? 'light' : 'dark' }] });
                await page.send('Emulation.setTouchEmulationEnabled', { enabled: true });
                await page.goto(base + route + '?theme=' + theme);
                const measured = await page.evaluate('(' + function () {
                    const keys = ['#oc-find', '#oc-lang', '#oc-here', '.oc-insight summary'];
                    document.querySelector('#oc-find').hidden = false;
                    document.querySelector('#oc-lang').hidden = false;
                    const here = document.querySelector('#oc-here');
                    here.hidden = false;
                    // Same display-only state that hereList.update/paintPile produce for three anons.
                    here.classList.add('has-roster', 'has-pile');
                    here.querySelector('.oc-here-faces').innerHTML = '<span class="oc-here-face oc-here-guest">?</span><span class="oc-here-face oc-here-more-n">+2</span>';
                    here.querySelector('.oc-here-n').textContent = '3 here';
                    const measure = selector => {
                        const node = document.querySelector(selector), r = node.getBoundingClientRect();
                        const hit = (x, y) => node.contains(document.elementFromPoint(x, y));
                        const span = (size, at) => {
                            let longest = 0, run = 0;
                            for (let i = .125; i < size; i += .25) {
                                run = at(i) ? run + .25 : 0;
                                longest = Math.max(longest, run);
                            }
                            return longest;
                        };
                        const w = span(r.width, i => hit(r.left + i, r.top + r.height / 2));
                        const h = span(r.height, i => hit(r.left + r.width / 2, r.top + i));
                        return { selector, width: r.width, height: r.height, hitWidth: w, hitHeight: h };
                    };
                    return { targets: keys.map(measure), shellCss: !!document.querySelector('link[href*="chat-shell.css"]'),
                        overflow: document.documentElement.scrollWidth - innerWidth };
                }.toString() + ')()');
                const name = route + ' ' + width + ' ' + theme;
                console.log(name + ' ' + JSON.stringify(measured));
                assert.equal(measured.shellCss, route === '/embed', 'actual layout picks the shell stylesheet');
                facts.push({ name, ...measured });
                await page.evaluate('document.querySelector("#oc-h").setAttribute("tabindex","-1");document.querySelector("#oc-h").focus();true');
                for (const key of keys) {
                    await keyEvent(page, 'Tab', 9);
                    assert.ok(await page.evaluate('document.activeElement.matches(' + JSON.stringify(key) + ') && document.activeElement.matches(":focus-visible")'), name + ' keyboard focus ' + key);
                }
                await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', text: ' ', windowsVirtualKeyCode: 32 });
                await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
                await b.eventually(async () => assert.ok(await page.evaluate('document.querySelector(".oc-insight").open'), name + ' keyboard opens overview'));
                assert.equal(await page.evaluate('document.querySelector(".oc-insight-pop p").textContent'), 'Fixture summary on OpenVibe.Chat & 2 < 3', name + ' visible cased/escaped overview');
                if (width === 390) {
                    const hit = await page.evaluate(`(()=>{const el=document.querySelector('.oc-insight');el.open=false;const r=el.querySelector('summary').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
                    await page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [hit] });
                    await page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                    await b.eventually(async () => assert.ok(await page.evaluate('document.querySelector(".oc-insight").open'), name + ' touch opens overview'));
                    assert.equal(await page.evaluate('document.querySelector(".oc-insight-pop p").textContent'), 'Fixture summary on OpenVibe.Chat & 2 < 3');
                }
            } finally { if (page) await page.close(); await ctx.dispose(); }
        }
        for (const f of facts) {
            assert.ok(f.overflow <= 1, f.name + ' no horizontal overflow');
            // CSS boxes must be 44px. Allow at most one raster pixel in hit-testing fractional edges.
            for (const m of f.targets) assert.ok(m.width >= 44 && m.height >= 44 && m.hitWidth >= 43 && m.hitHeight >= 43,
                f.name + ' visible 44px target: ' + JSON.stringify(m));
        }
        console.log('chat-polish-targets-chrome: all 8 layouts, ' + facts.length * keys.length + ' reachable controls');
    } finally { if (chrome) await chrome.close(); server.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
