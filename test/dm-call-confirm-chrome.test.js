'use strict';
// A real Chat frame and its actual sign-in handshake. Only loopback services and a fake avatar are used.
const assert = require('node:assert/strict');
const http = require('node:http');
const chrome = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !chrome.findChrome()) {
    console.log('dm-call-confirm-chrome: skipped (no Chrome)');
    process.exit(0);
}
const { ids } = require('openvibe-contracts');
const { boot } = require('./helpers');
const AVATAR = 'https://openvibe.media/o/med_01M6SV8E153JZRS9AJHBGS6XYT';
const PICTURE = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><circle cx="24" cy="24" r="24" fill="#234c97"/></svg>').toString('base64');
const cases = [[390, 'light'], [390, 'dark'], [1280, 'light'], [1280, 'dark']];
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
const promptState = '(' + function () {
    const p = document.getElementById('oc-dm-call-confirm');
    const b = p?.querySelector('button'), notNow = p?.querySelector('a');
    const r = b?.getBoundingClientRect();
    return { path: location.pathname, query: location.search, ready: document.readyState, name: b?.querySelector(':scope > span:last-child')?.textContent,
        focus: document.activeElement === b, controls: document.querySelectorAll('#oc-dm-call-confirm button, .oc-dm-call button').length,
        height: r?.height, x: r?.x, y: r?.y, right: r?.right, bottom: r?.bottom,
        viewport: innerWidth, frameHeight: innerHeight, theme: getComputedStyle(document.documentElement).colorScheme,
        overflow: document.documentElement.scrollWidth - innerWidth,
        avatar: b?.querySelector('.oc-av img')?.naturalWidth, dismiss: notNow?.textContent,
        face: (() => { const f = b?.querySelector('.oc-av')?.getBoundingClientRect(); return f ? [f.width, f.height] : null; })(),
        landing: document.querySelector('.oc-dm-head h1')?.textContent,
        signed: /(?:^|;\s*)ov_token=/.test(document.cookie),
        messages: !!document.querySelector('ol[aria-label="Messages"]') };
}.toString() + ')()';

