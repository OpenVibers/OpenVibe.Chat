'use strict';
// 12-20 review of Chat #986:
// 1. The Global sidebar opener is server-rendered (a link to /?panel=side, working without JS), and in another site's
//    frame or direct openvibe.chat the shell keeps that in-frame fallback until a working host/navbar button confirms
//    it is mounted (ov-chat-sidebar-host active:true, or a confirmed direct OpenVibeNavbar.lead slot). Legacy embeds,
//    hosts with no navbar, restricted shells (server/channel) and direct openvibe.chat all keep a working opener.
// 2. Chat's own/fallback opener and its direct navbar lead stay >=44x44 at 390 and 1280 in Paper and Vibe; a host
//    trigger controls a local element in its own document (never Chat's inner drawer id), and closing the drawer
//    (Escape/close) makes Chat post ov-chat-sidebar open:false so the host returns focus to its trigger.
// 12-20 follow-up (Chat #993): the host fixture serves the host page on its own origin and runs the real published
// Shared mount (openvibe-shared/ov-chat-embed.js, OpenVibeNavbar) against Chat on a different origin: Chat's real
// /embed/app bootstrap, real guest/member Global (/) and Settings (/settings) pages, real token/session and theme/
// sidebar messages. Published openvibe-shared 4.478.0 predates Shared #953's host navbar lead and ack, so the 'host'
// fixture's host-side contract controller draws the real Shared navbar lead button through OpenVibeNavbar.lead and
// speaks the documented ov-chat-sidebar / ov-chat-sidebar-host / ov-chat-sidebar-toggle protocol. That exercises
// Chat's real ack, keyboard toggle, Escape/Close and host focus-return path until the pin picks up Shared #953.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
const frame = require('openvibe-shared/frame');
const sharedServe = require('openvibe-shared/serve');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { boot } = require('./helpers');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('chat-navbar-sidebar-chrome: skipped (no Chrome)'); process.exit(0); }

const ROOT = path.join(__dirname, '..');
const SHARED = path.dirname(require.resolve('openvibe-shared/package.json'));
const THEMES = {
    vibe: BUILTIN_THEMES.find((t) => t.id === 'vibe').variables,
    paper: BUILTIN_THEMES.find((t) => t.id === 'paper').variables,
};
const SCHEMES = { vibe: 'dark', paper: 'light' };
const OWNER = 'usr_01KKCNDTNGJF6J0A5T9F902Z8A';
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
// The test runner scales its own limit with OV_TEST_TIMEOUT_SCALE on a loaded machine; scale the browser waits too.
const TIMEOUT_SCALE = Math.min(10, Math.max(1, Number(process.env.OV_TEST_TIMEOUT_SCALE) || 1));
const scaleMs = (ms) => Math.round(ms * TIMEOUT_SCALE);
const until = async (p, expr, ms = 8000, label = '') => {
    const end = Date.now() + scaleMs(ms);
    while (Date.now() < end) {
        try { if (await p.evaluate(expr)) return; } catch (err) { /* navigation or frame replacing */ }
        await pause(20);
    }
    throw new Error((label ? label + ': ' : '') + 'Timed out: ' + expr);
};
const json = async (p, expr) => JSON.parse(await p.evaluate('JSON.stringify(' + expr + ')'));
const { freePort } = require('./helpers/free-port');

const NAV_LINKS = [{ label: 'Global chat', href: '/' }];
const navOpts = { mount: '#navbar-mount', service: 'chat', apiBase: 'https://openvibe.network', links: NAV_LINKS, dock: false, messages: false, recent: false, silentLogin: false, fedcm: false, notificationsRealtime: false, speculate: false };
// Deliberately test the legacy sidebar protocol on a host without the Shared menu.
const hostNavOpts = { ...navOpts, search: false, service: 'live', links: [{ label: 'Chat', href: '/chat' }] };

let hostOrigin = '';
let chatOrigin = '';
let memberToken = null;

