'use strict';
/**
 * The Share step after a host starts a party (plan 204; config-agent-1205 L1211: at 390x844 the host could open its
 * room, but the bare room address it copied gave the guest a 404).
 *
 *   - Start the party lands the host on /p/<slug>?k=…; that page has a Share step whose link is that keyed address,
 *     with Copy, Share and Done, and the link it shows is one a signed-out guest and a signed-in friend can open;
 *   - the page has no canonical or og:url (a phone's own Share sends the canonical: the bare address, the 404);
 *   - the key is never written into the HTML; the page reads it from its own address;
 *   - no step for a member who is not the host, for the host on the bare address, for a key the host has since
 *     replaced (Invite's new link), or once the party has ended;
 *   - Copy that fails says so and selects the link, never "copied"; Done hides it for this tab.
 *
 *   node test/party-share-step.test.js
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('party share step');
const PARTY_JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'party.js'), 'utf8');
const MEDIA_URL = 'https://openvibe.media/vod/friday.webm';
let h, ann, bob, cat, slug, key, startedAt;

function raw(method, p, { u = null, form = null } = {}) {
    return new Promise((resolve, reject) => {
        const body = form ? new URLSearchParams(form).toString() : null;
        const req = http.request({
            host: '127.0.0.1', port: h.port, path: p, method,
            headers: { host: 'openvibe.party', ...(u ? { cookie: `ov_token=${u.token}` } : {}), ...(body ? { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body) } : {}) },
        }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
        });
        req.on('error', reject);
        req.end(body || undefined);
    });
}
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };

/** Run party.js on the page Chat served, at the address it was served for, signed in as `who`. */
function run(html, address, who, { clipboard = 'ok', session = {} } = {}) {
    const { window, document } = parseHTML(html);
    for (const tag of ['audio', 'video']) {
        const proto = Object.getPrototypeOf(document.createElement(tag));
        if (typeof proto.pause !== 'function') proto.pause = function () {};
        if (typeof proto.play !== 'function') proto.play = function () { return Promise.resolve(); };
    }
    window.HTMLElement.prototype.focus = function () { this.ownerDocument.__focused = this; };
    window.HTMLElement.prototype.select = function () { this.ownerDocument.__selected = this; };
    Object.defineProperty(document, 'cookie', { configurable: true, get: () => (who ? `ov_token=${who.token}` : '') });
    const u = new URL(address);
    const copied = [], sheets = [], store = {};
    const sessionStore = { ...session };
    const sockets = [];
    function WebSocket() { this.readyState = 0; this.send = () => {}; this.close = () => {}; sockets.push(this); }
    const clip = clipboard === 'none' ? undefined : {
        writeText: (text) => { copied.push(text); return clipboard === 'ok' ? Promise.resolve() : Promise.reject(new Error('denied')); },
    };
    const ctx = vm.createContext({
        window, document, console, URL, URLSearchParams, WebSocket,
        navigator: { userAgent: 'node', clipboard: clip },
        location: { protocol: u.protocol, host: u.host, pathname: u.pathname, search: u.search, href: u.href },
        localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
        sessionStorage: { getItem: (k) => (k in sessionStore ? sessionStore[k] : null), setItem: (k, v) => { sessionStore[k] = String(v); } },
        fetch: () => new Promise(() => {}),
        setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    });
    ctx.window.WebSocket = WebSocket;
    // Shared's sheet as the page sees it: a <dialog class="ov-share"> that locks the page's scroll.
    ctx.window.OVShare = {
        open: (o) => {
            const d = document.createElement('dialog'); d.className = 'ov-share'; document.body.appendChild(d);
            document.documentElement.classList.add('ov-share-locked');
            sheets.push(o); return Promise.resolve(null);
        },
    };
    vm.runInContext(PARTY_JS, ctx);
    const step = document.querySelector('[data-party-share]');
    const click = (sel) => step.querySelector(sel).dispatchEvent(new window.Event('click', { bubbles: true }));
    const frame = (m) => { const ws = sockets[sockets.length - 1]; if (ws && ws.onmessage) ws.onmessage({ data: JSON.stringify(m) }); };
    return {
        document, copied, sheets, sessionStore, click, frame,
        shown: !!(step && !step.hidden),
        link: step && step.querySelector('.pt-share-link') ? step.querySelector('.pt-share-link').value : null,
        said: () => (step.querySelector('.pt-share-said') || {}).textContent || '',
        step,
    };
}

