'use strict';
// Mount actual Chat SSR fragments/routes and shipped styles; no sign-in, socket or real room data.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const h = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');
const { BUILTIN_THEMES, contrast } = require('openvibe-shared/builtin-themes');
const { renderPage } = require('../../server/web/layout');
const { filterHtml } = require('../../server/web/global-room-feed');
const { mountRoomEmbedPages } = require('../../server/web/room-embed-pages');
const { mountAppEmbedPages } = require('../../server/web/app-embed-pages');

const fixtureFilters = () => ['rest', 'active', 'focus'].flatMap(state =>
    ['all', 'global', 'rooms'].map(chosen => filterHtml()
        .replace('id="oc-global-filters"', `data-matrix-state="${state}"`)
        .replace(' hidden>', '>')
        .replace(/data-room-filter="([^"]+)" aria-pressed="(?:true|false)"/g, (_, id) =>
            `data-room-filter="${id}" aria-pressed="${id === chosen}"`))).join('');

// CSS.forcePseudoState uses the real browser's selector state, not a class imitating :active or :focus-visible.
async function forceStates(page) {
    const { root } = await page.send('DOM.getDocument', { depth: -1, pierce: true });
    const frames = [];
    const walk = n => { if (n.nodeName === 'IFRAME') frames.push(n); for (const child of n.children || []) walk(child); };
    walk(root);
    for (const [state, states] of [['active', ['hover', 'active']], ['focus', ['focus', 'focus-visible']]]) {
        let forced = 0;
        for (const frame of frames) {
            const { node } = await page.send('DOM.describeNode', { nodeId: frame.nodeId, depth: 1, pierce: true });
            if (!node.contentDocument) continue;
            const selector = `[data-matrix-state="${state}"] button, button[data-matrix-state="${state}"]`;
            const { nodeIds } = await page.send('DOM.querySelectorAll', { nodeId: node.contentDocument.nodeId, selector });
            for (const nodeId of nodeIds) { await page.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: states }); forced++; }
        }
        assert.equal(forced, 20, 'both filter frames have nine buttons plus the two interactive notices');
    }
}

// A screenshot with *only the glyph fill* removed is the actual browser-painted ground under each
// text run. Unlike a computed background on a transparent button or pseudo-element, it includes
// parent/iframe transparency and real stacking. Leave currentColor, borders, layout and opacity intact.
const SAMPLE = `(() => {
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const rgba = value => { ctx.clearRect(0,0,1,1); ctx.fillStyle = 'transparent'; ctx.fillStyle = value; ctx.fillRect(0,0,1,1); return [...ctx.getImageData(0,0,1,1).data]; };
    const items = [];
    for (const frame of document.querySelectorAll('iframe')) {
        const doc = frame.contentDocument, view = doc.defaultView, outer = frame.getBoundingClientRect();
        const selectors = frame.dataset.kind === 'filters' ? '.oc-global-filters button' :
            frame.dataset.kind === 'blocked' ? 'p' :
            frame.dataset.kind === 'boot' ? '.oc-embed-wait, .oc-embed-trouble p, .oc-embed-retry, .oc-embed-fallback, .oc-embed-fallback a' :
            '.re-signin, .em-error, .em-system';
        for (const el of doc.querySelectorAll(selectors)) {
            if (!el.getClientRects().length) continue;
            const label = el.matches('.oc-global-filters button') ? el.querySelector('span') || el : el;
            const style = view.getComputedStyle(label);
            const range = doc.createRange(); range.selectNodeContents(label);
            const rects = [...range.getClientRects()].filter(r => r.width > 1 && r.height > 1);
            if (!rects.length) continue;
            const fg = rgba(style.webkitTextFillColor || style.color);
            const matrixState = el.closest('[data-matrix-state]')?.dataset.matrixState;
            const controlStyle = view.getComputedStyle(el);
            if (matrixState === 'focus' && (controlStyle.outlineStyle !== 'solid' || parseFloat(controlStyle.outlineWidth) < 2)) throw Error('focus-visible state is not painted: ' + frame.id + ':' + label.textContent);
            if (frame.dataset.kind === 'filters' && matrixState === 'active' && el.getAttribute('aria-pressed') === 'false' &&
                JSON.stringify(rgba(style.backgroundColor)) !== JSON.stringify(rgba(view.getComputedStyle(doc.documentElement).getPropertyValue('--bg-tertiary').trim()))) {
                throw Error('pressed state is not painted: ' + frame.id + ':' + label.textContent);
            }
            let opacity = 1; for (let n = label; n; n = n.parentElement) opacity *= Number(view.getComputedStyle(n).opacity);
            const prefix = frame.id + ':' + (el.closest('[data-matrix-state]')?.dataset.matrixState || 'notice');
            const name = prefix + ':' + (el.dataset.roomFilter || label.textContent.trim().slice(0, 50)) +
                (el.hasAttribute('aria-pressed') ? ':' + el.getAttribute('aria-pressed') : '') +
                (el.disabled ? ':disabled' : '');
            const points = rects.map(r => { const x = r.left+r.width/2, y = r.top+r.height/2; if (x < 0 || y < 0 || x >= outer.width || y >= outer.height) throw Error('text outside its frame: ' + name); return [Math.floor(outer.left+x), Math.floor(outer.top+y)]; });
            items.push({ name, fg, opacity, points, width: el.getBoundingClientRect().width, height: el.getBoundingClientRect().height,
                hidden: label.style.getPropertyValue('-webkit-text-fill-color'), priority: label.style.getPropertyPriority('-webkit-text-fill-color'), label });
        }
    }
    window.__matrixItems = items;
    for (const x of items) x.label.style.setProperty('-webkit-text-fill-color', 'transparent', 'important');
    return items.map(({label, ...x}) => x);
})()`;

