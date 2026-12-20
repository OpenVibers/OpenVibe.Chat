'use strict';
// 12-20: the chat's sidebar/menu button (the panel icon left of "Global chat") is the shared navbar's page-level
// leading button, left of the site mark, not a button in the chat header. On openvibe.chat and in a site embedding
// the chat (embed-app.js talks to the host's shared embed / navbar): the navbar shows it only on the chat page, a
// click opens the same Global navigation sidebar (#oc-global-nav), and at 390 px the Global header fits one line with
// the space the button used to take. A page without the Global sidebar (Settings) gets no navbar slot.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
const frame = require('openvibe-shared/frame');
const shell = require('../server/web/shell');
const { globalToolbar, globalNavigation } = require('../server/web/global-toolbar');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('chat-navbar-sidebar-chrome: skipped (no Chrome)'); process.exit(0); }

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public', 'web');
const SHARED = path.dirname(require.resolve('openvibe-shared/package.json'));
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
const until = async (p, expr, ms = 8000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await p.evaluate(expr)) return; await pause(50); }
    throw new Error('Timed out: ' + expr);
};

const globalBody = () => shell.shell({
    rail: shell.rail({ global: true, anon: true }),
    panel: 'main',
    side: globalNavigation(),
    sideLabel: 'Global chat navigation',
    main: `${globalToolbar({ me: { display_name: 'Alex', username: 'alex', subject_id: 'usr_fixture' }, insight: { state: 'off' } })}<ol class="oc-feed" id="oc-feed" data-oc-global-feed><li class="oc-empty oc-muted">No messages yet.</li></ol>`,
    mainLabel: 'Global chat',
});
const settingsBody = () => shell.shell({
    rail: shell.rail({}),
    side: shell.sideSettings({ items: [{ href: '/settings', label: 'General', active: true }], you: { name: 'Alex', status: 'Online' } }),
    sideLabel: 'Settings',
    main: '<div class="oc-page"><header class="oc-page-head"><h1>Settings</h1></header></div>',
    mainLabel: 'Settings',
    page: true,
});
const NAV_LINKS = [{ label: 'Global chat', href: '/', active: true }];
const navOpts = { mount: '#navbar-mount', service: 'chat', apiBase: 'https://openvibe.network', links: NAV_LINKS, dock: false, messages: false, recent: false, silentLogin: false, fedcm: false, notificationsRealtime: false, speculate: false };
const pageHtml = (body, embedded, origin) => `<!doctype html><html lang="en"${embedded ? ` data-embed-origins="${origin}"` : ''}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>OpenVibe.Chat</title>
<link rel="stylesheet" href="/web/chat.css"><link rel="stylesheet" href="/web/chat-shell.css">
${embedded ? '<script src="/web/embed-app.js"></script>' : '<script src="/shared/navbar.js" defer></script>'}
</head><body${embedded ? ' class="oc-embedded"' : ''}>
${embedded ? '' : frame.serverNav({ name: 'OpenVibe.Chat', service: 'chat', home: '/', links: NAV_LINKS.map(({ label, href }) => ({ label, href })) })}
<main id="main" class="oc-main oc-main--shell">${body}</main>
<script src="/web/chat-shell.js" defer></script>
<script>var f=document.getElementById('oc-find'); if (f) f.hidden=false; var l=document.getElementById('oc-live'); if (l) l.hidden=false;</script>
${embedded ? '' : `<script>document.addEventListener('DOMContentLoaded', function () { try { OpenVibeNavbar.init(${JSON.stringify(navOpts)}); } catch (e) { /* the Frame is optional */ } });</script>`}
</body></html>`;
const hostHtml = (origin) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Live chat fixture</title>
<style>body{margin:0}#navbar-mount{min-height:52px}#box iframe{display:block;width:390px;height:520px;border:0}</style></head><body>
${frame.serverNav({ name: 'Live', service: 'live', home: '/', links: [{ label: 'Chat', href: '/chat' }] })}
<div id="box"></div>
<script src="/shared/navbar.js"></script>
<script>
OpenVibeNavbar.init(${JSON.stringify({ ...navOpts, service: 'live', links: [{ label: 'Chat', href: '/chat' }] })});
window.__hostStates = [];
var lead = null;
window.addEventListener('message', function (e) {
    if (e.origin !== ${JSON.stringify(origin)} || e.source !== frame.contentWindow || !e.data) return;
    if (e.data.type === 'ov-chat-hello') { if (lead) { lead.remove(); lead = null; } return; }
    if (e.data.type !== 'ov-chat-sidebar') return;
    window.__hostStates.push({ available: e.data.available, label: e.data.label, open: e.data.open });
    if (!e.data.available) { if (lead) { lead.remove(); lead = null; } return; }
    var spec = { icon: 'sidebar', label: e.data.label, controls: 'oc-global-nav', expanded: !!e.data.open,
        onClick: function () { frame.contentWindow.postMessage({ type: 'ov-chat-sidebar-toggle' }, ${JSON.stringify(origin)}); } };
    if (lead) lead.set({ label: spec.label, expanded: spec.expanded }); else lead = OpenVibeNavbar.lead(spec);
});
var frame = document.createElement('iframe'); frame.title = 'OpenVibe.Chat'; frame.src = '/frame/global'; document.getElementById('box').appendChild(frame);
</script></body></html>`;

let base = '';
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    if (p.startsWith('/shared/')) {
        const name = p.slice('/shared/'.length);
        const file = /^[a-z0-9.-]+\.(js|css|woff2|svg)$/.test(name) && path.join(SHARED, name);
        if (file && fs.existsSync(file)) {
            const type = name.endsWith('.css') ? 'text/css; charset=utf-8' : name.endsWith('.js') ? 'application/javascript; charset=utf-8' : name.endsWith('.woff2') ? 'font/woff2' : 'image/svg+xml';
            res.writeHead(200, { 'content-type': type }); return res.end(fs.readFileSync(file));
        }
        res.writeHead(404); return res.end();
    }
    if (p.startsWith('/web/')) {
        const name = p.slice('/web/'.length);
        const file = /^[a-z0-9-]+\.(js|css)$/.test(name) && path.join(PUBLIC, name);
        if (file && fs.existsSync(file)) {
            res.writeHead(200, { 'content-type': name.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8' });
            return res.end(fs.readFileSync(file));
        }
        res.writeHead(404); return res.end();
    }
    if (p === '/auth/me') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":"signed out"}'); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (p === '/host') return res.end(hostHtml(base));
    if (p === '/settings') return res.end(pageHtml(settingsBody(), false, base));
    if (p === '/frame/global') return res.end(pageHtml(globalBody(), true, base));
    if (p === '/frame/settings') return res.end(pageHtml(settingsBody(), true, base));
    return res.end(pageHtml(globalBody(), false, base));
});

const headerFacts = (docExpr) => `(() => {
    const doc = ${docExpr || 'document'};
    const win = doc.defaultView;
    const head = doc.querySelector('.oc-col-main > .oc-global-toolbar');
    if (!head) return { head: false };
    const id = head.querySelector('.oc-global-identity'), title = head.querySelector('.oc-chan-title'), tools = head.querySelector('.oc-chan-tools');
    const hr = head.getBoundingClientRect(), ir = id.getBoundingClientRect(), tr = tools.getBoundingClientRect(), ti = title.getBoundingClientRect();
    const mid = (r) => (r.top + r.bottom) / 2;
    return {
        head: true, height: hr.height, oneLine: Math.max(ir.top, tr.top) < Math.min(ir.bottom, tr.bottom) || Math.abs(mid(ir) - mid(tr)) < 4,
        toolsRight: tr.right <= hr.right + 1, titleVisible: ti.width > 0 && ti.right <= tr.left + 1, leadGap: Math.round(ir.left - hr.left),
        toggleInHeader: !!head.querySelector('.oc-global-nav-toggle, [data-oc-panel="side"]'),
        overflow: doc.documentElement.scrollWidth - win.innerWidth,
    };
})()`;
const leadShape = `(() => {
    const lead = document.getElementById('ovnav-lead'), brand = document.querySelector('.openvibe-navbar-brand');
    const mark = brand && brand.querySelector('#openvibe-brand-btn, .flame, .name');
    const lr = lead && lead.getBoundingClientRect(), mr = mark && mark.getBoundingClientRect();
    return {
        inNav: !!(lead && lead.closest('.openvibe-navbar')), first: !!(brand && lead && brand.firstElementChild === lead),
        label: lead && lead.getAttribute('aria-label'), controls: lead && lead.getAttribute('aria-controls'),
        expanded: lead && lead.getAttribute('aria-expanded'), sidebarIcon: !!(lead && lead.querySelector('.ovnav-sb-pane')),
        visible: !!(lead && lead.getClientRects().length && getComputedStyle(lead).display !== 'none'),
        leftOfMark: !!(lr && mr && lr.width > 20 && lr.height > 20 && lr.right <= mr.left + 1),
        wide: document.documentElement.scrollWidth <= innerWidth,
    };
})()`;

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    base = `http://127.0.0.1:${server.address().port}`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-navbar-sidebar-'));
    const browser = await h.launch({ tmpDir });
    try {
        // 1. openvibe.chat itself: the navbar's leading slot carries the Global sidebar, only on the Global page.
        const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        const errors = [];
        p.on && p.on('pageerror', (e) => errors.push(String(e && e.message || e)));
        assert.strictEqual(await p.goto(base + '/', { maxMs: 8000 }), true, 'the direct Chat page opens');
        await until(p, "!!document.getElementById('ovnav-lead')");
        const direct = JSON.parse(await p.evaluate('JSON.stringify(' + leadShape + ')'));
        assert.deepStrictEqual(direct, {
            inNav: true, first: true, label: 'Chat navigation', controls: 'oc-global-nav', expanded: 'false',
            sidebarIcon: true, visible: true, leftOfMark: true, wide: true,
        }, 'openvibe.chat: the navbar leads with the chat sidebar, left of the site mark');
        for (const width of [390, 1280]) {
            await p.send('Emulation.setDeviceMetricsOverride', { width, height: width === 390 ? 844 : 800, deviceScaleFactor: 1, mobile: false });
            await pause(120);
            const hf = JSON.parse(await p.evaluate('JSON.stringify(' + headerFacts() + ')'));
            assert.ok(hf.head && hf.height <= 56 && hf.oneLine && hf.toolsRight && hf.titleVisible && hf.overflow <= 1,
                width + ' px: the Global header fits on one line with no overflow: ' + JSON.stringify(hf));
            assert.equal(hf.toggleInHeader, false, width + ' px: the chat header no longer carries the sidebar button');
            assert.ok(hf.leadGap <= 16, width + ' px: the title takes the space the header button had: ' + JSON.stringify(hf));
        }
        await p.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
        await pause(100);
        await p.evaluate("document.getElementById('ovnav-lead').click()");
        await until(p, "document.querySelector('[data-oc-app]').getAttribute('data-oc-panel') === 'side'");
        const opened = JSON.parse(await p.evaluate(`JSON.stringify((() => { const app=document.querySelector('[data-oc-app]'), lead=document.getElementById('ovnav-lead'), side=app.querySelector(':scope > .oc-side'); return { expanded: lead.getAttribute('aria-expanded'), display: getComputedStyle(side).display, width: side.getBoundingClientRect().width, railFocus: document.activeElement.classList.contains('oc-rail-global') }; })())`));
        assert.equal(opened.expanded, 'true');
        assert.notEqual(opened.display, 'none');
        assert.ok(opened.width > 100 && opened.railFocus, 'tapping the navbar slot opens the same Global sidebar and focuses its rail');
        await p.evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
        await until(p, "document.querySelector('[data-oc-app]').getAttribute('data-oc-panel') === 'main'");
        const closed = JSON.parse(await p.evaluate(`JSON.stringify((() => { const lead=document.getElementById('ovnav-lead'), app=document.querySelector('[data-oc-app]'); return { expanded: lead.getAttribute('aria-expanded'), focus: document.activeElement === lead, sideDisplay: getComputedStyle(app.querySelector(':scope > .oc-side')).display }; })())`));
        assert.deepStrictEqual(closed, { expanded: 'false', focus: true, sideDisplay: 'none' }, 'Escape closes the sidebar and returns focus to the navbar slot');
        assert.strictEqual(await p.goto(base + '/settings', { maxMs: 8000 }), true);
        await until(p, "!!document.querySelector('.openvibe-navbar-brand #openvibe-brand-btn')");
        await pause(600);
        assert.strictEqual(await p.evaluate("!!document.getElementById('ovnav-lead') && getComputedStyle(document.getElementById('ovnav-lead')).display !== 'none'"), false, 'a Chat page without the Global sidebar has no navbar slot');
        await p.close();

        // 2. a site embedding the chat: the host navbar slot opens the frame's sidebar through the shared embed protocol.
        const host = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        const hostErrors = [];
        host.on && host.on('pageerror', (e) => hostErrors.push(String(e && e.message || e)));
        assert.strictEqual(await host.goto(base + '/host', { maxMs: 8000 }), true, 'the embedding host page opens');
        await until(host, "!!document.getElementById('ovnav-lead')");
        const hostLead = JSON.parse(await host.evaluate('JSON.stringify(' + leadShape + ')'));
        assert.deepStrictEqual(hostLead, {
            inNav: true, first: true, label: 'Chat navigation', controls: 'oc-global-nav', expanded: 'false',
            sidebarIcon: true, visible: true, leftOfMark: true, wide: true,
        }, 'embedded: the host navbar shows the chat sidebar as its leading button, left of the site mark');
        const frameHeader = JSON.parse(await host.evaluate('JSON.stringify(' + headerFacts("document.querySelector('#box iframe').contentDocument") + ')'));
        assert.ok(frameHeader.head && frameHeader.height <= 56 && frameHeader.oneLine && frameHeader.toolsRight && frameHeader.titleVisible && frameHeader.overflow <= 1,
            'embedded 390 px: the Global header fits on one line: ' + JSON.stringify(frameHeader));
        assert.equal(frameHeader.toggleInHeader, false, 'embedded: the chat header no longer carries the sidebar button');
        assert.ok(frameHeader.leadGap <= 10, 'embedded: the header title takes the freed space');
        await host.evaluate("document.getElementById('ovnav-lead').click()");
        await until(host, "document.getElementById('ovnav-lead').getAttribute('aria-expanded') === 'true' && document.querySelector('#box iframe').contentDocument.querySelector('[data-oc-app]').getAttribute('data-oc-panel') === 'side'");
        const frameOpen = JSON.parse(await host.evaluate(`JSON.stringify((() => { const d=document.querySelector('#box iframe').contentDocument; const side=d.querySelector('[data-oc-app] > .oc-side'); return { display: getComputedStyle(side).display, width: side.getBoundingClientRect().width, states: window.__hostStates.slice() }; })())`));
        assert.notEqual(frameOpen.display, 'none');
        assert.ok(frameOpen.width > 100, 'the frame sidebar is open');
        assert.equal(frameOpen.states[frameOpen.states.length - 1].open, true, 'the frame reported its open state back to the host');
        await host.evaluate("document.getElementById('ovnav-lead').click()");
        await until(host, "document.getElementById('ovnav-lead').getAttribute('aria-expanded') === 'false' && document.querySelector('#box iframe').contentDocument.querySelector('[data-oc-app]').getAttribute('data-oc-panel') === 'main'");
        await host.evaluate("document.querySelector('#box iframe').src = '/frame/settings'");
        await until(host, "!document.getElementById('ovnav-lead')");
        await pause(300);
        assert.strictEqual(await host.evaluate("!!document.getElementById('ovnav-lead')"), false, 'embedded: a frame page without the Global sidebar leaves no host slot');
        assert.deepStrictEqual(errors, []);
        assert.deepStrictEqual(hostErrors, []);
        await host.close();
        console.log('chat-navbar-sidebar-chrome: the navbar leads with the chat sidebar only on the chat page, left of the mark, and the 390 px header fits on one line');
    } finally { await browser.close(); server.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); }
})().catch((err) => { console.error(err); process.exit(1); });
