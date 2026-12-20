'use strict';
/** Loopback-only Chat HTTP, browser, WS and database; Chat CI uses this same Shared Chrome harness. */
const assert = require('node:assert/strict');
const http = require('node:http');
const chromeKit = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !chromeKit.findChrome()) {
    console.log('channel-embed Chrome: skipped (Chrome unavailable)');
    process.exit(0);
}
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');
// Each lane owns a fresh browser and database. Separate per-file budgets keep the full render
// matrix and the stateful reconnect tests runnable on the same CI as other services.
const cases = [];
const on = (lane) => (name, fn) => cases.push({ lane, name, fn });
const wait = (fn, name) => chromeKit.eventually(async () => assert.ok(await fn(), name), { timeout: 9500 });
const ready = (view) => wait(() => view('!!document.querySelector("#oc-input:not(:disabled)")'), 'authenticated, exact channel join');
const byText = (view, text) => view('Array.from(document.querySelectorAll("#oc-feed [data-id]")).some(r=>r.textContent.includes(' + JSON.stringify(text) + '))');
const draft = (view) => view('document.getElementById("oc-input").value');
const type = (view, words, send = false) => view('(() => { const i=document.getElementById("oc-input"); i.value=' + JSON.stringify(words)
    + '; i.dispatchEvent(new Event("input",{bubbles:true})); ' + (send ? 'document.getElementById("oc-compose").requestSubmit();' : '') + ' return true; })()');
const submit = (view) => view('document.getElementById("oc-compose").requestSubmit()');
const listen = (s) => new Promise((resolve, reject) => { s.once('error', reject); s.listen(0, '127.0.0.1', () => resolve(s.address().port)); });
const close = (s) => new Promise((done) => s.close(done));
let h, chrome, parent, origin, me, owner, chat, edits, removed;
const seed = async (message, fields = {}) => {
    const r = await h.db.run('INSERT INTO chat_messages (user_id,username,subject_id,message,message_type,channel_user_id,is_global,metadata,auto_delete_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)',
        [me.id, me.username, me.subject_id, message, fields.type || 'chat', owner.id, fields.meta ? JSON.stringify(fields.meta) : null, fields.expiry || null]);
    return String(r.lastInsertRowid);
};
async function tab(width, scheme, fn) {
    const context = await chrome.newContext();
    const page = await chromeKit.openPage(chrome, context, { width, height: width === 390 ? 844 : 900 });
    try {
        await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
        await fn(page);
    } finally { await page.close(); await context.dispose(); }
}
async function frameView(page) {
    let frame;
    await wait(async () => {
        frame = (await page.send('Page.getFrameTree')).frameTree.childFrames?.find((f) => f.frame.url.startsWith(h.base + '/channel/'));
        return !!frame;
    }, 'the served bootstrap reached the channel');
    const { executionContextId: contextId } = await page.send('Page.createIsolatedWorld', { frameId: frame.frame.id, worldName: 'channel-fixture' });
    return async (expression) => {
        const r = await page.send('Runtime.evaluate', { expression, contextId, returnByValue: true, awaitPromise: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        return r.result?.value;
    };
}
async function keyboardNav(page, view) {
    await view('document.querySelector(".oc-channel-nav").focus()');
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13 });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    try {
        await wait(() => view('document.activeElement?.matches(".oc-channel-return") && document.activeElement.getBoundingClientRect().height>=44'), 'All chats focuses a visible return');
    } catch (error) {
        console.log('  channel navigation: ' + JSON.stringify(await view('({active:document.activeElement?.className,panel:document.querySelector("[data-oc-app]").dataset.ocPanel,side:getComputedStyle(document.querySelector(".oc-side")).display,ret:document.querySelector(".oc-channel-return").getBoundingClientRect().height,js:document.documentElement.classList.contains("oc-js")})')));
        throw error;
    }
    await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await wait(() => view('document.activeElement?.matches(".oc-channel-nav") && document.querySelector("[data-oc-app]").dataset.ocPanel==="main"'), 'Escape restores the conversation and its focus');
    await view('document.querySelector(".oc-channel-nav").click();document.querySelector(".oc-channel-return").click()');
    assert.ok(await view('document.activeElement?.matches(".oc-channel-nav")'), 'visible Back button also restores focus');
}
function browserControls() {
    if (!location.pathname.startsWith('/channel/')) return;
    const WS = window.WebSocket, originalFetch = window.fetch;
    const realTimeout = window.setTimeout;
    window.setTimeout = (fn, ms, ...args) => {
        if (window.fixtureCaptureSendExpiry && ms === 8000) {
            window.fixtureCaptureSendExpiry = false;
            window.fixtureExpireSend = () => fn(...args);
            return 0;
        }
        return realTimeout(fn, ms, ...args);
    };
    window.WebSocket = class extends WS {
        constructor(...args) { super(...args); window.testChannelSocket = this; }
        set onmessage(fn) {
            super.onmessage = (e) => {
                const msg = JSON.parse(e.data);
                if (window.fixtureAuthGap && msg.type === 'auth' && msg.join_id) {
                    window.fixtureAuthGap = false;
                    return fn({ data: JSON.stringify({ ...msg, authenticated: false, user_id: null }) });
                }
                fn(e);
            };
        }
        send(raw) {
            const msg = JSON.parse(raw);
            if (window.fixtureMissSend && msg.type === 'chat') {
                window.fixtureMissSend = false; this.close(); return;
            }
            return super.send(raw);
        }
    };
    window.fetch = (...args) => {
        const response = originalFetch(...args);
        if (window.fixtureHoldHistory && String(args[0]).startsWith('/api/chat/channel/')) {
            window.fixtureHoldHistory = false;
            return response.then((r) => new Promise((resolve) => { window.fixtureReleaseHistory = () => resolve(r); }));
        }
        return response;
    };
}