function hostHtml({ mode, theme, shellKind, token, holdAck = false }) {
    const withNavbar = mode !== 'no-navbar';
    const hostBridge = mode === 'host';
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Live chat fixture</title>
<style>html,body{margin:0;height:100%;overflow:hidden}#navbar-mount{min-height:52px}#chat-region{min-height:200px}#box{height:${withNavbar ? 'calc(100vh - 52px)' : '100vh'};overflow:hidden}</style></head>
<body>
${withNavbar ? frame.serverNav({ name: 'Live', service: 'live', home: '/', links: [{ label: 'Chat', href: '/chat' }] }) : ''}
<div id="chat-region"><div id="box"></div></div>
<script src="/shared/ov-chat-embed.js"></script>
${withNavbar ? '<script src="/shared/navbar.js"></script><script src="/shared/nav-slots.js"></script>' : ''}
<script>
(function () {
    var ORIGIN = ${JSON.stringify(chatOrigin)};
    var ALL_THEMES = ${JSON.stringify(THEMES)};
    var ALL_SCHEMES = ${JSON.stringify(SCHEMES)};
    var themeName = ${JSON.stringify(theme)};
    var VARS = ALL_THEMES[themeName];
    var SCHEME = ALL_SCHEMES[themeName];
    var shellKind = ${JSON.stringify(shellKind)};
    var TOKEN = ${JSON.stringify(token)};
    var IS_HOST_BRIDGE = ${hostBridge ? 'true' : 'false'};
    var allVarNames = {};
    Object.keys(ALL_THEMES).forEach(function (name) { Object.keys(ALL_THEMES[name]).forEach(function (k) { allVarNames[k] = true; }); });
    function applyHostVars() {
        Object.keys(allVarNames).forEach(function (k) { try { document.documentElement.style.removeProperty(k); } catch (e) { /* styled */ } });
        for (var k in VARS) { if (Object.prototype.hasOwnProperty.call(VARS, k)) { try { document.documentElement.style.setProperty(k, VARS[k]); } catch (e) { /* styled */ } } }
        try { document.documentElement.style.colorScheme = SCHEME; } catch (e) { /* styled */ }
    }
    applyHostVars();
    ${withNavbar ? `try { OpenVibeNavbar.init(${JSON.stringify(hostNavOpts)}); } catch (e) { /* the Frame is optional */ }` : ''}
    window.__hostStates = [];
    window.__fallbacks = [];
    window.__hostAcks = [];
    window.__pendingHostAcks = [];
    window.__hostAckHold = ${holdAck ? 'true' : 'false'};
    window.__hostLead = null;
    window.__hostWasOpen = false;
    window.__hostEpoch = 0;

    function currentTrigger() { return document.getElementById('ovnav-lead'); }
    function triggerShown() {
        var el = currentTrigger();
        if (!el || !el.getClientRects().length) return false;
        var cs = getComputedStyle(el);
        return cs.display !== 'none' && cs.visibility !== 'hidden';
    }
    function postToChat(msg) {
        var handle = window.__handle;
        if (!handle || !handle.frame || !handle.frame.contentWindow) return;
        try { handle.frame.contentWindow.postMessage(msg, ORIGIN); } catch (e) { /* frame gone */ }
    }
    function sendHostAck(active, open, source) {
        window.__hostAcks.push({
            type: 'ov-chat-sidebar-host', active: !!active, open: !!open,
            triggerVisible: triggerShown(), keys: 'type,active,open', source: source || 'host',
        });
        postToChat({ type: 'ov-chat-sidebar-host', active: !!active, open: !!open });
    }
    function postHostAck(active, open, source) {
        if (window.__hostAckHold) {
            window.__pendingHostAcks.push(function () { sendHostAck(active, open, source); });
            return;
        }
        sendHostAck(active, open, source);
    }
    window.__releaseHostAcks = function () {
        window.__hostAckHold = false;
        var pending = window.__pendingHostAcks.slice();
        window.__pendingHostAcks = [];
        pending.forEach(function (fn) { fn(); });
    };
    function removeHostLead(note, ack) {
        window.__hostEpoch++;
        if (window.__hostLead) { try { window.__hostLead.remove(); } catch (e) { /* gone */ } window.__hostLead = null; }
        window.__hostWasOpen = false;
        if (ack) postHostAck(false, false, note || 'inactive');
    }
    function focusHostTrigger() {
        var el = currentTrigger();
        if (el && el.getClientRects().length) el.focus({ preventScroll: true });
    }
    function confirmHostLead(n, open, closed, epoch) {
        if (epoch !== window.__hostEpoch) return;
        if (triggerShown()) {
            postHostAck(true, open, 'lead-visible');
            if (closed) { window.__hostWasOpen = false; focusHostTrigger(); }
            return;
        }
        if ((n || 0) < 80) setTimeout(function () { confirmHostLead((n || 0) + 1, open, closed, epoch); }, 100);
        else postHostAck(false, false, 'lead-missing');
    }
    function handleHostSidebar(msg) {
        if (!msg.available) { removeHostLead('unavailable', true); return; }
        var open = !!msg.open;
        if (!window.__hostLead) {
            window.__hostLead = OpenVibeNavbar.lead({
                icon: 'sidebar', label: 'Chat navigation', controls: 'chat-region', expanded: open,
                onClick: function (e) {
                    if (e && typeof e.preventDefault === 'function') e.preventDefault();
                    postToChat({ type: 'ov-chat-sidebar-toggle' });
                },
            });
        } else {
            window.__hostLead.set({ expanded: open });
        }
        var closed = window.__hostWasOpen && !open;
        if (open) window.__hostWasOpen = true;
        confirmHostLead(0, open, closed, window.__hostEpoch);
    }
    window.__sendHostAck = function (active, open) { postHostAck(!!active, !!open, 'manual'); };

    window.addEventListener('message', function (e) {
        if (e.origin !== ORIGIN || !window.__handle || e.source !== window.__handle.frame.contentWindow || !e.data || typeof e.data !== 'object') return;
        if (e.data.type === 'ov-chat-hello') {
            if (IS_HOST_BRIDGE) removeHostLead('hello', true);
            return;
        }
        if (e.data.type === 'ov-chat-sidebar') {
            window.__hostStates.push({
                type: e.data.type, available: e.data.available, open: e.data.open,
                keys: Object.keys(e.data).sort().join(','),
            });
            if (IS_HOST_BRIDGE) handleHostSidebar(e.data);
        }
    });
    function mountChat(shell, path) {
        if (window.__handle) { try { window.__handle.destroy(); } catch (e) { /* gone */ } window.__handle = null; }
        window.__hostStates = [];
        if (IS_HOST_BRIDGE) { removeHostLead('remount', false); window.__hostAcks = []; window.__pendingHostAcks = []; }
        window.__handle = OpenVibeChatEmbed.mount(document.getElementById('box'), {
            base: ORIGIN,
            path: path || '/',
            shell: shell || shellKind,
            token: async function () { return TOKEN; },
            onFallback: function (why) { window.__fallbacks.push(why); },
        });
    }
    window.__setTheme = function (next) {
        if (!ALL_THEMES[next]) return;
        themeName = next; VARS = ALL_THEMES[next]; SCHEME = ALL_SCHEMES[next];
        applyHostVars();
        if (window.__handle) window.__handle.sendLook();
    };
    window.__setShell = function (next) {
        shellKind = next;
        mountChat(shellKind, '/');
    };
    mountChat(shellKind, '/');
})();
</script></body></html>`;
}

const server = http.createServer((req, res) => {
    const u = new URL(req.url, hostOrigin || 'http://x');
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
    if (p === '/host') {
        const rawMode = u.searchParams.get('mode') || 'legacy';
        const mode = rawMode === 'no-navbar' || rawMode === 'host' ? rawMode : 'legacy';
        const theme = u.searchParams.get('theme') === 'paper' ? 'paper' : 'vibe';
        const rawShell = u.searchParams.get('shell') || 'app';
        const shellKind = rawShell === 'server' || rawShell === 'channel' ? rawShell : 'app';
        const token = u.searchParams.get('session') === 'member' ? memberToken : null;
        const holdAck = u.searchParams.get('hold') === '1';
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(hostHtml({ mode, theme, shellKind, token, holdAck }));
    }
    // The host page never serves Chat pages, tokens or the bootstrap: those live on Chat's own origin only.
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
        head: true, height: hr.height, winWidth: win.innerWidth, headWidth: hr.width,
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

const directSceneExpr = `(() => {
    const doc = document;
    const ae = doc.activeElement;
    return {
        header: ${headerFacts('document')},
        panel: ${panelFacts('document')},
        frameLead: ${leadFacts('document')},
        docActiveId: ae && ae.id,
        docActiveClass: ae && typeof ae.className === 'string' ? ae.className : '',
        shellClass: doc.documentElement.className,
        hostReady: doc.readyState,
        pageOrigin: location.origin,
        pageHref: location.href,
        pagePath: location.pathname + location.search,
    };
})()`;

const hostSceneExpr = `(() => {
    const doc = document;
    const ae = doc.activeElement;
    const handle = window.__handle;
    const frameEl = handle && handle.frame;
    const rect = frameEl ? frameEl.getBoundingClientRect() : null;
    const src = frameEl ? frameEl.src : '';
    let srcOrigin = null;
    try { srcOrigin = src ? new URL(src).origin : null; } catch (err) { srcOrigin = null; }
    return {
        hostLead: ${leadFacts('document')},
        hostActiveId: ae && ae.id,
        hostActiveClass: ae && typeof ae.className === 'string' ? ae.className : '',
        hostStates: typeof window.__hostStates !== 'undefined' ? window.__hostStates : null,
        hostAcks: typeof window.__hostAcks !== 'undefined' ? window.__hostAcks : null,
        mountFallbacks: typeof window.__fallbacks !== 'undefined' ? window.__fallbacks.slice() : null,
        hostReady: doc.readyState,
        hostOrigin: location.origin,
        frameSrc: src,
        frameSrcOrigin: srcOrigin,
        frameRect: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
        handleReady: !!(handle && handle.wrap && handle.wrap.classList.contains('is-ready')),
        wrapConnected: !!(handle && handle.wrap && handle.wrap.isConnected),
    };
})()`;

const frameSceneExpr = `(() => {
    const doc = document;
    const ae = doc.activeElement;
    const bridgeState = (() => {
        try {
            return window.OVChatEmbedFrame && typeof window.OVChatEmbedFrame.hostSidebar === 'function'
                ? window.OVChatEmbedFrame.hostSidebar() : null;
        } catch (err) { return null; }
    })();
    const form = doc.querySelector('form.oc-settings');
    return {
        header: ${headerFacts('document')},
        panel: ${panelFacts('document')},
        frameLead: ${leadFacts('document')},
        docActiveId: ae && ae.id,
        docActiveClass: ae && typeof ae.className === 'string' ? ae.className : '',
        shellClass: doc.documentElement.className,
        frameReady: doc.readyState,
        frameOrigin: location.origin,
        frameHref: location.href,
        framePath: location.pathname + location.search,
        frameTitle: doc.title,
        embedOrigins: doc.documentElement.getAttribute('data-embed-origins'),
        hasToggle: !!doc.querySelector('.oc-global-nav-toggle'),
        hasApp: !!doc.querySelector('[data-oc-app]'),
        hasSettingsForm: !!form,
        settingsAction: form && form.getAttribute('action'),
        settingsYou: (() => { const el = doc.querySelector('.oc-you-names strong'); return el ? String(el.textContent || '').trim() : ''; })(),
        hasSettingsGear: !!doc.querySelector('a[href="/settings"][aria-label="Chat settings"]'),
        bodyText: doc.body ? String(doc.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 1200) : '',
        sidebarHost: bridgeState,
    };
})()`;

const contextsByPage = new WeakMap();
function trackFrameContexts(page) {
    const map = new Map();
    contextsByPage.set(page, map);
    page.on('Runtime.executionContextCreated', (p) => {
        const c = p && p.context;
        if (c && c.auxData && c.auxData.isDefault && c.auxData.frameId) map.set(c.auxData.frameId, c.id);
    });
    page.on('Runtime.executionContextDestroyed', (p) => {
        const id = p && p.executionContextId;
        if (id == null) return;
        for (const [frameId, ctxId] of map) if (ctxId === id) map.delete(frameId);
    });
}
async function chatFrame(page) {
    const { frameTree } = await page.send('Page.getFrameTree');
    const kids = frameTree.childFrames || [];
    const child = kids.find((f) => f.frame && /^http:\/\/(?:127\.0\.0\.1|localhost):/.test(f.frame.url || '')) || kids[0];
    return child ? child.frame : null;
}
async function frameEval(page, expr) {
    const frame = await chatFrame(page);
    if (!frame) throw new Error('no Chat iframe yet');
    const map = contextsByPage.get(page) || new Map();
    let contextId = map.get(frame.id);
    let isolated = false;
    if (!contextId) {
        const world = await page.send('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'ov-chat-test' });
        contextId = world.executionContextId;
        isolated = true;
    }
    let r;
    try {
        r = await page.send('Runtime.evaluate', { expression: expr, contextId, returnByValue: true, awaitPromise: true });
    } catch (err) {
        if (!isolated) {
            const world = await page.send('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'ov-chat-test' });
            r = await page.send('Runtime.evaluate', { expression: expr, contextId: world.executionContextId, returnByValue: true, awaitPromise: true });
        } else { throw err; }
    }
    if (r.exceptionDetails) {
        const d = r.exceptionDetails;
        throw new Error(String((d.exception && d.exception.description) || d.text || 'frame evaluate failed'));
    }
    return r.result ? r.result.value : undefined;
}
const frameJson = async (page, expr) => JSON.parse(await frameEval(page, 'JSON.stringify(' + expr + ')'));

const readScene = async (page) => {
    const host = await json(page, hostSceneExpr);
    const fr = await frameJson(page, frameSceneExpr);
    return {
        ...fr,
        hostLead: host.hostLead,
        hostActiveId: host.hostActiveId,
        hostActiveClass: host.hostActiveClass,
        hostStates: host.hostStates,
        hostAcks: host.hostAcks,
        mountFallbacks: host.mountFallbacks,
        hostReady: host.hostReady,
        hostOrigin: host.hostOrigin,
        frameSrc: host.frameSrc,
        frameSrcOrigin: host.frameSrcOrigin,
        frameRect: host.frameRect,
        handleReady: host.handleReady,
        wrapConnected: host.wrapConnected,
    };
};
const waitScene = async (page, check, label, { ms = 8000 } = {}) => {
    const end = Date.now() + scaleMs(ms);
    let last = null;
    while (Date.now() < end) {
        try {
            last = await readScene(page);
            if (check(last)) return last;
        } catch (err) { /* navigation or frame replacing */ }
        await pause(25);
    }
    throw new Error(label + ': Timed out waiting for scene; last=' + JSON.stringify(last));
};
const readDirect = (page) => json(page, directSceneExpr);
const waitDirect = async (page, check, label, ms = 8000) => {
    const end = Date.now() + scaleMs(ms);
    let last = null;
    while (Date.now() < end) {
        try {
            last = await readDirect(page);
            if (check(last)) return last;
        } catch (err) { /* navigation or context replacing */ }
        await pause(25);
    }
    throw new Error(label + ': Timed out waiting for direct scene; last=' + JSON.stringify(last));
};

const setViewport = async (p, width) => {
    await p.send('Emulation.setDeviceMetricsOverride', { width, height: width === 390 ? 844 : 900, deviceScaleFactor: 1, mobile: false });
};
const assertFrameNoOverflow = async (page, key) => {
    for (const width of [390, 1280]) {
        await setViewport(page, width);
        const facts = await frameJson(page, '({ innerWidth: window.innerWidth, clientWidth: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth, overflow: document.documentElement.scrollWidth - window.innerWidth })');
        assert.ok(facts.overflow <= 1, key + ' ' + width + 'px: page has no horizontal overflow: ' + JSON.stringify(facts));
    }
};

const KEYS = {
    Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
    Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
    Escape: { key: 'Escape', code: 'Escape', vk: 27, text: undefined },
};
const pressKey = async (p, key) => {
    const info = KEYS[key];
    const base = { key: info.key, code: info.code, windowsVirtualKeyCode: info.vk, nativeVirtualKeyCode: info.vk };
    await p.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, ...(info.text ? { text: info.text } : {}) });
    await p.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    await pause(30);
};
const clickAt = async (p, selector) => {
    const pt = await json(p, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    assert.ok(pt, 'click target exists: ' + selector);
    await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    await pause(40);
};
const clickFrameAt = async (page, selector) => {
    const rect = await json(page, '(() => { const h = window.__handle; const r = h && h.frame && h.frame.getBoundingClientRect(); return r ? { x: r.x, y: r.y } : null; })()');
    const pt = await frameJson(page, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height }; })()`);
    assert.ok(rect && pt && pt.width > 0 && pt.height > 0, 'frame click target is laid out: ' + selector);
    const x = rect.x + pt.x, y = rect.y + pt.y;
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    await pause(40);
};

