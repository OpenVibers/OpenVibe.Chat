'use strict';
/**
 * "Opening chat" ends (12-23, the owner on openvibe.live/chat at 390 px with POST /embed/session blocked: still spinning
 * after 14 s, nothing to press). embed-app.js on the bootstrap page, with a moved clock and a stub upstream:
 *   - the request fails once: tried again after 1 s, and the page opens, with no words of trouble;
 *   - it fails always: tried at 0, 1, 4 and 12 s, then no more on its own; at 6 s the page says Chat is not answering
 *     (not "this browser keeps no sign-in"), with Try again, and tells the host; Try again, the host's ov-chat-retry,
 *     the network coming back and the page being shown again each try once more;
 *   - it answers slowly: nothing sent twice while it waits, the words at 6 s, and the page opens when the answer comes;
 *     a request that hangs 15 s is stopped and tried again;
 *   - a newer token (another account) while one is out stops the one out, and its late answer opens nothing (also where
 *     a request cannot be stopped);
 *   - it comes back after an offline spell: the page opens on 'online';
 *   - a browser that cannot stop a request (no AbortController) and a request that hangs: tried again at 15 s, and Try
 *     again works at once, while one for another token is waited for (12-23 review);
 *   - only the embedding parent's token signs the frame in, never another window on a listed site (12-23 review).
 *   node test/embed-signin-retry.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const script = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'embed-app.js'), 'utf8');
const HOST = 'https://openvibe.live';
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(setImmediate); };

function boot({ abort = true } = {}) {
    let now = 0, seq = 0;
    const timers = new Map();
    const node = (cls, hidden) => {
        const fns = {};
        return { cls, hidden, addEventListener: (t, f) => { fns[t] = f; }, click: () => fns.click && fns.click() };
    };
    const parts = { '.oc-embed-wait': node('wait', false), '.oc-embed-fallback': node('fallback', true), '.oc-embed-trouble': node('trouble', true), '.oc-embed-retry': node('retry', false) };
    const bootEl = { isConnected: true, getAttribute: (k) => (k === 'data-path' ? '/messages' : null), querySelector: (s) => parts[s] || null };
    const handlers = {}, docHandlers = {}, toHost = [], calls = [], replaced = [];
    // The embedding parent: tokens come from it, and what the frame tells the host goes to it.
    const parent = { postMessage: (msg, to) => toHost.push({ msg, to }) };
    const win = { parent, addEventListener: (t, f) => { handlers[t] = f; }, sessionStorage: { getItem: () => null, setItem() {} } };
    win.window = win;
    const html = { getAttribute: () => HOST, style: { setProperty() {}, getPropertyValue: () => '', getPropertyPriority: () => '' }, classList: { add() {}, remove() {} } };
    const document = { documentElement: html, getElementById: (id) => (id === 'oc-embed-boot' ? bootEl : null), addEventListener: (t, f) => { docHandlers[t] = f; }, hidden: false };
    // The upstream: each call waits until the test answers it; a stopped request rejects like the browser's.
    const fetch = (url, init = {}) => new Promise((resolve, reject) => {
        const c = { url, init, at: now, ok: () => resolve({ ok: true, json: async () => ({ signed_in: true }) }), fail: () => reject(new TypeError('Failed to fetch')), status: (n) => resolve({ ok: false, status: n, json: async () => ({}) }), aborted: false };
        if (init.signal) init.signal.addEventListener('abort', () => { c.aborted = true; reject(new Error('AbortError')); });
        calls.push(c);
        if (t.auto === 'fail' && url === '/embed/session') { c.done = true; c.fail(); }
    });
    const ctx = {
        window: win, document, fetch, AbortController: abort ? AbortController : undefined, JSON, location: { replace: (p) => replaced.push(p), pathname: '/embed/app' },
        setTimeout: (fn, ms) => { timers.set(++seq, { fn, at: now + (ms || 0) }); return seq; },
        clearTimeout: (id) => timers.delete(id),
    };
    vm.runInNewContext(script, ctx);
    const t = {
        parts, toHost, calls, replaced, document, handlers, parent, window: win,
        auto: null,
        get now() { return now; },
        sessions: () => calls.filter((c) => c.url === '/embed/session'),
        token: async (token, from = HOST, source = parent) => { handlers.message({ origin: from, source, data: { type: 'ov-chat-token', token } }); await settle(); },
        hostRetry: async () => { handlers.message({ origin: HOST, source: parent, data: { type: 'ov-chat-retry' } }); await settle(); },
        online: async () => { handlers.online(); await settle(); },
        shown: async () => { document.hidden = false; docHandlers.visibilitychange(); await settle(); },
        /** Answer the newest open session request, then its whoami. */
        answer: async (how = 'ok') => {
            const open = calls.filter((c) => c.url === '/embed/session' && !c.done && !c.aborted).pop();
            assert.ok(open, 'a session request is out');
            open.done = true; open[how](); await settle();
            if (how === 'ok') { const w = calls.filter((c) => c.url === '/embed/whoami' && !c.done).pop(); if (w) { w.done = true; w.ok(); await settle(); } }
        },
        /** Move the clock on, running each timer when its time comes. */
        advance: async (ms) => {
            const end = now + ms;
            for (;;) {
                const due = [...timers.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
                if (!due) break;
                timers.delete(due[0]); now = due[1].at; due[1].fn(); await settle();
            }
            now = end;
        },
    };
    return t;
}