on('both')('boot exact pinned assets with only loopback services', async () => {
    parent = http.createServer((req, res) => {
        const q = new URL(req.url, origin).searchParams;
        const who = q.get('auth') === '1' ? me.token : null;
        const scheme = q.get('scheme') || 'light';
        const path = '/channel/channelstar?theme=' + (scheme === 'dark' ? 'vibe' : 'paper') + '#oc-feed';
        const html = '<!doctype html><meta name="viewport" content="width=device-width"><body style="margin:0">'
            + '<iframe title="Channel" referrerpolicy="origin" src="' + h.base + '/embed/app?path=' + encodeURIComponent(path) + '" style="border:0;width:100%;height:100dvh"></iframe>'
            + '<script>addEventListener("message", e=>{if(e.data?.type==="ov-chat-hello"){e.source.postMessage({type:"ov-chat-theme",scheme:'
            + JSON.stringify(scheme) + ',vars:{},shell:"channel",blend:true},e.origin); e.source.postMessage({type:"ov-chat-token",token:'
            + JSON.stringify(who) + '},e.origin);}})</script>';
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(html);
    });
    origin = 'http://127.0.0.1:' + await listen(parent);
    const booking = http.createServer();
    const port = await listen(booking); await close(booking);
    h = await boot({ env: { PORT: String(port), CHAT_WEB_URL: 'http://127.0.0.1:' + port, ALLOWED_ORIGINS: origin } });
    me = h.addUser('fixturealice', { subject: ids.newId('user') });
    owner = h.addUser('channelstar', { display_name: 'Channel Star', subject: ids.newId('user') });
    for (const u of [me, owner]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
    chat = require('../server/chat/chat-server');
    // Emote provider data is not under test. Never let Chrome's composer cause outbound requests.
    require('../server/chat/emotes-routes')._fetchJSON = async () => ({});
    await seed('a familiar line');
    await seed('?!');
    edits = await seed('old version of a line');
    removed = await seed('soon removed');
    await seed('expired before reading', { expiry: '2001-01-01T00:00:00Z' });
    await seed('Channel Star saved a recording', { type: 'system',
        meta: { kind: 'vod_link', url: 'https://openvibe.live/v/fixture', title: 'Fixture Recording', name: 'Channel Star' } });
    chrome = await chromeKit.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--enable-features=PartitionedCookiesByDefault'] });
});

async function openDirect(page, width, scheme, auth) {
    if (auth) await page.send('Network.setCookie', { name: 'ov_token', value: me.token, url: h.base, httpOnly: false });
    await page.goto(h.base + '/channel/channelstar?theme=' + (scheme === 'dark' ? 'vibe' : 'paper'), { quietMs: 70, maxMs: 6000 });
    await wait(() => page.evaluate('!!document.querySelector("#oc-feed")'), 'served direct room');
}
async function layout(view, width, auth) {
    const x = await view('(() => {const a=document.querySelector(".oc-col-main"), nav=document.querySelector(".oc-channel-nav");return '
        + '{wide:a.getBoundingClientRect().width, viewport:document.documentElement.clientWidth, overflow:document.documentElement.scrollWidth-document.documentElement.clientWidth, nav:nav.getBoundingClientRect().height, '
        + 'readOnly:!document.querySelector("#oc-compose"), signIn:!!document.querySelector(".oc-channel-signin a")}})()');
    assert.ok(x.wide >= x.viewport - 2 && x.overflow <= 1, JSON.stringify(x));
    assert.equal(x.readOnly, !auth);
    assert.equal(x.signIn, !auth);
    if (width === 390) assert.ok(x.nav >= 44);
    else assert.equal(x.nav, 0);
}
on('layout')('Paper and Vibe at 390 and 1280: direct and framed, guest and signed-in; mobile keyboard return and real fragment', async () => {
    // Keep all sixteen rendered cells, without launching sixteen separate pages on shared CI.
    // Alternate the initial viewport and exercise the other width in the same authenticated/guest room.
    async function bothWidths(page, view, initial, auth) {
        for (const width of [initial, initial === 390 ? 1280 : 390]) {
            if (width !== initial) {
                await page.send('Emulation.setDeviceMetricsOverride', { width, height: width === 390 ? 844 : 900,
                    deviceScaleFactor: 1, mobile: width === 390 });
                await page.send('Emulation.setTouchEmulationEnabled', { enabled: width === 390, maxTouchPoints: width === 390 ? 5 : 1 });
                await view('new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)))');
            }
            await layout(view, width, auth);
            if (width === 390) await keyboardNav(page, view);
        }
    }
    for (const scheme of ['light', 'dark']) for (const auth of [false, true]) {
        const width = (scheme === 'dark') === auth ? 1280 : 390;
        await tab(width, scheme, async (page) => {
            await openDirect(page, width, scheme, auth);
            if (auth) await ready(page.evaluate);
            assert.ok(await byText(page.evaluate, 'Fixture Recording'), 'the allowed recording announcement stays visible');
            assert.ok(!await byText(page.evaluate, 'expired before reading'), 'expired row is absent');
            await bothWidths(page, page.evaluate, width, auth);
        });
        await tab(width, scheme, async (page) => {
            await page.goto(origin + '/?scheme=' + scheme + (auth ? '&auth=1' : ''), { quietMs: 70, maxMs: 6000 });
            const view = await frameView(page);
            await wait(() => byText(view, 'Fixture Recording'), 'framed room renders notice');
            if (auth) await ready(view);
            assert.equal(await view('location.hash'), '#oc-feed');
            assert.equal(await view('new URL(location.href).searchParams.get("oc_from")'), origin);
            assert.equal(await view('document.documentElement.style.colorScheme'), scheme);
            await bothWidths(page, view, width, auth);
        });
        console.log('  browser 390/1280 ' + scheme + ': direct and frame; ' + (auth ? 'signed-in' : 'guest'));
    }
});

on('room')('reconnect does not confuse repeated text, replays ordered current IDs, confirms transformed sends, and retains a later draft', async () => {
    await tab(390, 'light', async (page) => {
        const view = page.evaluate;
        await page.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + browserControls.toString() + ')()' });
        await openDirect(page, 390, 'light', true);
        await ready(view);
        await wait(() => byText(view, 'soon removed'), 'initial history');
        await view('window.fixtureMissSend=true;window.fixtureHoldHistory=true;window.fixtureCaptureSendExpiry=true;');
        await type(view, 'a familiar line', true);
        await wait(() => view('document.getElementById("oc-input").disabled'), 'the original socket dropped before sending');
        await h.db.run('UPDATE chat_messages SET is_deleted = 1 WHERE id = ?', [removed]);
        await h.db.run('UPDATE chat_messages SET message = ?, edited_at = ? WHERE id = ?', ['updated away', h.sqliteNow(), edits]);
        const oldId = await seed('older missed during reconnect');
        const missedMeta = { kind: 'vod_link', url: 'https://openvibe.live/v/missed', title: 'Missed recording' };
        const missedId = await seed('missed recording', { type: 'system', meta: missedMeta });
        await wait(() => view('typeof window.fixtureReleaseHistory === "function"'), 'capture the reconnect snapshot before releasing it');
        const newId = await seed('newer realtime during snapshot');
        await chat.broadcastToChannelRoom(owner.id, null, { type: 'chat', id: newId, channel_user_id: owner.id, username: 'Fixture', message: 'newer realtime during snapshot' });
        await wait(() => byText(view, 'newer realtime during snapshot'), 'realtime line arrived before old snapshot');
        const liveMeta = { kind: 'vod_link', url: 'https://openvibe.live/v/new', title: 'Live recording' };
        const liveId = await seed('live recording', { type: 'system', meta: liveMeta });
        await chat.broadcastToChannelRoom(owner.id, null, { type: 'chat', message_type: 'system', id: liveId, channel_user_id: owner.id, message: 'live recording', metadata: liveMeta });
        const watch = (id, meta) => view(`(() => {const a=document.querySelector('#oc-feed [data-id="${id}"] a.oc-ev--vod');return a?.href===${JSON.stringify(meta.url)} && a.textContent.includes("Watch") && a.getBoundingClientRect().width>0;})()`);
        await wait(() => watch(liveId, liveMeta), 'new recording has its Watch destination before backfill');
        await view('window.fixtureReleaseHistory()');
        await wait(() => byText(view, 'older missed during reconnect'), 'older missed row restored');
        assert.equal(await draft(view), 'a familiar line', 'same older text cannot confirm the missed send');
        assert.equal(await byText(view, 'soon removed'), false);
        assert.equal(await byText(view, 'old version of a line'), false);
        assert.equal(await byText(view, 'updated away'), true);
        assert.ok(await byText(view, '?!'), 'a saved punctuation reaction survives reconnect');
        assert.ok(await watch(missedId, missedMeta), 'recording recovered only from history has its Watch destination');
        assert.ok(await watch(liveId, liveMeta), 'live recording remains a Watch link after reconciliation');
        assert.ok(await view(`document.querySelector('#oc-feed [data-id="${edits}"] .oc-edited[data-edited-at]')?.textContent.includes('edited')`), 'an edit received through backfill carries its marker');
        const keys = await view('Array.from(document.querySelectorAll("#oc-feed [data-id]"), n=>n.dataset.id)');
        assert.ok(keys.indexOf(oldId) < keys.indexOf(newId) && keys.filter((x) => x === newId).length === 1);
        // Let the unconfirmed attempt become retryable without resending. The next ordinary edits
        // and accepted /spoiler use an independent receipt, not echo text.
        await view('window.fixtureExpireSend()');
        await wait(() => view('document.getElementById("oc-channel-note").textContent.includes("not confirmed")'), 'lost send restores manual retry');
        let held;
        const reply = chat._channelSendResult;
        chat._channelSendResult = function (ws, id, fields) {
            if (fields.status === 'sent' && !held) { held = () => reply.call(this, ws, id, fields); return; }
            return reply.call(this, ws, id, fields);
        };
        try {
            await type(view, '/spoiler a fictional cue', true);
            await wait(() => !!held, 'the exact transformed send is durably saved');
            await wait(() => byText(view, 'a fictional cue'), 'the transformed live row arrived');
            assert.equal(await draft(view), '/spoiler a fictional cue', 'a public echo is not confirmation');
            await type(view, 'a different in-flight draft', true);
            assert.ok(await view('document.getElementById("oc-channel-note").textContent.includes("last send")'));
            assert.ok(!await h.db.get('SELECT id FROM chat_messages WHERE message = ?', ['a different in-flight draft']));
            held();
            assert.equal(await draft(view), 'a different in-flight draft');
        } finally { chat._channelSendResult = reply; }
        // Drop the socket after save but before receipt. The new socket asks for this exact send,
        // including the case where the wire text is transformed rather than equal to the draft.
        let lost = false;
        chat._channelSendResult = function (ws, id, fields) {
            if (fields.status === 'sent' && !lost) { lost = true; ws.terminate(); return; }
            return reply.call(this, ws, id, fields);
        };
        const origClock = chat._testNow;
        try {
            chat._testNow = () => Date.now() + 2500;
            await type(view, '/spoiler second confirmed cue', true);
            await wait(() => lost, 'persisted receipt was lost with the socket');
            await wait(() => view('document.getElementById("oc-input").value === ""'), 'private receipt returns after reconnect and clears the matching unchanged draft');
            assert.ok(await byText(view, 'second confirmed cue'));
        } finally { chat._testNow = origClock; chat._channelSendResult = reply; }
    });
});