function assertHeaderFits(hf, key, { expectToggle, theme, allowPanelSide = false }) {
    assert.equal(hf.head, true, key + ': Global toolbar exists');
    assert.ok(hf.height <= (hf.winWidth < 900 ? 100 : 56) && hf.oneLine && hf.toolsRight && hf.titleVisible && hf.headWidth <= hf.winWidth + 1 &&
        hf.overflow <= 1,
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

function assertCrossOriginBootstrap(sc, key) {
    assert.notEqual(sc.hostOrigin, sc.frameOrigin, key + ': iframe origin differs from host origin');
    assert.equal(sc.frameOrigin, chatOrigin, key + ': iframe runs on Chat origin');
    assert.equal(sc.frameSrcOrigin, chatOrigin, key + ': iframe src is on Chat origin');
    assert.ok(sc.frameSrc.includes('/embed/app?path='), key + ': iframe uses real /embed/app bootstrap: ' + sc.frameSrc);
    assert.equal(sc.embedOrigins, hostOrigin, key + ': Chat embedded page names the real host origin');
}

function assertHostLead(sc, key) {
    assertLead(sc.hostLead, key, { minSize: 20 });
    assert.equal(sc.hostLead.controls, 'chat-region', key + ': host trigger controls a host-local target, not the inner drawer');
    assert.equal(sc.hostLead.controlsTargetId, 'chat-region', key + ': host trigger controls the host frame region');
}

function assertHostMemberCell(sc, key, { theme, shellKind }) {
    assertCrossOriginBootstrap(sc, key);
    assertHostLead(sc, key);
    assertHeaderFits(sc.header, key, { expectToggle: false, theme });
    assert.equal(sc.header.togglePresent, true, key + ': server-rendered fallback opener stays in the Chat DOM');
    assert.equal(sc.header.toggleHidden, true, key + ': in-frame fallback stays hidden while host ack active');
    assert.equal(sc.header.toggleControls, 'oc-global-nav', key + ': hidden opener names the local Chat drawer');
    assert.equal(sc.header.toggleControlsLocal, true, key + ': hidden opener controls its local Chat drawer');
    assert.equal(sc.header.toggleTargetId, 'oc-global-nav', key + ': hidden opener points at its own drawer id');
    assert.ok(sc.shellClass.split(/\s+/).includes('oc-shell-' + shellKind), key + ': host shell look reached the frame');
    assert.equal(sc.handleReady, true, key + ': real Shared mount is ready');
    assert.deepEqual(sc.sidebarHost, { active: true, open: false }, key + ': Chat acknowledges active host with the drawer closed');
    assert.equal(sc.hostLead.expanded, 'false', key + ': host trigger expanded false while closed');
    assert.equal(sc.panel.panel, 'main', key + ': Global stays on the main panel');
    assert.equal(sc.panel.sideVisible, false, key + ': sidebar hidden while closed');
}

async function assertHostMemberKeyboard(page, key, { theme, shellKind }) {
    await setViewport(page, 390);
    await page.evaluate('document.getElementById("ovnav-lead").focus()');
    await pressKey(page, 'Enter');
    let sc = await waitScene(page, (s) => s.panel.panel === 'side' && s.hostLead.expanded === 'true' &&
        s.hostStates && s.hostStates.length > 0 && s.hostStates[s.hostStates.length - 1].open === true,
        key + ' Enter opens', { ms: 5000 });
    assert.equal(sc.panel.panel, 'side', key + ': Enter on the host trigger opens the frame drawer');
    assert.equal(sc.panel.sideVisible, true, key + ': frame drawer visible');
    assert.ok(sc.panel.sideWidth > 100, key + ': frame drawer has width: ' + sc.panel.sideWidth);
    assert.ok(sc.panel.focusInSide || sc.panel.focusRail, key + ': focus moves into the frame drawer');
    if (shellKind === 'app') assert.equal(sc.panel.focusRail, true, key + ': opening focuses the Global rail in the app shell');
    else assert.equal(sc.panel.focusInSide, true, key + ': opening focuses the visible drawer in the restricted shell');
    assert.equal(sc.hostLead.expanded, 'true', key + ': host trigger aria-expanded true while open');
    assert.equal(sc.hostStates[sc.hostStates.length - 1].available, true, key + ': frame stays available');
    assert.equal(sc.header.toggleHidden, true, key + ': in-frame fallback stays hidden while host active');
    await pressKey(page, 'Escape');
    sc = await waitScene(page, (s) => s.panel.panel === 'main' && s.hostActiveId === 'ovnav-lead' &&
        s.hostLead.expanded === 'false' && s.hostStates && s.hostStates.length > 0 && s.hostStates[s.hostStates.length - 1].open === false,
        key + ' Escape closes and returns focus', { ms: 5000 });
    assert.equal(sc.panel.panel, 'main', key + ': Escape inside the frame closes the drawer');
    assert.equal(sc.panel.sideVisible, false, key + ': Escape: frame sidebar hidden');
    assert.equal(sc.hostActiveId, 'ovnav-lead', key + ': Escape returns focus to the host navbar trigger');
    assert.equal(sc.hostLead.expanded, 'false', key + ': host trigger aria-expanded false after Escape');
    assert.equal(sc.header.toggleHidden, true, key + ': host trigger Escape: fallback stays hidden while host active');
    assert.equal(sc.hostStates[sc.hostStates.length - 1].open, false, key + ': Chat reports open false on Escape');
    assertHeaderFits(sc.header, key + ' after Escape', { expectToggle: false, theme });
    return sc;
}

async function signInDirect(page, token) {
    await page.send('Network.setCookie', { name: 'ov_token', value: token, url: chatOrigin + '/', path: '/', httpOnly: true });
}

async function newTestPage(browser, ctx, errors, opts = {}) {
    const page = await h.openPage(browser, ctx, { width: 390, height: 844, ...opts });
    trackFrameContexts(page);
    page.on('Runtime.exceptionThrown', (p) => {
        const d = p.exceptionDetails || {};
        const text = String((d.exception && d.exception.description) || d.text || '');
        // Headless Chrome reports an unhandled cross-document view transition abort while real Chat pages move between
        // the Shared kit pages (the same Chrome-only "ViewTransition opt-in disabled" abort Shared's navbar notes).
        if (/Transition was aborted because of invalid state\. ViewTransition opt-in disabled/.test(text)) return;
        errors.push(text);
    });
    await page.send('Network.clearBrowserCookies').catch(() => {});
    return page;
}

// Direct pages lacking a Shared menu retain the former sidebar lead fallback.
// The supported primary path is covered by global-uses-shared-menu-chrome.
async function testDirectWithoutSharedMenu(page) {
    await signInDirect(page, memberToken);
    await setViewport(page, 390);
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: "try { localStorage.setItem('ov_display', JSON.stringify({ seasonal: 'off' })); } catch (err) { /* storage */ }; document.addEventListener('DOMContentLoaded', () => { if (window.__OV_PAGE?.navbar) window.__OV_PAGE.navbar.search = false; });" });
    // Warm Shared's slot script at the exact hashed URL in this origin's cache: on a loaded machine the async
    // nav-slots.js load can outlast Chat's bounded direct-lead confirmation retry even though production loads it in
    // milliseconds.
    const slotUrl = chatOrigin + sharedServe.url('nav-slots.js');
    await page.goto(slotUrl, { maxMs: 500, quietMs: 40, minMs: 20 });
    await until(page, "location.pathname === '/shared/nav-slots.js' && document.readyState === 'complete'", 8000, 'Shared nav-slots cached');
    await page.goto(chatOrigin + '/', { maxMs: 500, quietMs: 40, minMs: 20 });
    await waitDirect(page, (s) => s.hostReady === 'complete' && s.frameLead.visible && s.frameLead.width >= 44 && s.header.toggleHidden, 'direct lead confirmed', 45000);
    assert.equal(await page.evaluate('location.origin'), chatOrigin);
    for (const theme of ['vibe', 'paper']) {
        if (theme === 'paper') {
            await page.evaluate(`window.OpenVibeThemeLoader.applyVars(${JSON.stringify(THEMES.paper)})`);
            await waitDirect(page, (s) => s.header.themeBg === THEMES.paper['--bg-secondary'], 'direct paper theme', 4000);
        }
        for (const width of [390, 1280]) {
            const key = 'direct ' + theme + ' ' + width + 'px';
            await setViewport(page, width);
            let sc = await readDirect(page);
            assertHeaderFits(sc.header, key, { expectToggle: false, theme });
            assert.equal(sc.header.toggleHidden, true, key + ': the duplicate header opener hides only after the direct navbar lead is confirmed');
            assertLead(sc.frameLead, key);
            assert.equal(sc.frameLead.controls, 'oc-global-nav', key + ': direct lead controls the Chat drawer in the same document');
            if (width === 390 && theme === 'vibe') {
                await page.evaluate('document.getElementById("ovnav-lead").focus()');
                await pressKey(page, 'Enter');
                sc = await waitDirect(page, (s) => s.panel.panel === 'side' && s.frameLead.expanded === 'true', key + ' lead Enter opens', 4000);
                assert.equal(sc.panel.panel, 'side', key + ': Enter on the navbar lead opens Global navigation');
                assert.equal(sc.panel.sideVisible, true, key + ': Global sidebar is shown');
                assert.ok(sc.panel.sideWidth > 100, key + ': Global sidebar has width: ' + sc.panel.sideWidth);
                assert.equal(sc.panel.focusRail, true, key + ': opening focuses the Global rail');
                assert.equal(sc.frameLead.expanded, 'true', key + ': lead expanded follows the open drawer');
                await pressKey(page, 'Escape');
                sc = await waitDirect(page, (s) => s.panel.panel === 'main' && s.docActiveId === 'ovnav-lead', key + ' Escape closes direct', 4000);
                assert.equal(sc.panel.panel, 'main', key + ': Escape closes the direct drawer');
                assert.equal(sc.panel.sideVisible, false, key + ': sidebar hidden after close');
                assert.equal(sc.docActiveId, 'ovnav-lead', key + ': Escape returns focus to the direct navbar lead');
                assert.equal(sc.frameLead.expanded, 'false', key + ': direct lead expanded false after close');
            }
        }
    }
}