async function measure(page) {
    const entries = await page.evaluate(SAMPLE);
    try {
        const { data } = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        const pixels = await page.evaluate(`(async () => {
            const img = new Image(); img.src = 'data:image/png;base64,${data}'; await img.decode();
            const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
            const ctx = c.getContext('2d', { willReadFrequently: true }); ctx.drawImage(img, 0, 0);
            return window.__matrixItems.map(x => x.points.map(([a,b]) => {
                if (a < 0 || b < 0 || a >= c.width || b >= c.height) throw Error('text outside screenshot: ' + x.name);
                return [...ctx.getImageData(a,b,1,1).data].slice(0,3);
            }));
        })()`);
        return entries.map((e, i) => {
            const alpha = e.fg[3] / 255 * e.opacity;
            const ratios = pixels[i].map(bg => contrast(e.fg.slice(0,3).map((v,j) => v * alpha + bg[j] * (1-alpha)), bg));
            return { ...e, ratio: Math.min(...ratios), pixels: pixels[i] };
        });
    } finally {
        await page.evaluate(`for (const x of window.__matrixItems) {
            if (x.hidden) x.label.style.setProperty('-webkit-text-fill-color', x.hidden, x.priority);
            else x.label.style.removeProperty('-webkit-text-fill-color');
        }`);
    }
}