on('room')('a successful /me is shown and acknowledged without persistence; a declined one keeps its draft', async () => {
    await tab(390, 'dark', async (page) => {
        const view = page.evaluate;
        await page.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + browserControls.toString() + ')()' });
        await openDirect(page, 390, 'dark', true);
        await ready(view);
        const old = chat._testNow;
        try {
            chat._testNow = () => Date.now() + 10000;
            await type(view, '/me waves hello', true);
            await wait(() => view('Array.from(document.querySelectorAll("#oc-feed .oc-msg")).some(r=>r.textContent.includes("waves hello"))'), 'action reaches the actual room');
            await wait(() => view('document.getElementById("oc-input").value === ""'), 'only a successful private action acknowledgement clears the draft');
            assert.equal(await h.db.get('SELECT id FROM chat_messages WHERE message LIKE ?', ['%waves hello%']) || null, null, 'ephemeral action was not made permanent');
            chat._testNow = () => Date.now() + 15000;
            await type(view, '/me', true);
            await wait(() => view('document.getElementById("oc-channel-note").textContent.includes("Usage: /me")'), 'the actual rejection is shown');
            assert.equal(await draft(view), '/me');
            // A transient action cannot be recovered from durable history. Lose only its private
            // acknowledgement: do not send that unchanged action again or clear the user's draft.
            const reply = chat._channelSendResult;
            chat._channelSendResult = function (ws, id, r) { if (r.status !== 'performed') return reply.call(this, ws, id, r); };
            try {
                chat._testNow = () => Date.now() + 20000;
                await view('const timer=window.setTimeout;window.setTimeout=(f,ms,...a)=>timer(f,ms===8000?200:ms,...a);const s=window.testChannelSocket,send=s.send.bind(s);window.actionSends=0;s.send=raw=>{if(JSON.parse(raw).type==="chat")window.actionSends++;return send(raw);}');
                await type(view, '/me second wave', true);
                await wait(() => view('document.getElementById("oc-channel-note").textContent.includes("may already have appeared")'), 'uncertain action is not falsely refused');
                await submit(view);
                assert.equal(await view('window.actionSends'), 1, 'unchanged uncertain action was not sent twice');
                assert.equal(await draft(view), '/me second wave');
            } finally { chat._channelSendResult = reply; }
        } finally { chat._testNow = old; }
    });
});