async function testEmbeddedFallback(browser, ctx, errors, mode) {
    const page = await newTestPage(browser, ctx, errors);
    try {
        await setViewport(page, 390);
        await page.goto(hostOrigin + '/host?mode=' + mode + '&theme=vibe&shell=app&session=guest', { maxMs: 500, quietMs: 40, minMs: 20 });
        let sc = await waitScene(page, (s) => s.frameReady === 'complete' && s.hostReady === 'complete' && s.framePath === '/' &&
            s.hostOrigin === hostOrigin && s.frameOrigin === chatOrigin && s.header.head && s.header.oneLine && s.header.height <= (s.header.winWidth < 900 ? 100 : 56) &&
            s.header.toggleVisible && !s.header.toggleHidden && s.header.toggleRect && s.header.toggleRect.width >= 44 &&
            s.header.themeBg === THEMES.vibe['--bg-secondary'] &&
            s.hostStates && s.hostStates.length > 0 && s.hostStates[s.hostStates.length - 1].available === true,
            mode + ' cross-origin host loaded', { ms: 30000 });
        assertCrossOriginBootstrap(sc, mode);
        assert.equal(sc.hasApp, true, mode + ': real Chat Global page loaded');
        assert.equal(sc.hasSettingsGear, false, mode + ': guest Global has no member settings gear');
        if (mode === 'legacy') {
            for (const width of [390, 400]) {
                await setViewport(page, width);
                const g = await frameJson(page, `(() => {
                    // Main's one-line strip (#1194): the label, the moment turning over, and at its end Full day (the archive's day) or Timeline.
                    const nav = document.querySelector('.oc-embedded .oc-global-dayline');
                    const today = nav.querySelector('[data-oc-quiet-entry]:not([hidden]) .oc-global-dayline-label'), more = nav.querySelector('.oc-global-quiet-more');
                    const box = nav.getBoundingClientRect(), l = today.getBoundingClientRect(), r = more.getBoundingClientRect();
                    return { width: innerWidth, left: l.left - box.left, right: box.right - r.right,
                        today: today.textContent, more: more.textContent, visible: l.width > 0 && r.width > 0 && l.left >= 0 && r.right <= innerWidth,
                        overflow: document.documentElement.scrollWidth - innerWidth };
                })()`);
                assert.ok(Math.abs(g.width - width) <= 1, 'the embedded Global viewport is ' + width + ': ' + JSON.stringify(g));
                assert.ok(g.today === 'Today' && ['Full day', 'Timeline'].includes(g.more), 'the strip says Today and ends in Full day (the archive) or Timeline: ' + JSON.stringify(g));
                assert.ok(g.visible && g.left >= 12 && g.right >= 12 && g.overflow <= 1,
                    'Today and the strip\'s end keep the topic gutter, and nothing is wider than the frame: ' + JSON.stringify(g));
            }
            await setViewport(page, 390);
        }
        // #1169: a guest writes in Global, so the page says what they are called and where to sign in to pick a name.
        assert.match(sc.bodyText, /You chat as (anon\d+|an anon)\. Sign in to pick a name\./, mode + ': real guest chat page shows sign-in affordance');
        assert.equal(sc.header.toggleVisible, true, mode + ': in-frame fallback opener is visible before any host ack');
        assert.equal(sc.header.toggleHidden, false, mode + ': in-frame fallback opener is not hidden without a host ack');
        assert.deepEqual(sc.hostAcks, [], mode + ': legacy/no-navbar host sends no host acknowledgment');
        assert.equal(sc.hostLead.exists, false, mode + ': no host navbar trigger without the host bridge');
        assert.equal(sc.handleReady, true, mode + ': the real Shared mount became ready');
        assert.equal(sc.header.panel, 'main');
        if (mode === 'no-navbar') {
            assert.equal(await page.evaluate('!!document.querySelector(".openvibe-navbar, #navbar-mount")'), false, 'no-navbar host has no navbar in its own document');
        } else {
            assert.equal(await page.evaluate('!!document.querySelector(".openvibe-navbar")'), true, 'legacy host has its real Shared navbar');
            await pause(200);
            sc = await readScene(page);
            assert.equal(sc.hostLead.exists, false, 'legacy host mounts no sidebar trigger without the host ack');
        }
        let currentShell = 'app';
        let currentTheme = 'vibe';
        for (const shellKind of ['app', 'server', 'channel']) {
            if (shellKind !== currentShell) {
                await page.evaluate(`window.__setShell(${JSON.stringify(shellKind)})`);
                sc = await waitScene(page, (s) => s.frameReady === 'complete' && s.hostReady === 'complete' && s.framePath === '/' &&
                    s.header.head && s.header.oneLine && s.header.height <= (s.header.winWidth < 900 ? 100 : 56) && s.header.themeBg === THEMES[currentTheme]['--bg-secondary'] &&
                    s.shellClass.split(/\s+/).includes('oc-shell-' + shellKind) && s.handleReady &&
                    s.hostStates && s.hostStates.length > 0 && s.hostStates[s.hostStates.length - 1].available === true,
                    mode + ' host ' + currentTheme + ' shell ' + shellKind, { ms: 30000 });
                currentShell = shellKind;
            }
            for (const theme of ['vibe', 'paper']) {
                if (theme !== currentTheme) {
                    await page.evaluate(`window.__setTheme(${JSON.stringify(theme)})`);
                    sc = await waitScene(page, (s) => s.header.themeBg === THEMES[theme]['--bg-secondary'] &&
                        s.header.oneLine && s.header.height <= (s.header.winWidth < 900 ? 100 : 56), mode + ' host ' + theme + ' theme', { ms: 8000 });
                    currentTheme = theme;
                }
                for (const width of [390, 1280]) {
                    const key = mode + ' host ' + theme + ' ' + shellKind + ' ' + width + 'px';
                    await setViewport(page, width);
                    sc = await waitScene(page, (s) => s.header.head && s.header.oneLine && s.header.height <= (s.header.winWidth < 900 ? 100 : 56) &&
                        s.frameReady === 'complete', key + ' settled', { ms: 8000 });
                    assertCrossOriginBootstrap(sc, key);
                    assertHeaderFits(sc.header, key, { expectToggle: true, theme });
                    assert.ok(sc.shellClass.split(/\s+/).includes('oc-shell-' + shellKind), key + ': host shell look reached the stripped frame');
                    assert.equal(sc.header.toggleExpanded, 'false', key + ': opener starts expanded false');
                    assert.equal(sc.panel.panel, 'main', key + ': Global starts on the main panel');
                    assert.equal(sc.panel.sideVisible, false, key + ': sidebar starts closed');
                    assert.equal(sc.hostLead.exists, false, key + ': no host navbar trigger without the host bridge');
                    assert.equal(sc.hasApp, true, key + ': real Chat Global page loaded');
                }
                if (theme === 'vibe' && (shellKind === 'app' || (mode === 'legacy' && shellKind === 'channel'))) {
                    const ikey = mode + ' guest host vibe ' + shellKind + ' 390px in-frame fallback';
                    await setViewport(page, 390);
                    await frameEval(page, "document.querySelector('.oc-global-nav-toggle').focus()");
                    await pressKey(page, 'Enter');
                    sc = await waitScene(page, (s) => s.panel.panel === 'side' && s.header.toggleExpanded === 'true' &&
                        s.hostStates && s.hostStates.length > 0 && s.hostStates[s.hostStates.length - 1].open === true,
                        ikey + ' Enter opens', { ms: 5000 });
                    assert.equal(sc.panel.panel, 'side', ikey + ': Enter opens the drawer');
                    assert.equal(sc.panel.sideVisible, true, ikey + ': drawer shown');
                    assert.ok(sc.panel.sideWidth > 100, ikey + ': drawer has width');
                    assert.ok(sc.panel.focusInSide || sc.panel.focusRail, ikey + ': focus moves into the open drawer');
                    if (shellKind === 'app') assert.equal(sc.panel.focusRail, true, ikey + ': opening focuses the Global rail');
                    else assert.equal(sc.panel.focusInSide, true, ikey + ': opening focuses the visible drawer in the restricted shell');
                    assert.equal(sc.header.toggleExpanded, 'true', ikey + ': opener aria-expanded true while open');
                    assert.equal(sc.hostStates[sc.hostStates.length - 1].available, true, ikey + ': Chat stays available while open');
                    await pressKey(page, 'Escape');
                    sc = await waitScene(page, (s) => s.panel.panel === 'main' && s.panel.focusIsToggle &&
                        s.hostStates && s.hostStates.length > 0 && s.hostStates[s.hostStates.length - 1].open === false,
                        ikey + ' Escape closes', { ms: 5000 });
                    assert.equal(sc.panel.focusIsToggle, true, ikey + ': Escape returns focus to the in-frame fallback opener');
                    assertHeaderFits(sc.header, ikey, { expectToggle: true, theme });
                    assert.equal(sc.header.toggleExpanded, 'false', ikey + ': opener aria-expanded false after close');
                    assert.equal(sc.hostStates[sc.hostStates.length - 1].open, false, ikey + ': Chat reports open false on Escape');
                    await frameEval(page, "document.querySelector('.oc-global-nav-toggle').focus()");
                    await pressKey(page, 'Enter');
                    await waitScene(page, (s) => s.panel.panel === 'side' && s.header.toggleExpanded === 'true', ikey + ' reopen for Close', { ms: 5000 });
                    await clickFrameAt(page, '.oc-global-nav-head [data-oc-panel="main"]');
                    sc = await waitScene(page, (s) => s.panel.panel === 'main' && s.panel.focusIsToggle &&
                        s.hostStates && s.hostStates.length > 0 && s.hostStates[s.hostStates.length - 1].open === false,
                        ikey + ' Close link closes', { ms: 5000 });
                    assert.equal(sc.panel.focusIsToggle, true, ikey + ': Close inside the frame returns focus to the in-frame fallback opener');
                    assert.equal(sc.header.toggleExpanded, 'false', ikey + ': opener aria-expanded false after Close');
                    assert.equal(sc.hostStates[sc.hostStates.length - 1].open, false, ikey + ': Chat reports open false on Close');
                }
            }
        }
        sc = await readScene(page);
        assert.ok(sc.hostStates.length > 0, mode + ' host records real Chat sidebar messages');
        assert.ok(sc.hostStates.every((s) => s.keys === 'available,open,type'), mode + ' host: ov-chat-sidebar carries exactly available/open');
        assert.equal(sc.hostStates[sc.hostStates.length - 1].available, true, mode + ' host: any fresh page announces Global sidebar available');
        assert.deepEqual(sc.mountFallbacks, [], mode + ' host: the real Shared mount never fell back');
        await page.evaluate('window.__handle.open("/settings")');
        sc = await waitScene(page, (s) => s.frameReady === 'complete' && s.framePath === '/settings' &&
            /Sign in to change your chat settings/.test(s.frameTitle) && s.frameOrigin === chatOrigin &&
            !s.hasApp && !s.hasToggle && s.hostReady === 'complete' && s.handleReady,
            mode + ' guest opens real Settings route', { ms: 30000 });
        assertCrossOriginBootstrap(sc, mode + ' guest settings');
        assert.equal(sc.hasApp, false, mode + ' guest settings is the real signed-out gate, not the app shell');
        assert.equal(sc.hasToggle, false, mode + ' guest settings has no sidebar opener');
        assert.equal(sc.hostLead.exists, false, mode + ' guest settings has no host trigger');
        assert.equal(sc.handleReady, true, mode + ' guest settings mount stayed ready');
        assert.deepEqual(sc.mountFallbacks, [], mode + ' guest settings: real Shared mount never fell back');
        await assertFrameNoOverflow(page, mode + ' guest settings');
    } finally {
        await page.close();
    }
}