t('boot', async () => {
    h = await boot({ env: { CHAT_PARTY_URL: 'https://openvibe.party', CHAT_PARTY_OAUTH_REDIRECT_URI: 'https://openvibe.party/auth/callback',
        CHAT_PARTY_CONNECT_SECRET: 'party-test-shared-secret-01234567890123456789' } });
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    cat = h.addUser('cat', { subject: ids.newId('user') });
    for (const u of [ann, bob, cat]) await h.ctx.upsertUser(h.live.users.get(u.id));
});

t('Start the party lands the host on a Share step whose link opens the party for a guest', async () => {
    const started = await raw('POST', '/new', { u: ann, form: { media: MEDIA_URL, title: 'Friday film' } });
    assert.strictEqual(started.status, 303, started.text);
    const m = /^\/p\/([a-z0-9-]+)\?k=([^&]+)$/.exec(started.headers.location || '');
    assert.ok(m, `the host lands on the keyed address: ${started.headers.location}`);
    slug = m[1]; key = decodeURIComponent(m[2]); startedAt = `https://openvibe.party${started.headers.location}`;

    const shell = await raw('GET', started.headers.location, { u: ann });
    assert.strictEqual(shell.status, 200, shell.text);
    assert.ok(/data-party-share hidden/.test(shell.text), 'the shell has the Share step, hidden until the link is in it');
    assert.ok(!shell.text.includes(key), 'the key is never written into the page');
    assert.ok(!/rel="canonical"/.test(shell.text), 'no canonical: a phone would share the bare address');
    assert.ok(!/og:url/.test(shell.text), 'no og:url either');

    const page = run(shell.text, startedAt, ann);
    assert.ok(page.shown, 'the Share step is shown');
    assert.strictEqual(page.link, `https://openvibe.party/p/${slug}?k=${encodeURIComponent(key)}`, 'its link carries the key');
    assert.ok(/Your party is ready/.test(page.step.textContent));
    for (const sel of ['.pt-share-copy', '.pt-share-send', '.pt-share-done']) assert.ok(page.step.querySelector(sel), sel);

    // The link the step shows is what a guest can open: signed out, they get the invitation; a friend joins.
    const linkPath = new URL(page.link).pathname + new URL(page.link).search;
    assert.strictEqual((await raw('GET', linkPath)).status, 200, 'a signed-out guest opens the link');
    const friend = await raw('GET', linkPath, { u: bob });
    assert.strictEqual(friend.status, 200, 'a signed-in friend opens it');
    // The bare address is what gave the guest the 404: it still does, which is why the step never offers it.
    assert.strictEqual((await raw('GET', `/p/${slug}`, { u: cat })).status, 404, 'the bare address is the 404');
    assert.strictEqual((await raw('GET', `/p/${slug}`)).status, 404);
});

t('Copy copies the keyed link, Share opens the sheet with it, Done hides it for this tab', async () => {
    const shell = await raw('GET', new URL(startedAt).pathname + new URL(startedAt).search, { u: ann });
    const page = run(shell.text, startedAt, ann);
    page.click('.pt-share-copy');
    await flush();
    assert.deepStrictEqual(page.copied, [page.link]);
    assert.ok(/Link copied/.test(page.said()), page.said());
    page.click('.pt-share-send');
    assert.strictEqual(page.sheets.length, 1);
    assert.strictEqual(page.sheets[0].url, page.link);
    page.click('.pt-share-done');
    assert.strictEqual(page.step.hidden, true);
    assert.strictEqual(page.sessionStore[`ov-party-shared:${slug}`], '1');
    const again = run(shell.text, startedAt, ann, { session: page.sessionStore });
    assert.strictEqual(again.shown, false, 'Done holds for the tab');
});

