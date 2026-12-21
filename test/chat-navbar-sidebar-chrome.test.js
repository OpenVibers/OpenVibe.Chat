'use strict';
// 12-20 review of Chat #986:
// 1. The Global sidebar opener is server-rendered (a link to /?panel=side, working without JS), and in another site's
//    frame or direct openvibe.chat the shell keeps that in-frame fallback until a working host/navbar button confirms
//    it is mounted (ov-chat-sidebar-host active:true, or a confirmed direct OpenVibeNavbar.lead slot). Legacy embeds,
//    hosts with no navbar, restricted shells (server/channel) and direct openvibe.chat all keep a working opener.
// 2. Chat's own/fallback opener and its direct navbar lead stay >=44x44 at 390 and 1280 in Paper and Vibe; a host
//    trigger controls a local element in its own document (never Chat's inner drawer id), and closing the drawer
//    (Escape/close) makes Chat post ov-chat-sidebar open:false so the host returns focus to its trigger.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
const frame = require('openvibe-shared/frame');
const shell = require('../server/web/shell');
const { globalToolbar, globalNavigation } = require('../server/web/global-toolbar');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('chat-navbar-sidebar-chrome: skipped (no Chrome)'); process.exit(0); }

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public', 'web');
const SHARED = path.dirname(require.resolve('openvibe-shared/package.json'));
const THEMES = {
    vibe: BUILTIN_THEMES.find((t) => t.id === 'vibe').variables,
    paper: BUILTIN_THEMES.find((t) => t.id === 'paper').variables,
};
const SCHEMES = { vibe: 'dark', paper: 'light' };
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
const until = async (p, expr, ms = 8000, label = '') => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        try { if (await p.evaluate(expr)) return; } catch (err) { /* navigation or frame replacing */ }
        await pause(20);
    }
    throw new Error((label ? label + ': ' : '') + 'Timed out: ' + expr);
};
const json = async (p, expr) => JSON.parse(await p.evaluate('JSON.stringify(' + expr + ')'));