async function testHostTriggerHooks(browser, ctx, errors) {
    const page = await newTestPage(browser, ctx, errors);
    try {
        await setViewport(page, 390);
        await page.goto(hostOrigin + '/host?mode=host&theme=vibe&shell=app&session=member&hold=1', { maxMs: 500, quietMs: 40, minMs: 20 });
        // Hold the host's first active acknowledgment so the in-frame fallback visibility is checked before it arrives.
        let sc = await waitScene(page, (s) => s.frameReady === 'complete' && s.hostReady === 'complete' && s.framePath === '/' &&
            s.hostOrigin === hostOrigin && s.frameOrigin === chatOrigin && s.header.head && s.header.oneLine && s.header.height <= (s.header.winWidth < 900 ? 100 : 56) &&
            s.hostLead.exists && s.hostLead.visible && s.header.themeBg === THEMES.vibe['--bg-secondary'] &&
            s.hostStates && s.hostStates.length > 0 && s.hostStates[s.hostStates.length - 1].available === true &&
            s.sidebarHost && s.sidebarHost.active === false && s.sidebarHost.open === false &&
            s.header.toggleVisible && !s.header.toggleHidden && s.handleReady && s.hostAcks && s.hostAcks.length === 0,
            'host bridge member Global loaded before host ack', { ms: 30000 });
        assertCrossOriginBootstrap(sc, 'host member before host ack');
        assert.equal(sc.hasApp, true, 'host member before host ack: real Chat Global page loaded');
        assert.equal(sc.hasSettingsGear, true, 'host member before host ack: signed-in Chat Global has the settings gear');
        assert.equal(sc.handleReady, true, 'host member before host ack: real Shared mount became ready');
        assertHostLead(sc, 'host member before host ack');
        assertHeaderFits(sc.header, 'host member before host ack', { expectToggle: true, theme: 'vibe' });
        assert.equal(sc.header.toggleHidden, false, 'host member before host ack: Chat keeps its in-frame opener visible');
        assert.equal(sc.header.toggleControlsLocal, true, 'host member before host ack: opener controls its local Chat drawer');
        assert.equal(sc.header.toggleTargetId, 'oc-global-nav', 'host member before host ack: opener points at its own drawer id');
        assert.equal(sc.panel.panel, 'main', 'host member before host ack: drawer starts closed');
        assert.equal(sc.panel.sideVisible, false, 'host member before host ack: sidebar hidden while closed');
        assert.equal(sc.hostAcks.length, 0, 'host member before host ack: no active acknowledgment has arrived yet');

        await page.evaluate('window.__releaseHostAcks()');
        sc = await waitScene(page, (s) => s.frameReady === 'complete' && s.hostReady === 'complete' && s.framePath === '/' &&
            s.hostOrigin === hostOrigin && s.frameOrigin === chatOrigin && s.header.head && s.header.oneLine && s.header.height <= (s.header.winWidth < 900 ? 100 : 56) &&
            s.hostLead.exists && s.hostLead.visible && s.header.toggleHidden && s.header.themeBg === THEMES.vibe['--bg-secondary'] &&
            s.hostStates && s.hostStates.length > 0 && s.hostStates[s.hostStates.length - 1].available === true &&
            s.hostAcks && s.hostAcks.length > 0 && s.hostAcks[s.hostAcks.length - 1].active === true &&
            s.sidebarHost && s.sidebarHost.active === true && s.sidebarHost.open === false,
            'host bridge member Global loaded', { ms: 30000 });
        assertCrossOriginBootstrap(sc, 'host member');
        assert.equal(sc.hasApp, true, 'host member: real Chat Global page loaded');
        assert.equal(sc.hasSettingsGear, true, 'host member: signed-in Chat Global has the settings gear');
        assert.equal(sc.handleReady, true, 'host member: real Shared mount became ready');
        assertHostLead(sc, 'host member initial');
        assert.equal(await frameEval(page, '!document.getElementById("chat-region")'), true, 'host trigger target id is not inside the Chat frame');
        assertHeaderFits(sc.header, 'host member initial', { expectToggle: false, theme: 'vibe' });
        assert.equal(sc.header.togglePresent, true, 'host member: server-rendered fallback opener stays in the Chat DOM');
        assert.equal(sc.header.toggleHidden, true, 'host member: Chat hides its in-frame opener only after the host active:true ack');
        assert.equal(sc.header.toggleControlsLocal, true, 'host member: hidden opener still controls its local Chat drawer');
        assert.equal(sc.header.toggleTargetId, 'oc-global-nav', 'host member: hidden opener points at its own drawer id');
        assert.ok(sc.shellClass.split(/\s+/).includes('oc-shell-app'), 'host member: host app shell look reached the frame');
        assert.deepEqual(sc.sidebarHost, { active: true, open: false }, 'Chat consumes the host active/open ack and updates its state');
        assert.equal(sc.panel.panel, 'main', 'host member: drawer starts closed');
        assert.equal(sc.panel.sideVisible, false, 'host member: sidebar hidden while closed');
        assert.ok(sc.hostStates.every((s) => s.keys === 'available,open,type'), 'host member: ov-chat-sidebar message shape');
        assert.ok(sc.hostAcks.every((a) => a.keys === 'type,active,open'), 'host member: ov-chat-sidebar-host message shape');
        assert.ok(sc.hostAcks.every((a) => a.active !== true || a.triggerVisible === true), 'host member: no host active:true ack before its trigger is mounted and visible');
        assert.ok(sc.hostAcks.some((a) => a.active === true && a.triggerVisible === true), 'host member: host acks active:true with its trigger visible');
        assert.equal(await page.evaluate("(() => { const l = document.getElementById('ovnav-lead'); const t = l && document.getElementById(l.getAttribute('aria-controls')); return !!(t && t.ownerDocument === document); })()"), true, 'host member: host trigger aria-controls is a local host element');
        assert.equal(sc.hostLead.expanded, 'false', 'host member: host trigger starts expanded false');

        // Theme/width matrix on the real cross-origin member page, with the same host bridge state.
        await setViewport(page, 1280);
        sc = await waitScene(page, (s) => s.header.themeBg === THEMES.vibe['--bg-secondary'] && s.frameOrigin === chatOrigin &&
            s.header.head && s.header.oneLine && s.header.height <= (s.header.winWidth < 900 ? 100 : 56) && s.header.toggleHidden, 'host member vibe 1280', { ms: 5000 });
        assertHostMemberCell(sc, 'host member vibe app 1280px', { theme: 'vibe', shellKind: 'app' });
        await page.evaluate('window.__setTheme("paper")');
        sc = await waitScene(page, (s) => s.header.themeBg === THEMES.paper['--bg-secondary'] && s.header.toggleHidden &&
            s.header.head && s.header.oneLine && s.header.height <= (s.header.winWidth < 900 ? 100 : 56) && s.hostLead.visible &&
            s.sidebarHost && s.sidebarHost.active === true && s.sidebarHost.open === false, 'host member paper theme', { ms: 5000 });
        for (const width of [390, 1280]) {
            await setViewport(page, width);
            const key = 'host member paper app ' + width + 'px';
            sc = await waitScene(page, (s) => s.header.head && s.header.oneLine && s.header.height <= (s.header.winWidth < 900 ? 100 : 56) &&
                s.frameReady === 'complete' && s.header.toggleHidden, key + ' settled', { ms: 8000 });
            assertHostMemberCell(sc, key, { theme: 'paper', shellKind: 'app' });
        }
        await assertHostMemberKeyboard(page, 'host member paper app 390px', { theme: 'paper', shellKind: 'app' });
        await setViewport(page, 390);
        await page.evaluate('window.__setTheme("vibe")');
        await waitScene(page, (s) => s.header.themeBg === THEMES.vibe['--bg-secondary'] && s.hostLead.visible &&
            s.header.toggleHidden, 'host member back to vibe', { ms: 5000 });

        // Chat's acknowledgement handling: active:false restores the in-frame opener; active:true/open fields update state.
        await page.evaluate('window.__sendHostAck(false, false)');
        sc = await waitScene(page, (s) => s.header.toggleVisible && !s.header.toggleHidden &&
            s.sidebarHost && s.sidebarHost.active === false && s.sidebarHost.open === false, 'host ack active:false restores opener', { ms: 5000 });
        assertHeaderFits(sc.header, 'host member ack active:false', { expectToggle: true, theme: 'vibe' });
        assert.deepEqual(sc.sidebarHost, { active: false, open: false }, 'Chat restores its in-frame opener and state on active:false');
        assert.equal(sc.hostStates[sc.hostStates.length - 1].available, true, 'Chat keeps announcing Global available while host inactive');
        await page.evaluate('window.__sendHostAck(true, true)');
        sc = await waitScene(page, (s) => s.header.toggleHidden && s.sidebarHost &&
            s.sidebarHost.active === true && s.sidebarHost.open === true, 'host ack active:true open:true updates state', { ms: 5000 });
        assert.deepEqual(sc.sidebarHost, { active: true, open: true }, 'Chat consumes active:true and open:true from ov-chat-sidebar-host');
        assert.equal(sc.header.toggleHidden, true, 'Chat hides its opener again on active:true');
        await page.evaluate('window.__sendHostAck(true, false)');
        sc = await waitScene(page, (s) => s.sidebarHost && s.sidebarHost.active === true && s.sidebarHost.open === false && s.header.toggleHidden, 'host ack active:true open:false updates state', { ms: 5000 });
        assert.deepEqual(sc.sidebarHost, { active: true, open: false }, 'Chat consumes active:true and open:false from ov-chat-sidebar-host');
        assert.equal(sc.header.toggleHidden, true, 'Chat keeps opener hidden on active:true open:false');
        assert.ok(sc.hostAcks.some((a) => a.source === 'manual' && a.active === false && a.open === false), 'host recorded the inactive ack');
        assert.ok(sc.hostAcks.some((a) => a.source === 'manual' && a.active === true && a.open === true), 'host recorded the active/open ack');

        // Real Shared navbar button keyboard activation: Enter opens, Escape returns focus to the host trigger.
        await page.evaluate('document.getElementById("ovnav-lead").focus()');
        await pressKey(page, 'Enter');
        sc = await waitScene(page, (s) => s.panel.panel === 'side' && s.hostLead.expanded === 'true' &&
            s.hostStates && s.hostStates.length > 0 && s.hostStates[s.hostStates.length - 1].open === true,
            'host member Enter opens', { ms: 5000 });
        assert.equal(sc.panel.panel, 'side', 'Enter on the real Shared host trigger opens the drawer');
        assert.equal(sc.panel.sideVisible, true, 'host trigger Enter: frame drawer visible');
        assert.ok(sc.panel.sideWidth > 100, 'host trigger Enter: drawer has width: ' + sc.panel.sideWidth);
        assert.ok(sc.panel.focusInSide || sc.panel.focusRail, 'host trigger Enter: focus moves into the frame drawer');
        assert.equal(sc.panel.focusRail, true, 'host trigger Enter: opening focuses the Global rail');
        assert.equal(sc.hostLead.expanded, 'true', 'host trigger aria-expanded true while open');
        assert.equal(sc.hostStates[sc.hostStates.length - 1].available, true, 'host trigger Enter: Chat stays available');
        assert.equal(sc.header.toggleHidden, true, 'host trigger Enter: in-frame fallback stays hidden while host active');
        await pressKey(page, 'Escape');
        sc = await waitScene(page, (s) => s.panel.panel === 'main' && s.hostActiveId === 'ovnav-lead' &&
            s.hostLead.expanded === 'false' && s.hostStates && s.hostStates.length > 0 && s.hostStates[s.hostStates.length - 1].open === false,
            'host member Escape closes and returns focus', { ms: 5000 });
        assert.equal(sc.panel.panel, 'main', 'Escape inside the frame closes the drawer');
        assert.equal(sc.panel.sideVisible, false, 'Escape: frame sidebar hidden');
        assert.equal(sc.hostActiveId, 'ovnav-lead', 'Escape returns focus to the host navbar trigger');
        assert.equal(sc.hostLead.expanded, 'false', 'host trigger aria-expanded false after Escape');
        assertHeaderFits(sc.header, 'host member after Escape', { expectToggle: false, theme: 'vibe' });
        assert.equal(sc.header.toggleHidden, true, 'host trigger Escape: fallback stays hidden while host active');
        assert.equal(sc.hostStates[sc.hostStates.length - 1].open, false, 'Chat reports open false on Escape');

        // Space on the real Shared host trigger also opens; Close inside the frame returns focus to the host trigger.
        await page.evaluate('document.getElementById("ovnav-lead").focus()');
        await pressKey(page, 'Space');
        sc = await waitScene(page, (s) => s.panel.panel === 'side' && s.hostLead.expanded === 'true' &&
            s.hostStates && s.hostStates.length > 0 && s.hostStates[s.hostStates.length - 1].open === true,
            'host member Space opens', { ms: 5000 });
        assert.equal(sc.panel.panel, 'side', 'Space on the real Shared host trigger opens the drawer');
        assert.equal(sc.panel.sideVisible, true, 'host trigger Space: frame drawer visible');
        assert.ok(sc.panel.focusInSide || sc.panel.focusRail, 'host trigger Space: focus moves into the frame drawer');
        assert.equal(sc.hostLead.expanded, 'true', 'host trigger aria-expanded true after Space');
        assert.equal(sc.header.toggleHidden, true, 'host trigger Space: in-frame fallback stays hidden while host active');
        await clickFrameAt(page, '.oc-global-nav-head [data-oc-panel="main"]');
        sc = await waitScene(page, (s) => s.panel.panel === 'main' && s.hostActiveId === 'ovnav-lead' &&
            s.hostLead.expanded === 'false' && s.hostStates && s.hostStates.length > 0 && s.hostStates[s.hostStates.length - 1].open === false,
            'host member Close closes and returns focus', { ms: 5000 });
        assert.equal(sc.panel.panel, 'main', 'Close inside the frame closes the drawer');
        assert.equal(sc.panel.sideVisible, false, 'Close: frame sidebar hidden');
        assert.equal(sc.hostActiveId, 'ovnav-lead', 'Close returns focus to the host navbar trigger');
        assert.equal(sc.hostLead.expanded, 'false', 'host trigger aria-expanded false after Close');
        assert.equal(sc.header.toggleHidden, true, 'host trigger Close: fallback stays hidden while host active');
        assert.equal(sc.hostStates[sc.hostStates.length - 1].open, false, 'Chat reports open false on Close');
        assert.ok(sc.hostStates.every((s) => s.keys === 'available,open,type'), 'host trigger interactions keep the ov-chat-sidebar message shape');
        assert.ok(sc.hostAcks.every((a) => a.keys === 'type,active,open'), 'host trigger interactions keep the ov-chat-sidebar-host message shape');
        assert.ok(sc.hostAcks.every((a) => a.active !== true || a.triggerVisible === true), 'host trigger interactions never ack active:true without a visible trigger');
        assert.equal(sc.hostLead.controls, 'chat-region', 'host trigger still controls its local host target');

        // Restricted shells keep the real host trigger, local aria-controls, layout and keyboard/focus path across
        // Paper/Vibe at 390/1280 on the real cross-origin mount.
        let currentRestrictedTheme = 'vibe';
        for (const shellKind of ['server', 'channel']) {
            await setViewport(page, 390);
            await page.evaluate(`window.__setShell(${JSON.stringify(shellKind)})`);
            sc = await waitScene(page, (s) => s.frameReady === 'complete' && s.hostReady === 'complete' && s.framePath === '/' &&
                s.hostLead.exists && s.hostLead.visible && s.header.toggleHidden &&
                s.header.oneLine && s.header.height <= (s.header.winWidth < 900 ? 100 : 56) &&
                s.header.themeBg === THEMES[currentRestrictedTheme]['--bg-secondary'] &&
                s.shellClass.split(/\s+/).includes('oc-shell-' + shellKind) &&
                s.handleReady && s.hostStates && s.hostStates.length > 0 && s.hostStates[s.hostStates.length - 1].available === true &&
                s.sidebarHost && s.sidebarHost.active === true && s.sidebarHost.open === false &&
                s.hostAcks && s.hostAcks.length > 0 && s.hostAcks[s.hostAcks.length - 1].active === true,
                'host member shell ' + shellKind, { ms: 30000 });
            for (const theme of ['vibe', 'paper']) {
                if (theme !== currentRestrictedTheme) {
                    await page.evaluate(`window.__setTheme(${JSON.stringify(theme)})`);
                    sc = await waitScene(page, (s) => s.header.themeBg === THEMES[theme]['--bg-secondary'] && s.header.head &&
                        s.header.oneLine && s.header.height <= (s.header.winWidth < 900 ? 100 : 56) && s.header.toggleHidden && s.hostLead.visible &&
                        s.sidebarHost && s.sidebarHost.active === true && s.sidebarHost.open === false &&
                        s.frameReady === 'complete', 'host member ' + shellKind + ' ' + theme + ' theme', { ms: 8000 });
                    currentRestrictedTheme = theme;
                }
                for (const width of [390, 1280]) {
                    const key = 'host member ' + theme + ' ' + shellKind + ' ' + width + 'px';
                    await setViewport(page, width);
                    sc = await waitScene(page, (s) => s.header.head && s.header.oneLine && s.header.height <= (s.header.winWidth < 900 ? 100 : 56) &&
                        s.frameReady === 'complete' && s.header.toggleHidden &&
                        s.header.themeBg === THEMES[theme]['--bg-secondary'] &&
                        s.shellClass.split(/\s+/).includes('oc-shell-' + shellKind),
                        key + ' settled', { ms: 8000 });
                    assertHostMemberCell(sc, key, { theme, shellKind });
                }
                if (theme === 'vibe') {
                    await assertHostMemberKeyboard(page, 'host member ' + theme + ' ' + shellKind + ' 390px', { theme, shellKind });
                }
            }
        }

        // Restricted Settings route on the same real cross-origin mount: no sidebar, host trigger removed and inactive acked.
        await page.evaluate('window.__handle.open("/settings")');
        sc = await waitScene(page, (s) => s.frameReady === 'complete' && s.framePath === '/settings' && s.frameOrigin === chatOrigin &&
            s.hasApp && s.hasSettingsForm && !s.hasToggle && s.hostReady === 'complete' && s.handleReady &&
            s.hostStates && s.hostStates.length > 0 && s.hostStates[s.hostStates.length - 1].available === false &&
            s.hostStates[s.hostStates.length - 1].open === false && s.hostAcks && s.hostAcks.length > 0 &&
            s.hostAcks[s.hostAcks.length - 1].active === false && s.hostAcks[s.hostAcks.length - 1].open === false &&
            !s.hostLead.exists,
            'host member opens real Settings route', { ms: 30000 });
        assertCrossOriginBootstrap(sc, 'host member settings');
        assert.equal(sc.settingsAction, '/settings', 'member Settings is the real Chat settings form');
        assert.match(sc.frameTitle, /Chat settings/i, 'member Settings has the real Chat settings title');
        assert.match(sc.bodyText, /Messages look/i, 'member Settings shows real settings sections');
        assert.equal(sc.settingsYou, 'Alex', 'member Settings shows the signed-in member');
        assert.equal(sc.hasToggle, false, 'member Settings has no sidebar opener');
        assert.equal(sc.hostLead.exists, false, 'member Settings removes the host trigger');
        assert.ok(sc.hostStates.every((s) => s.keys === 'available,open,type'), 'member Settings keeps the ov-chat-sidebar message shape');
        assert.ok(sc.hostAcks.every((a) => a.keys === 'type,active,open'), 'member Settings keeps the ov-chat-sidebar-host message shape');
        assert.deepEqual(sc.mountFallbacks, [], 'member Settings: real Shared mount never fell back');
        await assertFrameNoOverflow(page, 'host member settings');
    } finally {
        await page.close();
    }
}