async function frameEval(page, base, expression) {
    const { frameTree } = await page.send('Page.getFrameTree', {}, 3000);
    const frame = frameTree.childFrames?.find(item => item.frame.url.startsWith(base + '/'))?.frame;
    assert.ok(frame, 'the embedded Chat document has loaded');
    const { executionContextId } = await page.send('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'dm-call-confirm-check' }, 3000);
    const result = await page.send('Runtime.evaluate', { expression, contextId: executionContextId, returnByValue: true, awaitPromise: true }, 3000);
    assert.ok(!result.exceptionDetails, result.exceptionDetails?.exception?.description);
    return result.result.value;
}

async function clickInFrame(page, base, selector, kind = 'mouse') {
    const point = await frameEval(page, base, `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    const offset = await page.evaluate('(() => { const box = document.querySelector("iframe").getBoundingClientRect(); return [box.x, box.y]; })()');
    const [x, y] = point.map((n, i) => n + offset[i]);
    if (kind === 'touch') {
        await page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
        await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
        await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    }
}

(async () => {
    let h, browser, parent;
    const fixture = [];
    try {
        parent = http.createServer((req, res) => {
            const url = new URL(req.url, 'http://fixture'), entry = fixture[Number(url.searchParams.get('case'))];
            if (url.pathname !== '/chat' || !entry) { res.writeHead(404); return res.end(); }
            const args = JSON.stringify({ base: h.base, token: entry.viewer.token, path: entry.inbound, scheme: entry.theme });
            res.setHeader('Content-Type', 'text/html');
            res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0} iframe{display:block;width:100%;height:320px;border:0}</style><script>
document.addEventListener('DOMContentLoaded', () => { const o = ${args}; const f = document.createElement('iframe');
f.title = 'OpenVibe.Chat'; f.referrerPolicy = 'origin';
window.addEventListener('message', e => {
    if (e.origin !== o.base || e.source !== f.contentWindow || e.data?.type !== 'ov-chat-hello') return;
    e.source.postMessage({type:'ov-chat-token',token:o.token},e.origin);
    e.source.postMessage({type:'ov-chat-theme',scheme:o.scheme,vars:{}},e.origin);
});
f.src = o.base + '/embed/app?path=' + encodeURIComponent(o.path); document.body.append(f);
});</script><body></body>`);
        });
        const parentBase = `http://127.0.0.1:${await listen(parent)}`;
        const reservation = http.createServer(), chatPort = await listen(reservation);
        await close(reservation);
        h = await boot({ env: { PORT: String(chatPort), CHAT_WEB_URL: `http://127.0.0.1:${chatPort}`, ALLOWED_ORIGINS: parentBase,
            CHAT_CALLS: '1', CALL_RING_TIMEOUT_MS: '60000' } });
        const dm = require('../server/chat/dm');
        const add = async (username, displayName, avatar = '') => {
            const user = h.addUser(username, { subject: ids.newId('user'), display_name: displayName });
            h.live.users.get(user.id).avatar_url = avatar;
            await h.ctx.upsertUser(h.live.users.get(user.id)); h.netModules.subjects.add(user.subject_id);
            return user;
        };
        for (const [i, [width, theme]] of cases.entries()) {
            const viewer = await add(`reader_${i}`, `Reader ${i}`), other = await add(`callee_${i}`, `Callee ${i}`, AVATAR);
            const existing = theme === 'light' ? await dm.getOrCreateDirect(viewer.id, other.id) : null;
            fixture.push({ viewer, other, width, theme, existing, inbound: `/messages/new?to=${other.username}&subject=${other.subject_id}&call=1`,
                canonical: existing ? `/messages/${existing}` : '/messages/new' });
        }
        browser = await chrome.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        const rings = async ({ viewer, other }) => (await h.db.all('SELECT id FROM calls WHERE kind = ? AND created_by = ? AND target_user_id = ?', ['direct', viewer.id, other.id])).length;
        const effects = ({ viewer, other }) => h.live.effects.filter(row => row.name === 'notify/call-invite' && row.body.caller_id === viewer.id && row.body.target_id === other.id).length;
        for (const [i, entry] of fixture.entries()) {
            const context = await browser.newContext();
            let page;
            try {
                const { width, theme, other, canonical, existing } = entry;
                const label = `${width}px ${theme} ${existing ? 'existing DM' : 'draft'}`;
                page = await chrome.openPage(browser, context, { width, height: 844 });
                page.on('Fetch.requestPaused', ({ requestId }) => page.send('Fetch.fulfillRequest', {
                    requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'image/svg+xml' }], body: PICTURE,
                }).catch(() => {}));
                await page.send('Fetch.enable', { patterns: [{ urlPattern: AVATAR + '*' }] });
                await page.send('Page.bringToFront');
                const posts = [];
                page.on('Network.requestWillBeSent', ({ request }) => {
                    if (request.method === 'POST' && request.url.startsWith(h.base + '/messages/')) posts.push(request.url);
                });
                const read = expression => frameEval(page, h.base, expression);
                const armThroughLink = async attempt => {
                    if (attempt === 'dismiss') await page.goto(`${parentBase}/chat?case=${i}`, { maxMs: 10000, quietMs: 150 });
                    else await read(`location.assign(${JSON.stringify(entry.inbound)})`);
                    let state;
                    await chrome.eventually(async () => {
                        state = await read(promptState);
                        assert.ok(state.avatar === 48 && state.focus && state.name, `${label}: focused button with loaded avatar, ${JSON.stringify(state)}`);
                    }, { timeout: 10000 });
                    assert.equal(state.path, canonical);
                    assert.ok(!new URLSearchParams(state.query).has('call'), label + ' has a clean URL');
                    assert.equal(state.name, `Call ${other.display_name}`);
                    assert.equal(state.landing, other.display_name);
                    assert.equal(state.controls, 1, label + ' one Call button');
                    assert.equal(state.dismiss, 'Not now');
                    assert.equal(state.viewport, width);
                    assert.equal(state.theme, theme);
                    assert.ok(state.messages && !state.signed, label + ' real private embed, with its HttpOnly session');
                    // The review of 33373514: the person's face is drawn at 44x44, not the list's 40x40, at 390 and 1280 in both themes.
                    assert.deepEqual(state.face, [44, 44], label + ' the avatar is 44x44');
                    assert.ok(state.height >= 44 && state.x >= 0 && state.y >= 0 && state.right <= width + 1 && state.bottom <= state.frameHeight + 1 && state.overflow <= 1, JSON.stringify(state));
                    assert.equal(await rings(entry), 0, label + ' reading does not ring');
                    assert.equal(effects(entry), 0);
                    assert.deepEqual(posts, []);
                };
                const noPrompt = () => chrome.eventually(async () => {
                    const state = await read(promptState);
                    assert.equal(state.ready, 'complete'); assert.equal(state.path, canonical);
                    assert.equal(state.name, undefined, label + ' no prompt on the clean page');
                    assert.ok(!new URLSearchParams(state.query).has('call'));
                }, { timeout: 10000 });
                await armThroughLink('dismiss');
                await clickInFrame(page, h.base, '#oc-dm-call-confirm a');
                await noPrompt();
                await read('location.reload()');
                await noPrompt();
                assert.equal(await rings(entry), 0);
                if (!existing) assert.equal(await dm.findDirectConversation(entry.viewer.id, other.id), null, 'dismiss creates no inbox row');
                if (i === 0) {
                    await armThroughLink('back');
                    await read('location.assign("/messages")');
                    await chrome.eventually(async () => assert.equal((await read(promptState)).path, '/messages'), { timeout: 8000 });
                    await read('history.back()');
                    await noPrompt();
                    assert.equal(await rings(entry), 0);
                }
                await armThroughLink('call');
                if (theme === 'dark') {
                    await clickInFrame(page, h.base, '#oc-dm-call-confirm button', 'touch');
                } else {
                    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13 });
                    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
                }
                await chrome.eventually(async () => {
                    const state = await read(promptState);
                    assert.match(state.path, /^\/call\//, `${label}: ${JSON.stringify(state)}, posts ${JSON.stringify(posts)}`);
                    assert.equal(await rings(entry), 1);
                    assert.equal(effects(entry), 1, label + ' exactly one fictional invite');
                }, { timeout: 10000 });
                await read('location.reload()');
                await chrome.eventually(async () => assert.equal((await read(promptState)).ready, 'complete'));
                assert.equal(await rings(entry), 1);
                assert.equal(effects(entry), 1);
                assert.deepEqual(posts, [h.base + (existing ? `/messages/${existing}/call` : '/messages/new')], label + ' exactly one form POST');
                console.log(`dm-call-confirm-chrome: ${label}, focused avatar, Not now/reload, ${theme === 'dark' ? 'tap' : 'Enter'} placed one fixture invite`);
            } finally { if (page) await page.close(); await context.dispose(); }
        }
    } finally {
        if (browser) await browser.close();
        if (h) await h.close();
        if (parent?.listening) await close(parent);
    }
// As with the Global toolbar fixture, terminate after explicitly closing Chrome and Chat.
})().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