async function run(width) {
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log(`readable-surfaces-${width}: skipped (no Chrome)`); return; }
    const app = express();
    app.use('/web', express.static(path.join(__dirname, '../../public/web')));
    app.get('/shared/:file', (req,res) => shared.isBrowserFile(req.params.file) ? res.sendFile(shared.path(req.params.file)) : res.sendStatus(404));
    const room = { slug: 'contrast-fixture', name: 'Synthetic room', visibility: 'public', assistant: 0, server_id: null };
    const rooms = require('../../server/rooms/rooms');
    rooms.bySlug = async slug => slug === room.slug ? room : null;
    rooms.access = async () => ({ read: true });
    rooms.history = async () => [];
    rooms.publicRoom = async () => ({ members: 0 });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((ok, reject) => server.once('listening', ok).once('error', reject));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const config = { web: { baseUrl: origin }, extraOrigins: [origin], isProduction: false };
    mountRoomEmbedPages(app, { viewerOf: async () => ({ kind: 'anonymous' }), sameSite: (_q,_r,next) => next(), config });
    mountAppEmbedPages(app, { viewerOf: async () => ({ kind: 'anonymous' }), config });
    app.get('/filters', (req,res) => res.type('html').send(renderPage({
        title: 'Global chat', path: '/', robots: 'noindex, follow', config, shell: true, footer: 'none', embedded: req.query.frame === '1',
        embedOrigins: [origin], body: '<section>' + fixtureFilters() + '</section>',
    })));
    app.get('/host', (_req,res) => res.type('html').send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
        <style>body{margin:0;background:#000} iframe{display:block;border:0;width:100%;} #direct,#blend{height:480px} #boot{height:430px} #blocked{height:80px} #room{height:390px}</style>
        <iframe id="direct" data-kind="filters" src="/filters"></iframe><iframe id="blend" data-kind="filters" src="/filters?frame=1"></iframe>
        <iframe id="boot" data-kind="boot" src="/embed/app?path=%2F"></iframe><iframe id="blocked" data-kind="blocked" src="/embed/room/missing"></iframe>
        <iframe id="room" data-kind="room" src="/embed/room/contrast-fixture"></iframe>`));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readable-surfaces-'));
    let chrome, context;
    try {
        chrome = await h.launch({ tmpDir, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        context = await chrome.newContext();
        const page = await h.openPage(chrome, context, { width, height: 1880, block: ['*/web/room-embed.js*', '*/web/embed-app.js*', '*/shared/theme-loader.js*', '*/shared/navbar.js*'] });
        try {
            await page.goto(origin + '/host', { maxMs: 10000, quietMs: 200 });
            await h.eventually(async () => assert.ok(await page.evaluate(`[...document.querySelectorAll('iframe')].every(f => f.contentDocument?.body?.children.length) && document.querySelector('#room').contentDocument.querySelector('.re-signin') && document.querySelector('#direct').contentDocument.querySelector('.oc-global-filters button')`)));
            // Freeze the server's actual alternative notice DOM (no bootstrap timer/session or socket);
            // the existing embed-signin-retry test exercises the live transition logic separately.
            await page.evaluate(`(() => {
                const boot = document.querySelector('#boot').contentDocument;
                for (const el of boot.querySelectorAll('.oc-embed-wait,.oc-embed-trouble,.oc-embed-fallback')) el.hidden = false;
                const room = document.querySelector('#room').contentDocument;
                const error = room.querySelector('.em-error'); error.hidden = false; error.textContent = 'You can read this room but not write in it.';
                const disabled = room.querySelector('.re-signin').cloneNode(true); disabled.removeAttribute('id'); disabled.disabled = true;
                disabled.textContent = 'Finish signing in in the window…'; room.querySelector('.re-dock').appendChild(disabled);
                for (const state of ['active','focus']) for (const [doc, selector] of [[boot,'.oc-embed-retry'], [room,'.re-signin']]) {
                    const original = doc.querySelector(selector), copy = original.cloneNode(true);
                    copy.removeAttribute('id'); copy.dataset.matrixState = state; original.parentElement.appendChild(copy);
                }
            })()`);
            await page.send('DOM.enable'); await page.send('CSS.enable');
            await forceStates(page);
            const themes = BUILTIN_THEMES;
            assert.ok(themes.length > 0 && new Set(themes.map(t => t.mode)).size === 2);
            let minimum = Infinity, measured = 0; const failures = [];
            for (const theme of themes) {
                await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme.mode }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
                const vars = JSON.stringify(theme.variables);
                await page.evaluate(`(() => {
                    const vars = ${vars}, scheme = '${theme.mode}';
                    // An arbitrary host can happen to be exactly the colour of the frame's words.
                    document.body.style.background = vars['--text-secondary'];
                    for (const id of ['direct','blend','boot']) {
                        const doc = document.getElementById(id).contentDocument, root = doc.documentElement;
                        for (const [k,v] of Object.entries(vars)) root.style.setProperty(k,v,'important');
                        root.style.colorScheme = scheme; root.dataset.themeMode = scheme; root.dataset.theme = '${theme.id}';
                        if (id !== 'direct') { root.classList.add('oc-embed-blend'); root.style.setProperty('background','transparent','important'); }
                    }
                    // The unavailable room has no host theme; the host may be black in light mode or white in dark.
                    const missing = document.getElementById('blocked'); missing.style.background = scheme === 'dark' ? '#fff' : '#000';
                })()`);
                await page.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
                const rows = await measure(page);
                assert.equal(rows.filter(r => r.name.startsWith('direct:')).length, 27, '3 chips x 3 selected variants x 3 states, direct');
                assert.equal(rows.filter(r => r.name.startsWith('blend:')).length, 27, 'same matrix in blend');
                for (const required of [
                    'blocked:notice:This room is not available here.',
                    'boot:notice:Opening OpenVibe.Chat…', 'boot:notice:Chat is not answering.', 'boot:notice:It keeps trying by itself.',
                    'boot:notice:Try again', 'boot:active:Try again', 'boot:focus:Try again',
                    'boot:notice:This browser keeps no sign-in inside another site', 'boot:notice:Open OpenVibe.Chat',
                    'room:notice:No messages yet.', 'room:notice:You can read this room but not write in it.',
                    'room:notice:Sign in with OpenVibe to chat', 'room:active:Sign in with OpenVibe to chat',
                    'room:focus:Sign in with OpenVibe to chat', 'room:notice:Finish signing in in the window…:disabled',
                ]) assert.ok(rows.some(r => r.name.startsWith(required)), `${width}px ${theme.id}: missing actual notice ${required} (measured ${rows.map(r => r.name).join(', ')})`);
                for (const row of rows) {
                    if (/^(direct|blend):/.test(row.name)) assert.ok(row.width >= 44 && row.height >= 44, row.name + ' 44px target');
                    measured++; minimum = Math.min(minimum, row.ratio);
                    if (row.ratio < 4.5) failures.push(`${width}px ${theme.id} ${row.name}: ${row.ratio.toFixed(2)}:1, fg=${row.fg}, effective bg=${JSON.stringify(row.pixels)}`);
                }
            }
            console.log(`readable-surfaces: ${width}px, ${themes.length} Shared themes, ${measured} actual painted text/surface measurements, minimum ${minimum.toFixed(2)}:1`);
            assert.equal(failures.length, 0, failures.slice(0, 40).join('\n'));
        } finally { await page.close(); }
    } finally {
        if (context) await context.dispose();
        if (chrome) await chrome.close();
        server.close(); fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}
module.exports = { run };