on('room')('temporary socket sign-in and offline → started → ended lifecycle rearm the intended room', async () => {
    await tab(390, 'dark', async (page) => {
        await page.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + browserControls.toString() + ')();window.fixtureAuthGap=true;' });
        await openDirect(page, 390, 'dark', true);
        await ready(page.evaluate);
        assert.equal(await page.evaluate('document.querySelector("#oc-channel-status").textContent'), '@channelstar');
        const streamId = h.addStream(owner.id, h.addChannel(owner.id));
        const srv = [...chat.clients].find(([, c]) => c.channelEmbed && c.user?.id === me.id);
        assert.ok(srv, 'the authenticated exact room is joined on the server');
        await h.ctx.sync();
        await wait(() => page.evaluate('document.querySelector("#oc-channel-status").textContent==="Live now" && !document.querySelector("#oc-input").disabled'), 'start joined active stream');
        h.live.streams.delete(streamId); // omitted from the active projection on a normal end
        await h.ctx.sync();
        await wait(() => page.evaluate('document.querySelector("#oc-channel-status").textContent==="@channelstar" && !document.querySelector("#oc-input").disabled'), 'end returns to the offline room');
    });
});

function run(lane) {
    const t = suite('channel embed ' + lane + ' Chrome');
    for (const c of cases) if (c.lane === 'both' || c.lane === lane) t(c.name, c.fn);
    return t.run(async () => { if (chrome) await chrome.close(); if (parent) await close(parent); if (h) await h.close(); });
}
if (require.main === module) run('room');
module.exports = { run };