t('End while the step is open takes the step and the sheet it opened with it (main #1019: no link to an ended party)', async () => {
    const shell = await raw('GET', new URL(startedAt).pathname + new URL(startedAt).search, { u: ann });
    const page = run(shell.text, startedAt, ann);
    assert.ok(page.shown, 'the Share step is shown');
    page.click('.pt-share-send');
    assert.strictEqual(page.sheets.length, 1);
    assert.ok(page.document.querySelector('dialog.ov-share'), 'the sheet is open');
    page.step.querySelector('.pt-share-copy').focus();
    page.frame({ type: 'party_ended', room: slug, ended_at: new Date().toISOString() });
    assert.ok(page.document.querySelector('.oc-party-ended'), 'the page is the ended one');
    // Booleans, not nodes: a failed strictEqual on a DOM node would try to print the whole document.
    assert.strictEqual(!!page.document.querySelector('[data-party-share]'), false, 'the Share step is gone, its keyed link with it');
    assert.strictEqual(!!page.document.querySelector('.pt-share-link'), false);
    assert.strictEqual(!!page.document.querySelector('dialog.ov-share'), false, 'the sheet the step opened is closed');
    assert.ok(!page.document.documentElement.classList.contains('ov-share-locked'), 'the page scrolls again');
});

t('a Copy that fails says so and selects the link, never "copied"', async () => {
    const shell = await raw('GET', new URL(startedAt).pathname + new URL(startedAt).search, { u: ann });
    for (const clipboard of ['fail', 'none']) {
        const page = run(shell.text, startedAt, ann, { clipboard });
        page.click('.pt-share-copy');
        await flush();
        assert.ok(/did not work/.test(page.said()), `${clipboard}: ${page.said()}`);
        assert.ok(!/copied/i.test(page.said()));
        assert.strictEqual(page.document.__selected, page.step.querySelector('.pt-share-link'), 'the link is selected to copy by hand');
    }
});

t('no step for a member who is not the host, or for the host on the bare address', async () => {
    const asBob = await raw('GET', new URL(startedAt).pathname + new URL(startedAt).search, { u: bob });
    assert.strictEqual(asBob.status, 200);
    assert.ok(!/data-party-share/.test(asBob.text), 'a member with the link is not the host');
    assert.strictEqual(run(asBob.text, startedAt, bob).shown, false);
    const bare = await raw('GET', `/p/${slug}`, { u: ann });
    assert.strictEqual(bare.status, 200);
    assert.ok(!/data-party-share/.test(bare.text), 'the host on the bare address has Invite (a new link), not this step');
    const wrong = await raw('GET', `/p/${slug}?k=not-the-key`, { u: ann });
    assert.ok(!/data-party-share/.test(wrong.text), 'a wrong key draws no step');
});

t('a key the host has replaced, or an ended party, draws no step', async () => {
    const fresh = await h.http('POST', `/api/chat/rooms/${slug}/party/invite`, { token: ann.token, body: {} });
    assert.strictEqual(fresh.status, 200, fresh.text);
    const old = await raw('GET', new URL(startedAt).pathname + new URL(startedAt).search, { u: ann });
    assert.strictEqual(old.status, 200);
    assert.ok(!/data-party-share/.test(old.text), 'the old key no longer opens the party for a guest, so no step offers it');
    const next = new URL(fresh.body.join_url);
    const now = await raw('GET', next.pathname + next.search, { u: ann });
    assert.ok(/data-party-share/.test(now.text), 'the new link has the step');
    assert.strictEqual(run(now.text, next.href, ann).link, next.href);

    const ended = await h.http('POST', `/api/chat/rooms/${slug}/party/end`, { token: ann.token, body: {} });
    assert.ok(ended.status >= 200 && ended.status < 300, ended.text);
    const after = await raw('GET', next.pathname + next.search, { u: ann });
    assert.strictEqual(after.status, 200);
    assert.ok(!/data-party-share/.test(after.text), 'an ended party offers nothing to share');
});

t('the step fits a phone: 44 px targets, theme tokens only', async () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'party.css'), 'utf8');
    const block = css.slice(css.indexOf('/* The Share step'), css.indexOf('.pt-frame {'));
    assert.ok(block.length > 100, 'the Share step rules');
    assert.match(block, /\.pt-share-link \{[^}]*min-height: 44px/);
    assert.match(block, /\.pt-share-row button \{[^}]*min-height: 44px/);
    assert.match(block, /\.pt-share-row \{[^}]*flex-wrap: wrap/, 'the buttons wrap instead of widening the page');
    assert.match(block, /\.oc-party \.oc-party-share \{[^}]*min-width: 0/);
    assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(/i.test(block), 'colours come from the theme tokens');
});

t('stop', async () => { await h.close(); });