async function testNoJsDirect(browser, ctx, errors) {
    const page = await newTestPage(browser, ctx, errors, { width: 390, height: 844, js: false });
    try {
        await signInDirect(page, memberToken);
        await page.goto(chatOrigin + '/', { maxMs: 500, quietMs: 40, minMs: 20 });
        await until(page, "document.readyState === 'complete' && document.querySelector('.oc-global-nav-toggle') && document.querySelector('.oc-global-nav-toggle').getBoundingClientRect().width >= 44", 8000, 'no-JS direct loaded');
        for (const width of [390, 1280]) {
            const key = 'no-JS direct signed-in ' + width + 'px';
            await setViewport(page, width);
            const sc = await readDirect(page);
            assertHeaderFits(sc.header, key, { expectToggle: true, theme: null });
            assert.equal(sc.header.toggleExpanded, 'false', key + ': opener starts expanded false');
            assert.equal(sc.header.panel, 'main', key + ': main panel by default');
            assert.equal(sc.header.sideVisible, false, key + ': drawer closed by default');
        }
        await setViewport(page, 390);
        await clickAt(page, '.oc-global-nav-toggle');
        await until(page, "location.search === '?panel=side' && document.readyState === 'complete' && !!document.querySelector('[data-oc-app]')", 8000, 'no-JS link loads /?panel=side');
        await until(page, "document.querySelector('[data-oc-app]').getAttribute('data-oc-panel') === 'side'", 4000, 'no-JS server-rendered drawer open');
        let sc = await readDirect(page);
        assert.equal(sc.pageOrigin, chatOrigin, 'no-JS direct stays on Chat origin');
        assert.equal(sc.header.togglePresent, true, 'no-JS: server-rendered opener stays in the header markup');
        assert.equal(sc.header.toggleExpanded, 'true', 'no-JS: server-rendered opener says expanded true');
        assert.equal(sc.header.toggleControlsLocal, true, 'no-JS: opener controls the local drawer');
        assert.equal(sc.header.panel, 'side', 'no-JS: link opens the sidebar panel');
        assert.equal(sc.header.sideVisible, true, 'no-JS: sidebar is visible without JavaScript');
        assert.ok(sc.header.sideWidth > 100, 'no-JS: sidebar has width');
        await setViewport(page, 1280);
        sc = await readDirect(page);
        assertHeaderFits(sc.header, 'no-JS direct signed-in opened 1280px', { expectToggle: true, theme: null });
        assert.equal(sc.header.toggleExpanded, 'true', 'no-JS: opener says expanded true at 1280');
        assert.equal(sc.header.panel, 'side', 'no-JS: sidebar stays open at desktop width');
        assert.equal(sc.header.sideVisible, true, 'no-JS: sidebar visible at desktop width');
    } finally {
        await page.close();
    }
}