const me = { display_name: 'Alex', username: 'alex', subject_id: 'usr_fixture' };
const globalBody = (navOpen) => shell.shell({
    rail: shell.rail({ global: true, anon: false }),
    panel: navOpen ? 'side' : 'main',
    side: globalNavigation(),
    sideLabel: 'Global chat navigation',
    main: `${globalToolbar({ me, insight: { state: 'off' }, navOpen: !!navOpen })}<ol class="oc-feed" id="oc-feed" data-oc-global-feed><li class="oc-empty oc-muted">No messages yet.</li></ol>`,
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
const NAV_LINKS = [{ label: 'Global chat', href: '/' }];
const navOpts = { mount: '#navbar-mount', service: 'chat', apiBase: 'https://openvibe.network', links: NAV_LINKS, dock: false, messages: false, recent: false, silentLogin: false, fedcm: false, notificationsRealtime: false, speculate: false };
const hostNavOpts = { ...navOpts, service: 'live', links: [{ label: 'Chat', href: '/chat' }] };

const chatPageHtml = ({ embedded = false, origin = '', noNavbar = false, theme = 'vibe', body, navOpen = false, themeLoader = true }) => `<!doctype html>
<html lang="en"${embedded ? ` data-embed-origins="${origin}"` : ''}>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>OpenVibe.Chat</title>
${!embedded && themeLoader ? `<script>try{localStorage.setItem('ov_theme',${JSON.stringify(JSON.stringify({ id: theme, variables: THEMES[theme] }))});localStorage.setItem('ov_display',${JSON.stringify(JSON.stringify({ seasonal: 'off' }))});}catch(e){}</script><script src="/shared/theme-loader.js" defer></script>` : ''}
<link rel="stylesheet" href="/web/chat.css"><link rel="stylesheet" href="/web/chat-shell.css">
${embedded ? '<script src="/web/embed-app.js"></script>' : (noNavbar ? '' : '<script src="/shared/navbar.js" defer></script>')}
</head>
<body${embedded ? ' class="oc-embedded"' : ''}>
${embedded || noNavbar ? '' : frame.serverNav({ name: 'OpenVibe.Chat', service: 'chat', home: '/', links: NAV_LINKS })}
<main id="main" class="oc-main oc-main--shell">${body}</main>
<script src="/web/chat-shell.js" defer></script>
<script>var f=document.getElementById('oc-find'); if (f) f.hidden=false; var l=document.getElementById('oc-live'); if (l) l.hidden=false;</script>
${embedded || noNavbar ? '' : `<script>document.addEventListener('DOMContentLoaded', function () { try { OpenVibeNavbar.init(${JSON.stringify(navOpts)}); } catch (e) { /* the Frame is optional */ } });</script>`}
</body></html>`;

function hostHtml(mode, theme, shellKind, origin) {
    const withNavbar = mode === 'legacy' || mode === 'new';
    const vars = THEMES[theme];
    const newBridge = mode === 'new' ? `
        var hostLead = null, hostActive = false, hostWasOpen = false, hostEpoch = 0;
        function postState(active, open) {
            var trigger = document.getElementById('ovnav-lead');
            var visible = !!(trigger && trigger.getClientRects().length && getComputedStyle(trigger).display !== 'none');
            window.__hostAcks.push({ type: 'ov-chat-sidebar-host', active: !!active, open: !!open, triggerVisible: visible, keys: 'type,active,open' });
            if (!frame || !frame.contentWindow) return;
            frame.contentWindow.postMessage({ type: 'ov-chat-sidebar-host', active: !!active, open: !!open }, ORIGIN);
        }
        function removeLead() {
            if (hostLead) { try { hostLead.remove(); } catch (e) { /* gone */ } hostLead = null; }
            hostActive = false; hostWasOpen = false;
        }
        function resetHostLead() { hostEpoch++; removeLead(); }
        function focusHostTrigger() {
            var trigger = document.getElementById('ovnav-lead');
            if (trigger && trigger.getClientRects().length) trigger.focus({ preventScroll: true });
        }
        function confirmLead(n, open, closed, epoch) {
            if (epoch !== hostEpoch) return;
            var trigger = document.getElementById('ovnav-lead');
            var visible = !!(trigger && trigger.getClientRects().length && getComputedStyle(trigger).display !== 'none' && getComputedStyle(trigger).visibility !== 'hidden');
            if (visible) {
                hostActive = true;
                if (hostLead) hostLead.set({ expanded: !!open });
                postState(true, !!open);
                if (closed) { hostWasOpen = false; focusHostTrigger(); }
                return;
            }
            if ((n || 0) < 60) setTimeout(function () { confirmLead((n || 0) + 1, open, closed, epoch); }, 100);
            else { hostActive = false; postState(false, false); }
        }
        function handleSidebar(msg) {
            var epoch = hostEpoch;
            if (!msg.available) { removeLead(); postState(false, false); return; }
            var open = !!msg.open;
            var closed = hostWasOpen && !open;
            if (open) hostWasOpen = true;
            if (!hostLead) {
                hostLead = OpenVibeNavbar.lead({
                    icon: 'sidebar', label: 'Chat navigation', controls: 'chat-region', expanded: open,
                    onClick: function () { try { frame.contentWindow.postMessage({ type: 'ov-chat-sidebar-toggle' }, ORIGIN); } catch (e) { /* frame left */ } },
                });
            } else {
                hostLead.set({ expanded: open });
            }
            confirmLead(0, open, closed, epoch);
        }
        window.__sendHostAck = function (active, open) { postState(!!active, !!open); };
    ` : '';
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Live chat fixture</title>
<style>html,body{margin:0}#navbar-mount{min-height:52px}#chat-region{min-height:200px}#box{height:${withNavbar ? 'calc(100vh - 52px)' : '100vh'}}#chat-frame{display:block;width:100%;height:100%;border:0}</style></head>
<body>
${withNavbar ? frame.serverNav({ name: 'Live', service: 'live', home: '/', links: [{ label: 'Chat', href: '/chat' }] }) : ''}
<div id="chat-region"><div id="box"></div></div>
${withNavbar ? '<script src="/shared/navbar.js"></script>' : ''}
<script>
(function () {
    var ORIGIN = ${JSON.stringify(origin)};
    var ALL_THEMES = ${JSON.stringify(THEMES)};
    var ALL_SCHEMES = ${JSON.stringify(SCHEMES)};
    var themeName = ${JSON.stringify(theme)};
    var VARS = ALL_THEMES[themeName];
    var SCHEME = ALL_SCHEMES[themeName];
    var MODE = ${JSON.stringify(mode)};
    var shellKind = ${JSON.stringify(shellKind)};
    var frame = null;
    function applyHostVars() { for (var k in VARS) { if (Object.prototype.hasOwnProperty.call(VARS, k)) { try { document.documentElement.style.setProperty(k, VARS[k]); } catch (e) { /* stub */ } } } }
    applyHostVars();
    ${withNavbar ? `try { OpenVibeNavbar.init(${JSON.stringify(hostNavOpts)}); } catch (e) { /* optional */ }` : ''}
    window.__hostStates = []; window.__hostAcks = [];
    function frameHeaderVisible() {
        try {
            var d = frame.contentDocument, t = d && d.querySelector('.oc-global-nav-toggle');
            return !!(t && !t.hasAttribute('hidden') && t.getClientRects().length && d.defaultView.getComputedStyle(t).display !== 'none');
        } catch (e) { return false; }
    }
    function sendLook() { try { if (frame && frame.contentWindow) frame.contentWindow.postMessage({ type: 'ov-chat-theme', vars: VARS, scheme: SCHEME, blend: true, shell: shellKind }, ORIGIN); } catch (e) { /* gone */ } }
    window.__setShell = function (next) { shellKind = next; sendLook(); };
    window.__setTheme = function (next) { if (!ALL_THEMES[next]) return; themeName = next; VARS = ALL_THEMES[next]; SCHEME = ALL_SCHEMES[next]; applyHostVars(); sendLook(); };
    ${newBridge}
    window.addEventListener('message', function (e) {
        if (e.origin !== ORIGIN || !frame || e.source !== frame.contentWindow || !e.data) return;
        if (e.data.type === 'ov-chat-hello') { ${mode === 'new' ? 'resetHostLead();' : ''} sendLook(); return; }
        if (e.data.type === 'ov-chat-sidebar') {
            window.__hostStates.push({ type: e.data.type, available: e.data.available, open: e.data.open, keys: Object.keys(e.data).sort().join(','), headerVisible: frameHeaderVisible() });
            ${mode === 'new' ? 'handleSidebar(e.data);' : ''}
        }
    });
    frame = document.createElement('iframe');
    frame.id = 'chat-frame'; frame.title = 'OpenVibe.Chat'; frame.src = '/frame/global';
    frame.addEventListener('load', sendLook);
    document.getElementById('box').appendChild(frame);
})();
</script></body></html>`;
}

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
    const sendHtml = (html) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); };
    const theme = u.searchParams.get('theme') === 'paper' ? 'paper' : 'vibe';
    if (p === '/auth/me') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":"signed out"}'); }
    if (p === '/host') {
        return sendHtml(hostHtml(u.searchParams.get('mode') || 'legacy', theme, u.searchParams.get('shell') || 'app', base));
    }
    if (p === '/frame/settings') {
        return sendHtml(chatPageHtml({ embedded: true, origin: base, body: settingsBody(), themeLoader: false }));
    }
    if (p === '/frame/global') {
        return sendHtml(chatPageHtml({ embedded: true, origin: base, body: globalBody(u.searchParams.get('panel') === 'side'), themeLoader: false }));
    }
    if (p === '/settings') {
        return sendHtml(chatPageHtml({ theme, body: settingsBody() }));
    }
    if (p === '/') {
        const noNavbar = u.searchParams.get('nonav') === '1';
        return sendHtml(chatPageHtml({ noNavbar, theme, body: globalBody(u.searchParams.get('panel') === 'side') }));
    }
    res.writeHead(404); res.end();
});

const headerFacts = (docExpr = 'document') => `(() => {
    const doc = ${docExpr};
    const win = doc.defaultView;
    const head = doc.querySelector('.oc-col-main > .oc-global-toolbar');
    if (!head) return { head: false };
    const id = head.querySelector('.oc-global-identity'), title = head.querySelector('.oc-chan-title'), tools = head.querySelector('.oc-chan-tools');
    const toggle = head.querySelector('.oc-global-nav-toggle');
    const rect = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom }; };
    const visible = (el) => !!(el && el.getClientRects().length && win.getComputedStyle(el).display !== 'none' && win.getComputedStyle(el).visibility !== 'hidden');
    const hr = head.getBoundingClientRect(), ir = id.getBoundingClientRect(), tr = tools.getBoundingClientRect(), ti = title.getBoundingClientRect();
    const mid = (r) => (r.top + r.bottom) / 2;
    const app = doc.querySelector('[data-oc-app]');
    const side = app && app.querySelector(':scope > .oc-side');
    const toggleControls = toggle && toggle.getAttribute('aria-controls');
    const toggleTarget = toggleControls ? doc.getElementById(toggleControls) : null;
    return {
        head: true, height: hr.height,
        oneLine: Math.max(ir.top, tr.top) < Math.min(ir.bottom, tr.bottom) || Math.abs(mid(ir) - mid(tr)) < 4,
        toolsRight: tr.right <= hr.right + 1, titleVisible: ti.width > 0 && ti.right <= tr.left + 1,
        overflow: doc.documentElement.scrollWidth - win.innerWidth,
        togglePresent: !!toggle, toggleVisible: visible(toggle), toggleHidden: !!(toggle && toggle.hasAttribute('hidden')),
        toggleRect: rect(toggle), toggleLabel: toggle && toggle.getAttribute('aria-label'),
        toggleTitle: toggle && toggle.getAttribute('title'), toggleHref: toggle && toggle.getAttribute('href'),
        toggleControls, toggleExpanded: toggle && toggle.getAttribute('aria-expanded'),
        toggleControlsLocal: !!(toggleTarget && toggleTarget.ownerDocument === doc), toggleTargetId: toggleTarget && toggleTarget.id,
        panel: app && app.getAttribute('data-oc-panel'),
        sideVisible: visible(side), sideWidth: side ? side.getBoundingClientRect().width : 0,
        themeBg: win.getComputedStyle(doc.documentElement).getPropertyValue('--bg-secondary').trim(),
    };
})()`;

const leadFacts = (docExpr = 'document') => `(() => {
    const doc = ${docExpr};
    const win = doc.defaultView;
    const lead = doc.getElementById('ovnav-lead'), brand = doc.querySelector('.openvibe-navbar-brand');
    const mark = brand && brand.querySelector('#openvibe-brand-btn, .flame, .name');
    const r = lead && lead.getBoundingClientRect(), mr = mark && mark.getBoundingClientRect();
    const visible = (el) => !!(el && el.getClientRects().length && win.getComputedStyle(el).display !== 'none' && win.getComputedStyle(el).visibility !== 'hidden');
    const controls = lead && lead.getAttribute('aria-controls');
    const target = controls ? doc.getElementById(controls) : null;
    return {
        exists: !!lead, inNav: !!(lead && lead.closest('.openvibe-navbar')), first: !!(brand && lead && brand.firstElementChild === lead),
        label: lead && lead.getAttribute('aria-label'), controls, controlsLocal: !!(target && target.ownerDocument === doc),
        controlsTargetId: target && target.id, controlsIsFrameElement: !!(target && target.ownerDocument !== doc),
        expanded: lead && lead.getAttribute('aria-expanded'), sidebarIcon: !!(lead && lead.querySelector('.ovnav-sb-pane')),
        visible: visible(lead), width: r ? r.width : 0, height: r ? r.height : 0,
        leftOfMark: !!(r && mr && r.width > 20 && r.height > 20 && r.right <= mr.left + 1),
        wide: doc.documentElement.scrollWidth <= win.innerWidth,
    };
})()`;

const panelFacts = (docExpr = 'document') => `(() => {
    const doc = ${docExpr};
    const win = doc.defaultView;
    const app = doc.querySelector('[data-oc-app]');
    const side = app && app.querySelector(':scope > .oc-side');
    const cs = side && win.getComputedStyle(side);
    const active = doc.activeElement;
    return {
        panel: app && app.getAttribute('data-oc-panel'),
        sideVisible: !!(side && side.getClientRects().length && cs.display !== 'none' && cs.visibility !== 'hidden'),
        sideWidth: side ? side.getBoundingClientRect().width : 0,
        focusInSide: !!(active && side && side.contains(active)),
        focusRail: !!(active && active.classList && active.classList.contains('oc-rail-global')),
        focusIsToggle: !!(active && active.classList && active.classList.contains('oc-global-nav-toggle')),
        focusId: active && (active.id || active.className || active.tagName),
    };
})()`;

const FD = "document.getElementById('chat-frame').contentDocument";
const FW = "document.getElementById('chat-frame').contentWindow";

const sceneExpr = (docExpr = FD, hostExpr = 'document') => `(() => {
    const __chatDoc = ${docExpr};
    const __hostDoc = ${hostExpr};
    return {
        header: ${headerFacts('__chatDoc')},
        panel: ${panelFacts('__chatDoc')},
        frameLead: ${leadFacts('__chatDoc')},
        hostLead: ${leadFacts('__hostDoc')},
        hostActiveId: __hostDoc.activeElement && __hostDoc.activeElement.id,
        docActiveId: __chatDoc.activeElement && __chatDoc.activeElement.id,
        docActiveClass: __chatDoc.activeElement && typeof __chatDoc.activeElement.className === 'string' ? __chatDoc.activeElement.className : '',
        hostStates: typeof window.__hostStates !== 'undefined' ? window.__hostStates : null,
        hostAcks: typeof window.__hostAcks !== 'undefined' ? window.__hostAcks : null,
        hasToggle: !!__chatDoc.querySelector('.oc-global-nav-toggle'),
        hasApp: !!__chatDoc.querySelector('[data-oc-app]'),
        frameReady: __chatDoc.readyState,
        hostReady: __hostDoc.readyState,
    };
})()`;
const readScene = (p, docExpr = FD, hostExpr = 'document') => json(p, sceneExpr(docExpr, hostExpr));
const waitScene = async (p, check, label, { ms = 4000, docExpr = FD, hostExpr = 'document' } = {}) => {
    const end = Date.now() + ms;
    let last = null;
    while (Date.now() < end) {
        try {
            last = await readScene(p, docExpr, hostExpr);
            if (check(last)) return last;
        } catch (err) { /* frame replacing */ }
        await pause(20);
    }
    throw new Error(label + ': Timed out waiting for scene; last=' + JSON.stringify(last));
};

const setViewport = async (p, width) => {
    await p.send('Emulation.setDeviceMetricsOverride', { width, height: width === 390 ? 844 : 900, deviceScaleFactor: 1, mobile: false });
};
const readHeader = (p, docExpr = 'document') => json(p, headerFacts(docExpr));
const readLead = (p, docExpr = 'document') => json(p, leadFacts(docExpr));
const readPanel = (p, docExpr = 'document') => json(p, panelFacts(docExpr));

const pressKey = async (p, key) => {
    const info = { Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' }, Escape: { key: 'Escape', code: 'Escape', vk: 27, text: undefined } }[key];
    const base = { key: info.key, code: info.code, windowsVirtualKeyCode: info.vk, nativeVirtualKeyCode: info.vk };
    await p.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, ...(info.text ? { text: info.text } : {}) });
    await p.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    await pause(20);
};
const clickAt = async (p, selector) => {
    const pt = await json(p, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    await pause(40);
};

function assertHeaderFits(hf, key, { expectToggle, theme, allowPanelSide = false }) {
    assert.equal(hf.head, true, key + ': Global toolbar exists');
    assert.ok(hf.height <= 56 && hf.oneLine && hf.toolsRight && hf.titleVisible && hf.overflow <= 1,
        key + ': Global header fits on one line with no overflow: ' + JSON.stringify(hf));
    if (allowPanelSide) return;
    assert.equal(hf.togglePresent, true, key + ': server-rendered sidebar opener is in the header');
    assert.equal(hf.toggleVisible, expectToggle, key + ': sidebar opener visibility');
    if (expectToggle) {
        assert.ok(hf.toggleRect && hf.toggleRect.width >= 44 && hf.toggleRect.height >= 44,
            key + ': in-frame sidebar opener is at least 44x44: ' + JSON.stringify(hf.toggleRect));
        assert.equal(hf.toggleLabel, 'Show chat navigation', key + ': accessible opener label');
        assert.equal(hf.toggleTitle, 'Chat navigation', key + ': opener title');
        assert.equal(hf.toggleHref, '/?panel=side', key + ': opener works without JavaScript');
        assert.equal(hf.toggleControls, 'oc-global-nav', key + ': opener controls the local drawer id');
        assert.equal(hf.toggleControlsLocal, true, key + ': opener aria-controls target exists in its own document');
        assert.equal(hf.toggleTargetId, 'oc-global-nav', key + ': opener controls the Chat drawer');
    }
    if (theme) assert.equal(hf.themeBg, THEMES[theme]['--bg-secondary'], key + ': expected theme applied');
}

function assertLead(lead, key, { minSize = 44 } = {}) {
    assert.equal(lead.exists, true, key + ': navbar lead exists');
    assert.equal(lead.inNav, true, key + ': navbar lead is in the navbar');
    assert.equal(lead.first, true, key + ': navbar lead is the leading button');
    assert.equal(lead.label, 'Chat navigation', key + ': navbar lead label');
    assert.equal(lead.sidebarIcon, true, key + ': navbar lead sidebar icon');
    assert.equal(lead.visible, true, key + ': navbar lead is visible');
    assert.equal(lead.leftOfMark, true, key + ': navbar lead is left of the site mark');
    assert.equal(lead.wide, true, key + ': navbar has no sideways overflow');
    assert.ok(lead.width >= minSize && lead.height >= minSize,
        key + ': navbar lead target is at least ' + minSize + 'px: ' + lead.width + 'x' + lead.height);
    assert.equal(lead.controlsLocal, true, key + ': navbar lead aria-controls resolves inside its own document: ' + lead.controls);
    assert.equal(lead.controlsIsFrameElement, false, key + ': navbar lead aria-controls never points into another document');
}

async function testDirect(page) {

    const D = { docExpr: 'document', hostExpr: 'document' };
    await setViewport(page, 390);
    await page.goto(base + '/?theme=vibe', { maxMs: 500, quietMs: 40, minMs: 20 });
    await waitScene(page, (s) => s.hostReady === 'complete' && s.frameLead.visible && s.frameLead.width >= 44 && s.header.toggleHidden, 'direct lead confirmed', { ...D, ms: 8000 });
    for (const theme of ['vibe', 'paper']) {
        if (theme === 'paper') {
            await page.evaluate(`window.OpenVibeThemeLoader.applyVars(${JSON.stringify(THEMES.paper)})`);
            await pause(30);
        }
        for (const width of [390, 1280]) {
            const key = 'direct ' + theme + ' ' + width + 'px';
            await setViewport(page, width);
            let sc = await readScene(page, 'document', 'document');
            assertHeaderFits(sc.header, key, { expectToggle: false, theme });
            assert.equal(sc.header.toggleHidden, true, key + ': the duplicate header opener hides only after the direct navbar lead is confirmed');
            assertLead(sc.frameLead, key);
            assert.equal(sc.frameLead.controls, 'oc-global-nav', key + ': direct lead controls the Chat drawer in the same document');
            if (width === 390 && theme === 'vibe') {
                await page.evaluate('document.getElementById("ovnav-lead").focus()');
                await pressKey(page, 'Enter');
                sc = await waitScene(page, (s) => s.panel.panel === 'side' && s.frameLead.expanded === 'true', key + ' lead Enter opens', D);
                assert.equal(sc.panel.panel, 'side', key + ': Enter on the navbar lead opens Global navigation');
                assert.equal(sc.panel.sideVisible, true, key + ': Global sidebar is shown');
                assert.ok(sc.panel.sideWidth > 100, key + ': Global sidebar has width: ' + sc.panel.sideWidth);
                assert.equal(sc.panel.focusRail, true, key + ': opening focuses the Global rail');
                assert.equal(sc.frameLead.expanded, 'true', key + ': lead expanded follows the open drawer');
                await pressKey(page, 'Escape');
                sc = await waitScene(page, (s) => s.panel.panel === 'main' && s.docActiveId === 'ovnav-lead', key + ' Escape closes direct', D);
                assert.equal(sc.panel.panel, 'main', key + ': Escape closes the direct drawer');
                assert.equal(sc.panel.sideVisible, false, key + ': sidebar hidden after close');
                assert.equal(sc.docActiveId, 'ovnav-lead', key + ': Escape returns focus to the direct navbar lead');
                assert.equal(sc.frameLead.expanded, 'false', key + ': direct lead expanded false after close');
            }
        }
    }
}

async function testFallbackHost(page, mode) {

    const D = {};
    await setViewport(page, 390);
    await page.goto(base + '/host?mode=' + mode + '&theme=vibe&shell=app', { maxMs: 500, quietMs: 40, minMs: 20 });
    let sc = await waitScene(page, (s) => s.frameReady === 'complete' && s.hostReady === 'complete' && s.header.head && s.header.toggleVisible && s.header.toggleRect && s.header.toggleRect.width >= 44 && s.header.themeBg === THEMES.vibe['--bg-secondary'], mode + ' host loaded', { ms: 8000 });
    assert.equal(sc.header.panel, 'main');
    if (mode === 'no-navbar') {
        assert.equal(await page.evaluate('!!document.querySelector(".openvibe-navbar, #navbar-mount")'), false, 'no-navbar host has no navbar in its own document');
    } else {
        assert.equal(await page.evaluate('!!document.querySelector(".openvibe-navbar")'), true, 'legacy host has its old navbar');
        await pause(200);
        sc = await readScene(page);
        assert.equal(sc.hostLead.exists, false, 'legacy host mounts no new sidebar trigger');
    }
    let currentShell = 'app';
    for (const theme of ['vibe', 'paper']) {
        if (theme === 'paper') {
            await page.evaluate('window.__setTheme("paper")');
            sc = await waitScene(page, (s) => s.header.themeBg === THEMES.paper['--bg-secondary'], mode + ' host paper theme', { ms: 3000 });
        }
        for (const shellKind of ['app', 'server', 'channel']) {
            if (shellKind !== currentShell) {
                await page.evaluate(`window.__setShell(${JSON.stringify(shellKind)})`);
                await waitScene(page, (s) => s.header.head && s.header.themeBg === THEMES[theme]['--bg-secondary'], mode + ' shell ' + shellKind, { ms: 3000 });
                currentShell = shellKind;
            }
            for (const width of [390, 1280]) {
                const key = mode + ' host ' + theme + ' ' + shellKind + ' ' + width + 'px';
                await setViewport(page, width);
                sc = await readScene(page);
                assertHeaderFits(sc.header, key, { expectToggle: true, theme });
                assert.equal(sc.header.toggleExpanded, 'false', key + ': opener starts expanded false');
                assert.equal(sc.panel.panel, 'main', key + ': Global starts on the main panel');
                assert.equal(sc.panel.sideVisible, false, key + ': sidebar starts closed');
                assert.equal(sc.hostLead.exists, false, key + ': no host navbar trigger without the new bridge ack');
            }
            if (theme === 'vibe' && ((mode === 'legacy' && (shellKind === 'app' || shellKind === 'channel')) || (mode === 'no-navbar' && shellKind === 'app'))) {
                const ikey = mode + ' host ' + theme + ' ' + shellKind + ' 390px keyboard';
                await setViewport(page, 390);
                await page.evaluate(`(() => { const d = ${FD}; d.querySelector('.oc-global-nav-toggle').focus(); })()`);
                await pressKey(page, 'Enter');
                sc = await waitScene(page, (s) => s.panel.panel === 'side', ikey + ' Enter opens', D);
                assert.equal(sc.panel.panel, 'side', ikey + ': Enter opens the drawer');
                assert.equal(sc.panel.sideVisible, true, ikey + ': drawer shown in ' + shellKind + ' shell');
                assert.ok(sc.panel.sideWidth > 100, ikey + ': drawer has width');
                assert.ok(sc.panel.focusInSide || sc.panel.focusRail, ikey + ': focus moves into the open drawer');
                assert.equal(sc.header.toggleExpanded, 'true', ikey + ': opener aria-expanded true while open');
                await pressKey(page, 'Escape');
                sc = await waitScene(page, (s) => s.panel.panel === 'main' && s.panel.focusIsToggle, ikey + ' Escape closes', D);
                assert.equal(sc.panel.focusIsToggle, true, ikey + ': Escape returns focus to the in-frame fallback opener');
                assertHeaderFits(sc.header, ikey, { expectToggle: true, theme });
                assert.equal(sc.header.toggleExpanded, 'false', ikey + ': opener aria-expanded false after close');
            }
        }
    }
    sc = await readScene(page);
    assert.ok(sc.hostStates.length > 0, mode + ' host records Chat sidebar messages');
    assert.ok(sc.hostStates.every((s) => s.keys === 'available,open,type'), mode + ' host: ov-chat-sidebar carries exactly available/open');
    assert.equal(sc.hostStates[0].available, true, mode + ' host: Chat announces the Global sidebar is available');
    assert.equal(sc.hostStates[0].headerVisible, true, mode + ' host: header opener visible before any host ack');
}

async function testNewHost(page) {

    const D = {};
    await setViewport(page, 390);
    await page.goto(base + '/host?mode=new&theme=vibe&shell=app', { maxMs: 500, quietMs: 40, minMs: 20 });
    let sc = await waitScene(page, (s) => s.frameReady === 'complete' && s.hostReady === 'complete' && s.hostLead.visible && s.hostLead.width > 20 && s.header.toggleHidden && s.header.themeBg === THEMES.vibe['--bg-secondary'], 'new host trigger confirmed', { ms: 8000 });
    assert.equal(await page.evaluate(`(() => { const d = ${FD}; return !d.getElementById('chat-region'); })()`), true, 'host trigger target id is not inside the frame document');
    let currentShell = 'app';
    for (const theme of ['vibe', 'paper']) {
        if (theme === 'paper') {
            await page.evaluate('window.__setTheme("paper")');
            await waitScene(page, (s) => s.header.themeBg === THEMES.paper['--bg-secondary'], 'new host paper theme', { ms: 3000 });
        }
        for (const shellKind of ['app', 'server', 'channel']) {
            if (shellKind !== currentShell) {
                await page.evaluate(`window.__setShell(${JSON.stringify(shellKind)})`);
                await waitScene(page, (s) => s.header.head && s.header.themeBg === THEMES[theme]['--bg-secondary'], 'new host shell ' + shellKind, { ms: 3000 });
                currentShell = shellKind;
            }
            for (const width of [390, 1280]) {
                const key = 'new host ' + theme + ' ' + shellKind + ' ' + width + 'px';
                await setViewport(page, width);
                sc = await readScene(page);
                assertLead(sc.hostLead, key, { minSize: 20 });
                assert.equal(sc.hostLead.label, 'Chat navigation', key + ': host trigger label');
                assert.equal(sc.hostLead.controls, 'chat-region', key + ': host trigger controls a host-local target, not the inner drawer');
                assert.equal(sc.hostLead.controlsTargetId, 'chat-region', key + ': host trigger controls the host frame region');
                assertHeaderFits(sc.header, key, { expectToggle: false, theme });
                assert.equal(sc.header.togglePresent, true, key + ': server-rendered fallback opener stays in the frame DOM');
                assert.equal(sc.header.toggleHidden, true, key + ': frame fallback opener hides only after the host ack active:true');
                assert.equal(sc.header.toggleControlsLocal, true, key + ': frame fallback opener controls the local Chat drawer');
                assert.equal(sc.header.toggleTargetId, 'oc-global-nav', key + ': frame fallback opener points at its own drawer id');
                assert.equal(sc.panel.panel, 'main', key + ': drawer starts closed');
                assert.equal(sc.panel.sideVisible, false, key + ': sidebar hidden while closed');
            }
            if (theme === 'vibe' || shellKind === 'app') {
                const ikey = 'new host ' + theme + ' ' + shellKind + ' 390px keyboard';
                await setViewport(page, 390);
                await page.evaluate('document.getElementById("ovnav-lead").focus()');
                await pressKey(page, 'Enter');
                sc = await waitScene(page, (s) => s.panel.panel === 'side' && s.hostLead.expanded === 'true', ikey + ' Enter opens', D);
                assert.equal(sc.panel.panel, 'side', ikey + ': Enter on the host trigger opens the frame drawer');
                assert.equal(sc.panel.sideVisible, true, ikey + ': frame drawer visible in ' + shellKind + ' shell');
                assert.ok(sc.panel.sideWidth > 100, ikey + ': frame drawer has width');
                assert.equal(sc.hostLead.expanded, 'true', ikey + ': host trigger aria-expanded true while open');
                assert.equal(sc.hostStates[sc.hostStates.length - 1].open, true, ikey + ': frame reports open true to the host');
                assert.equal(sc.hostStates[sc.hostStates.length - 1].available, true, ikey + ': frame stays available');
                assert.ok(sc.panel.focusInSide || sc.panel.focusRail, ikey + ': focus is inside the frame drawer before Escape');
                await pressKey(page, 'Escape');
                sc = await waitScene(page, (s) => s.panel.panel === 'main' && s.hostActiveId === 'ovnav-lead' && s.hostLead.expanded === 'false', ikey + ' Escape closes', D);
                assert.equal(sc.panel.panel, 'main', ikey + ': Escape closes the frame drawer');
                assert.equal(sc.panel.sideVisible, false, ikey + ': frame sidebar hidden after Escape');
                assert.equal(sc.hostLead.expanded, 'false', ikey + ': host trigger aria-expanded false after close');
                assertHeaderFits(sc.header, ikey, { expectToggle: false, theme });
                assert.equal(sc.header.toggleHidden, true, ikey + ': fallback opener stays hidden while host trigger is active');
                assert.equal(sc.hostStates[sc.hostStates.length - 1].open, false, ikey + ': frame reports open false on Escape');
                assert.ok(sc.hostStates.every((s) => s.keys === 'available,open,type'), ikey + ': ov-chat-sidebar message shape');
                if (shellKind === 'app' && theme === 'vibe') {
                    await page.evaluate('document.getElementById("ovnav-lead").click()');
                    sc = await waitScene(page, (s) => s.panel.panel === 'side', ikey + ' host trigger click opens', D);
                    await page.evaluate(`${FD}.querySelector('#oc-global-nav [data-oc-panel="main"]').click()`);
                    sc = await waitScene(page, (s) => s.panel.panel === 'main' && s.hostActiveId === 'ovnav-lead' && s.hostLead.expanded === 'false', ikey + ' close link closes', D);
                    assert.equal(sc.hostStates[sc.hostStates.length - 1].open, false, ikey + ': frame reports open false on close link');
                    assert.equal(sc.hostLead.expanded, 'false', ikey + ': host trigger expanded false after close link');
                    assert.equal(sc.header.toggleHidden, true, ikey + ': fallback still hidden while host active');
                }
            }
        }
        if (theme === 'vibe') {
            await setViewport(page, 390);
            await page.evaluate('window.__sendHostAck(false, false)');
            sc = await waitScene(page, (s) => s.header.toggleVisible && !s.header.toggleHidden, 'new host active:false shows fallback', D);
            assertHeaderFits(sc.header, 'new host active:false fallback', { expectToggle: true, theme });
            await page.evaluate('window.__sendHostAck(true, false)');
            await waitScene(page, (s) => s.header.toggleHidden, 'new host active:true hides fallback', D);
        }
    }
    sc = await readScene(page);
    assert.ok(sc.hostAcks.some((a) => a.active === true && a.triggerVisible === true), 'host acks active:true with its real trigger visible');
    assert.ok(sc.hostAcks.every((a) => a.active !== true || a.triggerVisible === true), 'no host active:true ack before its trigger is mounted and visible');
    assert.ok(sc.hostAcks.every((a) => a.keys === 'type,active,open'), 'ov-chat-sidebar-host message shape');
    await page.evaluate('document.getElementById("chat-frame").src = "/frame/settings"');
    sc = await waitScene(page, (s) => !s.hostLead.exists && s.hostStates && s.hostStates[s.hostStates.length - 1].available === false && s.hostStates[s.hostStates.length - 1].open === false, 'new host settings sidebar unavailable', { ms: 5000 });
    assert.equal(sc.hasToggle, false, 'new host settings: no sidebar opener in frame');
    assert.equal(sc.hasApp, true, 'new host settings: the Chat app is present');
    assert.ok(sc.hostStates.every((s) => s.keys === 'available,open,type'), 'settings keeps the sidebar message shape');
}

async function testNoJsDirect(browser, ctx) {

    const page = await h.openPage(browser, ctx, { width: 390, height: 844, js: false });
    try {
        await page.goto(base + '/', { maxMs: 500, quietMs: 40, minMs: 20 });
        await until(page, "document.readyState === 'complete' && document.querySelector('.oc-global-nav-toggle') && document.querySelector('.oc-global-nav-toggle').getBoundingClientRect().width >= 44", 5000, 'no-JS direct loaded');
        for (const width of [390, 1280]) {
            const key = 'no-JS direct signed-in ' + width + 'px';
            await setViewport(page, width);
            const sc = await readScene(page, 'document', 'document');
            assertHeaderFits(sc.header, key, { expectToggle: true, theme: null });
            assert.equal(sc.header.toggleExpanded, 'false', key + ': opener starts expanded false');
            assert.equal(sc.header.panel, 'main', key + ': main panel by default');
            assert.equal(sc.header.sideVisible, false, key + ': drawer closed by default');
        }
        await setViewport(page, 390);
        await clickAt(page, '.oc-global-nav-toggle');
        await until(page, "location.search === '?panel=side' && document.readyState === 'complete' && !!document.querySelector('[data-oc-app]')", 5000, 'no-JS link loads /?panel=side');
        await until(page, "document.querySelector('[data-oc-app]').getAttribute('data-oc-panel') === 'side'", 3000, 'no-JS server-rendered drawer open');
        let sc = await readScene(page, 'document', 'document');
        assert.equal(sc.header.togglePresent, true, 'no-JS: server-rendered opener stays in the header markup');
        assert.equal(sc.header.toggleExpanded, 'true', 'no-JS: server-rendered opener says expanded true');
        assert.equal(sc.header.toggleControlsLocal, true, 'no-JS: opener controls the local drawer');
        assert.equal(sc.header.panel, 'side', 'no-JS: link opens the sidebar panel');
        assert.equal(sc.header.sideVisible, true, 'no-JS: sidebar is visible without JavaScript');
        assert.ok(sc.header.sideWidth > 100, 'no-JS: sidebar has width');
        await setViewport(page, 1280);
        sc = await readScene(page, 'document', 'document');
        assertHeaderFits(sc.header, 'no-JS direct signed-in opened 1280px', { expectToggle: true, theme: null });
        assert.equal(sc.header.toggleExpanded, 'true', 'no-JS: opener says expanded true at 1280');
        assert.equal(sc.header.panel, 'side', 'no-JS: sidebar stays open at desktop width');
        assert.equal(sc.header.sideVisible, true, 'no-JS: sidebar visible at desktop width');
    } finally { await page.close(); }
}

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    base = `http://127.0.0.1:${server.address().port}`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-navbar-sidebar-'));
    const browser = await h.launch({ tmpDir, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    const ctx = await browser.newContext();
    let page;
    try {
        page = await h.openPage(browser, ctx, { width: 390, height: 844 });
        const errors = [];
        page.on('Runtime.exceptionThrown', (p) => { const d = p.exceptionDetails || {}; errors.push(String((d.exception && d.exception.description) || d.text || '')); });
        await testDirect(page);
        await testFallbackHost(page, 'legacy');
        await testFallbackHost(page, 'no-navbar');
        await testNewHost(page);
        await testNoJsDirect(browser, ctx);
        assert.deepEqual(errors, [], 'no uncaught page exceptions');
        console.log('chat-navbar-sidebar-chrome: server-rendered fallback and confirmed host/navbar openers work across direct, legacy, no-navbar, new hosts, restricted shells, no-JS, Paper/Vibe at 390/1280 with 44px targets, local aria-controls and host focus return');
    } finally {
        try { if (page) await page.close(); } catch (e) { /* closed */ }
        try { await ctx.dispose(); } catch (e) { /* closed */ }
        await browser.close(); server.close(); fs.rmSync(tmpDir, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exit(1); });