(async () => {
    // Fails once.
    {
        const t = boot();
        await t.token('fixture-person-a');
        assert.strictEqual(t.sessions().length, 1);
        await t.answer('fail');
        await t.advance(999);
        assert.strictEqual(t.sessions().length, 1, 'not before 1 s');
        await t.advance(1);
        assert.strictEqual(t.sessions().length, 2, 'tried again after 1 s');
        assert.strictEqual(JSON.parse(t.sessions()[1].init.body).token, 'fixture-person-a', 'with the same token');
        await t.answer('ok');
        assert.deepStrictEqual(t.replaced, ['/messages'], 'the page opens');
        await t.advance(20000);
        assert.ok(t.parts['.oc-embed-trouble'].hidden, 'no words of trouble after it opened');
        assert.ok(t.parts['.oc-embed-fallback'].hidden);
        assert.strictEqual(t.sessions().length, 2, 'nothing more sent');
        assert.ok(t.toHost.some((m) => m.msg.type === 'ov-chat-ready' && m.to === HOST));
    }
    // Fails always: 0, 1, 4, 12 s; the words at 6 s; then Try again, the host, the network and the page.
    {
        const t = boot();
        t.auto = 'fail';
        await t.token('fixture-person-a');
        const failAll = async () => { for (const c of t.sessions().filter((c) => !c.done && !c.aborted)) { c.done = true; c.fail(); } await settle(); };
        await t.advance(5999);
        assert.deepStrictEqual(t.sessions().map((c) => c.at), [0, 1000, 4000]);
        assert.ok(t.parts['.oc-embed-trouble'].hidden, 'no words before 6 s');
        await t.advance(1);
        assert.strictEqual(t.parts['.oc-embed-trouble'].hidden, false, 'Chat is not answering, at 6 s');
        assert.strictEqual(t.parts['.oc-embed-wait'].hidden, true, 'the opening words go');
        assert.strictEqual(t.parts['.oc-embed-fallback'].hidden, true, 'not "this browser keeps no sign-in"');
        assert.deepStrictEqual(t.toHost.filter((m) => m.msg.type === 'ov-chat-trouble').map((m) => m.to), [HOST], 'the host is told, once');
        await t.advance(60000);
        assert.deepStrictEqual(t.sessions().map((c) => c.at), [0, 1000, 4000, 12000], 'then no more on its own');
        assert.strictEqual(t.parts['.oc-embed-fallback'].hidden, true, 'the old 8 s fallback stays away');
        t.auto = null;
        await t.online();
        assert.strictEqual(t.sessions().length, 5, 'the network came back');
        await t.online();
        assert.strictEqual(t.sessions().length, 5, 'not twice while one is out');
        await failAll();
        await t.shown();
        assert.strictEqual(t.sessions().length, 6, 'the page was shown again');
        await failAll();
        t.parts['.oc-embed-retry'].click(); await settle();
        assert.strictEqual(t.sessions().length, 7, 'Try again');
        await failAll();
        await t.advance(1000);
        assert.strictEqual(t.sessions().length, 8, 'and the 1, 3, 8 s again');
        await failAll();
        await t.hostRetry();
        assert.strictEqual(t.sessions().length, 9, "the host's ov-chat-retry");
        await t.answer('ok');
        assert.deepStrictEqual(t.replaced, ['/messages'], 'it opens when Chat answers');
        t.parts['.oc-embed-retry'].click(); await settle();
        assert.strictEqual(t.sessions().length, 9, 'nothing after it opened');
    }
    // A 401 or a 500 is a failure too, never "signed out".
    {
        const t = boot();
        await t.token('fixture-person-a');
        await t.answer('status');
        await t.advance(1000);
        assert.strictEqual(t.sessions().length, 2);
        assert.deepStrictEqual(t.replaced, [], 'a refused sign-in opens nothing');
    }
    // Answers slowly; a hang is stopped at 15 s.
    {
        const t = boot();
        await t.token('fixture-person-a');
        await t.advance(6000);
        assert.strictEqual(t.parts['.oc-embed-trouble'].hidden, false, 'the words at 6 s while it waits');
        assert.strictEqual(t.sessions().length, 1, 'nothing sent twice while it waits');
        await t.online(); await t.shown();
        assert.strictEqual(t.sessions().length, 1, 'the network or the page do not send it again while it waits');
        await t.advance(3000);
        await t.answer('ok');
        assert.deepStrictEqual(t.replaced, ['/messages'], 'opens on the slow answer');

        const h = boot();
        await h.token('fixture-person-a');
        await h.advance(15000);
        assert.ok(h.sessions()[0].aborted, 'a hang is stopped at 15 s');
        await h.advance(1000);
        assert.strictEqual(h.sessions().length, 2, 'and tried again');
        await h.answer('ok');
        assert.deepStrictEqual(h.replaced, ['/messages']);
    }
    // A newer token while one is out: the old one stops, and its late answer opens nothing.
    {
        const t = boot();
        await t.token('fixture-person-a');
        const first = t.sessions()[0];
        await t.token('fixture-person-b');
        assert.ok(first.aborted, 'the old request is stopped');
        assert.strictEqual(JSON.parse(t.sessions()[1].init.body).token, 'fixture-person-b');
        first.ok(); await settle();
        assert.deepStrictEqual(t.replaced, [], 'a late answer for the old token opens nothing');
        await t.answer('fail');
        await t.advance(1000);
        assert.strictEqual(JSON.parse(t.sessions()[2].init.body).token, 'fixture-person-b', 'the retry carries the newest token');
        await t.answer('ok');
        assert.deepStrictEqual(t.replaced, ['/messages'], 'opened once');
    }
    // A browser that cannot stop a request: the newest waits for the old one, whose answer opens nothing.
    {
        const t = boot({ abort: false });
        await t.token('fixture-person-a');
        const first = t.sessions()[0];
        await t.token('fixture-person-b');
        assert.strictEqual(t.sessions().length, 1, 'the newest waits until the old one is back');
        first.done = true; first.ok(); await settle();
        const firstWho = t.calls.find((c) => c.url === '/embed/whoami');
        assert.ok(!firstWho, 'the old token goes no further');
        assert.strictEqual(JSON.parse(t.sessions()[1].init.body).token, 'fixture-person-b', 'then the newest goes, last');
        assert.deepStrictEqual(t.replaced, [], 'and opens nothing');
        await t.answer('ok');
        assert.deepStrictEqual(t.replaced, ['/messages'], 'the newest token opens it, once');
    }
    // Back after an offline spell.
    {
        const t = boot();
        t.auto = 'fail';
        await t.token(null);
        await t.advance(30000);
        t.auto = null;
        assert.strictEqual(t.sessions().length, 4);
        assert.strictEqual(t.parts['.oc-embed-trouble'].hidden, false);
        await t.online();
        await t.answer('ok');
        assert.deepStrictEqual(t.replaced, ['/messages'], 'opens when the network is back');
        assert.strictEqual(JSON.parse(t.sessions()[4].init.body).token, null, 'signed out stays signed out');
    }
    // Only the embedding parent on a listed site can ask for another try.
    {
        const t = boot();
        await t.token('fixture-person-a');
        await t.answer('fail');
        t.handlers.message({ origin: 'https://evil.example', source: t.parent, data: { type: 'ov-chat-retry' } });
        t.handlers.message({ origin: HOST, source: { postMessage() {} }, data: { type: 'ov-chat-retry' } });
        await settle();
        assert.strictEqual(t.sessions().length, 1, 'another site, or another window, is not heard');
    }
    // 12-23 review: no AbortController and a request that never comes back. Main's code waited for it for good: neither
    // the 15 s nor Try again sent anything, and the page sat on "Chat is not answering" with nothing that worked.
    {
        const t = boot({ abort: false });
        await t.token('fixture-person-a');
        const hung = t.sessions()[0];
        await t.advance(6000);
        assert.strictEqual(t.parts['.oc-embed-trouble'].hidden, false, 'the words (and the link) at 6 s');
        t.parts['.oc-embed-retry'].click(); await settle();
        assert.strictEqual(t.sessions().length, 2, 'Try again sends at once, though the old one cannot be stopped');
        assert.strictEqual(JSON.parse(t.sessions()[1].init.body).token, 'fixture-person-a', 'with the same token');
        await t.answer('ok');
        assert.deepStrictEqual(t.replaced, ['/messages'], 'and it opens');
        hung.done = true; hung.ok(); await settle();
        assert.deepStrictEqual(t.replaced, ['/messages'], 'the old one coming back late opens nothing more');
        assert.strictEqual(t.calls.filter((c) => c.url === '/embed/whoami').length, 1);
    }
    {   // Nobody presses anything: a hang counts as failed at 15 s, and it is tried again 1 s later.
        const t = boot({ abort: false });
        await t.token('fixture-person-a');
        await t.advance(15999);
        assert.strictEqual(t.sessions().length, 1, 'nothing more before 16 s');
        await t.advance(1);
        assert.strictEqual(t.sessions().length, 2, 'tried again after the 15 s and the 1 s');
        await t.answer('ok');
        assert.deepStrictEqual(t.replaced, ['/messages']);
    }
    {   // A hung request for another account still holds up the newest token, whose cookie must be the last set.
        const t = boot({ abort: false });
        await t.token('fixture-person-a');
        const hung = t.sessions()[0];
        await t.token('fixture-person-b');
        t.parts['.oc-embed-retry'].click(); await settle();
        await t.advance(60000);
        assert.strictEqual(t.sessions().length, 1, "person b's sign-in waits while person a's cannot be stopped");
        assert.strictEqual(t.parts['.oc-embed-trouble'].hidden, false, 'meanwhile the page says so, with the link');
        hung.done = true; hung.fail(); await settle();
        assert.strictEqual(t.sessions().length, 2, 'then the newest goes');
        assert.strictEqual(JSON.parse(t.sessions()[1].init.body).token, 'fixture-person-b');
        await t.answer('ok');
        assert.deepStrictEqual(t.replaced, ['/messages'], 'and opens, once');
    }
    // 12-23 review: another window on a listed site that holds a reference to the frame cannot switch its account.
    {
        const t = boot();
        await t.token('fixture-person-b', HOST, { postMessage() {} });
        assert.strictEqual(t.sessions().length, 0, 'a token from a window that is not the parent signs nothing in');
        assert.strictEqual(t.window.OpenVibeNavbar.viewerToken(), '', 'nor becomes the token the composer uses');
        await t.token('fixture-person-a');
        assert.strictEqual(t.sessions().length, 1, "the parent's token does");
        await t.token('fixture-person-b', HOST, { postMessage() {} });
        assert.strictEqual(t.sessions().length, 1, 'and another window cannot replace it');
        assert.strictEqual(JSON.parse(t.sessions()[0].init.body).token, 'fixture-person-a');
        assert.strictEqual(t.sessions()[0].aborted, false, "the parent's sign-in goes on");
        await t.answer('ok');
        assert.deepStrictEqual(t.replaced, ['/messages']);
    }
    console.log('embed-signin-retry: fails once, always, slowly, a newer token, offline spell, a request that cannot be stopped, another window: all open or say so');
})().catch((e) => { console.error(e); process.exit(1); });