let chat = null;
let browser = null;
let tmpDir = null;
(async () => {
    try {
        await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
        hostOrigin = `http://127.0.0.1:${server.address().port}`;
        const chatPort = await freePort();
        chatOrigin = `http://127.0.0.1:${chatPort}`;
        chat = await boot({ env: { PORT: String(chatPort), CHAT_WEB_URL: chatOrigin, ALLOWED_ORIGINS: hostOrigin } });
        chatOrigin = chat.base;
        const member = chat.addUser('alex', { subject: OWNER, display_name: 'Alex' });
        await chat.ctx.upsertUser(chat.live.users.get(member.id));
        memberToken = member.token;
        // Fill the real Global strip with a public synthetic source wider than the frame.
        const db = require('../server/db/database');
        const ts = new Date().toISOString().slice(0, 19).replace('T', ' ');
        const label = 'A synthetic Global moment about a blue boat, a green ferry, and a long afternoon crossing the bay.';
        const source = await db.run("INSERT INTO chat_messages (user_id, subject_id, username, message, message_type, is_global, timestamp) VALUES (?, ?, ?, ?, 'chat', 1, ?)", [member.id, OWNER, member.username, label, ts]);
        await db.addChatTimelineEvents('global', 0, [{ ts, label, kind: 'moment', message_id: Number(source.lastInsertRowid) }]);


        assert.notEqual(hostOrigin, chatOrigin, 'host and Chat serve on different origins');
        const bootstrap = await fetch(chatOrigin + '/embed/app?path=%2F', { headers: { referer: hostOrigin + '/host' } });
        assert.equal(bootstrap.status, 200, 'real Chat serves /embed/app');
        const csp = String(bootstrap.headers.get('content-security-policy') || '');
        assert.ok(csp.includes('frame-ancestors ' + hostOrigin + ';'), 'real Chat bootstrap frames only the cross-origin host: ' + csp);
        const bootHtml = await bootstrap.text();
        assert.ok(bootHtml.includes(`data-embed-origins="${hostOrigin}"`), 'real Chat bootstrap names the host origin');
        assert.match(bootHtml, /id="oc-embed-boot" data-path="\/"/);
        const hostStub = await fetch(hostOrigin + '/embed/app?path=%2F');
        assert.equal(hostStub.status, 404, 'host fixture serves no same-origin Chat bootstrap stub');

        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-navbar-sidebar-'));
        browser = await h.launch({ tmpDir, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        const errors = [];
        const ctx = await browser.newContext();
        await testEmbeddedFallback(browser, ctx, errors, 'legacy');
        await testEmbeddedFallback(browser, ctx, errors, 'no-navbar');
        await testHostTriggerHooks(browser, ctx, errors);
        const direct = await newTestPage(browser, ctx, errors);
        try {
            await testDirectWithoutSharedMenu(direct);
        } finally {
            await direct.close();
        }
        await testNoJsDirect(browser, ctx, errors);
        assert.deepEqual(errors, [], 'no uncaught page exceptions');
        console.log('chat-navbar-sidebar-chrome: real cross-origin Chat bootstrap and guest/member Global/Settings pages run under the published Shared mount and a real Shared navbar host trigger; ack active/open, Enter/Space, Escape/Close focus return, legacy/no-navbar/restricted shells, direct, no-JS, Paper/Vibe at 390/1280 with 44px Chat targets, local aria-controls and focus return');
    } finally {
        try { if (browser) await browser.close(); } catch (err) { /* closed */ }
        try { if (chat) await chat.close(); } catch (err) { /* closed */ }
        try { if (server.closeAllConnections) server.closeAllConnections(); server.close(); } catch (err) { /* closed */ }
        try { if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (err) { /* gone */ }
    }
})().then(() => process.exit(0)).catch((err) => { console.error(err); process.exit(1); });
