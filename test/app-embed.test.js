'use strict';
/**
 * OpenVibe.Chat inside another OpenVibe site (server/web/app-embed-pages.js; the owner, 2026-12-11: "Just use
 * openvibe.chat, like use the interface from there … the same code unified from openvibe.chat"):
 *   - /embed/app is a bootstrap only OpenVibe sites may frame, with the script that asks the host for the token;
 *   - /embed/session signs the frame in from that page only (same origin), with a verified token, as Partitioned
 *     cookies; a bad token is refused; no token opens it signed out;
 *   - a page asked with ov_embed=1 lets those sites frame it and leaves out Chat's own bar and footer; without it,
 *     nothing changes (frame-ancestors 'self', the bar);
 *   - the bootstrap only opens paths on this site.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('app embed');
const SITE = 'https://openvibe.chat';
let h, ann;
const get = (path, headers = {}) => fetch(`${h.base}${path}`, { redirect: 'manual', headers })
    .then(async (r) => ({ status: r.status, text: await r.text(), headers: r.headers }));
const session = (body, headers = {}) => fetch(`${h.base}/embed/session`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, headers: r.headers, cookies: typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [r.headers.get('set-cookie') || ''] }));

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE } });
    ann = h.addUser('ann', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(ann.id));
});

t('only the public channel room may apply the cookieless frame origin', async () => {
    const { frameAncestorsFor } = require('../server/web/app-embed-pages');
    const config = { isProduction: true };
    const state = { headers: { 'sec-fetch-dest': 'iframe' }, query: { oc_from: 'https://openvibe.live' } };
    assert.deepEqual(frameAncestorsFor({ ...state, path: '/channel/ann' }, config), ['https://openvibe.live']);
    for (const path of ['/', '/settings', '/messages', '/r/fixture', '/channel/ann/attachments']) {
        assert.equal(frameAncestorsFor({ ...state, path }, config), null, path);
    }
    assert.equal(frameAncestorsFor({ ...state, path: '/channel/ann', headers: { 'sec-fetch-dest': 'document' } }, config), null);
});

t('the bootstrap: only OpenVibe sites may frame it, and it asks the host for the token', async () => {
    const fromCodes = await get('/embed/app?path=/', { referer: 'https://openvibe.codes/' });
    assert.match(fromCodes.headers.get('content-security-policy'), /frame-ancestors https:\/\/openvibe\.codes;/, 'a known site: itself alone');
    const r = await get('/embed/app?path=/');
    assert.strictEqual(r.status, 200);
    const csp = r.headers.get('content-security-policy');
    assert.match(csp, /frame-ancestors [^;]*https:\/\/openvibe\.live/, 'Live may frame it');
    assert.ok(!/frame-ancestors[^;]*\*/.test(csp), 'not any site');
    assert.match(r.text, /embed-app\.js/);
    assert.match(r.text, /data-embed-origins="[^"]*https:\/\/openvibe\.live/);
    assert.match(r.text, /data-path="\/"/);
    // 12-23: a sign-in that does not get through says so, with a button (embed-app.js; test/embed-signin-retry.test.js).
    assert.match(r.text, /<div class="oc-embed-trouble" role="alert" hidden><p><b>Chat is not answering\.<\/b><\/p><p>It keeps trying by itself\.<\/p><button type="button" class="oc-embed-retry">Try again<\/button><\/div>/);
    const evil = await get('/embed/app?path=//evil.example/x');
    assert.match(evil.text, /data-path="\/"/, 'another host is never opened');
    const scheme = await get('/embed/app?path=javascript:alert(1)');
    assert.match(scheme.text, /data-path="\/"/, 'nor a scheme');
});

t('the session: same origin only, a verified token, Partitioned cookies', async () => {
    const LIVE = 'https://openvibe.live';
    assert.strictEqual((await session({ token: ann.token, origin: LIVE }, { 'sec-fetch-site': 'cross-site' })).status, 403, 'another site cannot sign the frame in');
    assert.strictEqual((await session({ token: 'not.a.token', origin: LIVE }, { 'sec-fetch-site': 'same-origin' })).status, 401, 'a bad token is refused');
    assert.strictEqual((await session({ token: '<script>', origin: LIVE }, { 'sec-fetch-site': 'same-origin' })).status, 400, 'not a token at all');
    assert.strictEqual((await session({ token: ann.token, origin: 'https://evil.example' }, { 'sec-fetch-site': 'same-origin' })).status, 400, 'for a site that is not OpenVibe: no');
    const ok = await session({ token: ann.token, origin: LIVE }, { 'sec-fetch-site': 'same-origin' });
    assert.strictEqual(ok.status, 204);
    const tokenCookie = ok.cookies.find((c) => c.startsWith('ov_token='));
    const embedCookie = ok.cookies.find((c) => c.startsWith('ov_embed='));
    assert.ok(tokenCookie && /HttpOnly/.test(tokenCookie) && /Secure/.test(tokenCookie) && /SameSite=None/.test(tokenCookie) && /Partitioned/.test(tokenCookie), tokenCookie);
    assert.ok(embedCookie && /Partitioned/.test(embedCookie) && embedCookie.startsWith(`ov_embed=${encodeURIComponent(LIVE)};`), embedCookie);
    const code = await session({ token: ann.token, origin: 'https://openvibe.codes' }, { 'sec-fetch-site': 'same-origin' });
    assert.strictEqual(code.status, 204, 'every OpenVibe site in the service manifests, not just the first few');
    const out = await session({ token: null, origin: LIVE }, { 'sec-fetch-site': 'same-origin' });
    assert.strictEqual(out.status, 204, 'no token: signed out');
    assert.ok(out.cookies.some((c) => /^ov_token=;/.test(c) && /Max-Age=0/.test(c)), 'and any old token goes');
});

t('an embedded page: framed by the site that signed it in, no bar of its own; a normal page unchanged', async () => {
    const embedded = await get('/', { cookie: `ov_embed=${encodeURIComponent('https://openvibe.codes')}; ov_token=${ann.token}` });
    assert.strictEqual(embedded.status, 200);
    assert.match(embedded.headers.get('content-security-policy'), /frame-ancestors https:\/\/openvibe\.codes(;|$)/, 'that site alone');
    assert.match(embedded.text, /data-embed-origins="https:\/\/openvibe\.codes"/);
    const forged = await get('/', { cookie: `ov_embed=${encodeURIComponent('https://evil.example')}; ov_token=${ann.token}` });
    assert.match(forged.headers.get('content-security-policy'), /frame-ancestors 'self'/, 'a cookie naming another site is not embedded');
    const legacy = await get('/', { cookie: `ov_embed=1; ov_token=${ann.token}` });
    assert.match(legacy.headers.get('content-security-policy'), /frame-ancestors [^;]*https:\/\/openvibe\.live/, 'a frame signed in before keeps working');
    assert.match(embedded.text, /class="[^"]*oc-embedded/);
    assert.match(embedded.text, /embed-app\.js/);
    assert.ok(!/\/navbar\.js/.test(embedded.text), 'no OpenVibe bar of its own (the host has one)');
    const anon = await get('/', { cookie: `ov_embed=${encodeURIComponent('https://openvibe.live')}` });
    // 12-16 (the owner: "access all the other features of our chat system like friends, servers … from the chat tab of
    // live tho, not just global"): signed out in a frame, the app: the rail around Global, Home and New asking to sign in.
    assert.match(anon.text, /<h1 id="oc-h" class="oc-chan-title">Global<span class="oc-global-title-tail"> chat<\/span><\/h1>/, 'signed out in a frame: Global');
    assert.ok(!/class="oc-hero"/.test(anon.text), "and not Chat's own welcome over it");
    assert.match(anon.text, /<div class="oc-app" data-oc-app/, 'the app around it');
    assert.match(anon.text, /<a class="oc-rail-icon oc-rail-global is-active" href="\/"/, 'Global on the rail');
    assert.match(anon.text, /<a class="oc-rail-icon oc-rail-explore" href="\/servers"/, 'the public servers a tap away');
    assert.match(anon.text, /<a class="oc-rail-icon oc-rail-home" href="\/auth\/login\?next=%2Fmessages"/, 'Home asks to sign in (the host signs in)');
    assert.ok(!/href="\/settings"/.test(anon.text.slice(anon.text.indexOf('oc-chan-head'), anon.text.indexOf('oc-chan-head') + 3000)), 'no settings for someone signed out');
    const script = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'web', 'embed-app.js'), 'utf8');
    assert.match(script, /ov-chat-signin/, 'Sign in asks the host');
    // 12-12 (Live's /chat signed in: a band of nothing under the app): in a frame the app is the frame's height, no navbar's taken off.
    // 12-13 (the owner's phone in the menu's Chat door: "why black line"): edge to edge, no 6 px bands of the page's ground.
    {   const css = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'web', 'chat-shell.css'), 'utf8');
        assert.match(css, /\.oc-embedded \.oc-app \{ height: 100dvh; min-height: 0; \}/);
        assert.match(css, /\.oc-embedded \.oc-main\.oc-main--shell \{ padding: 0; \}/);
        assert.ok(!/100dvh - 12px/.test(css), 'no 12 px taken off anywhere'); }
    {   // 12-12 (the owner: "can't attach images or files"): an embedded page has no navbar, so the composer reads the
        // host's latest token from embed-app.js; with none it offered no Images or Files.
        const vm = require('vm');
        const handlers = {};
        const win = { addEventListener: (t, f) => { handlers[t] = f; }, parent: { postMessage() {} } };
        const ctx = { window: win, document: { documentElement: { getAttribute: () => 'https://openvibe.live' }, getElementById: () => null, addEventListener() {}, hidden: false },
            location: { replace() {} }, fetch: async () => ({ ok: true, json: async () => ({ signed_in: true }) }), setTimeout: () => 0, clearTimeout() {} };
        win.window = win;
        vm.runInNewContext(script, ctx);
        assert.strictEqual(typeof win.OpenVibeNavbar.viewerToken, 'function', 'the composer can ask for the token');
        assert.strictEqual(win.OpenVibeNavbar.viewerToken(), '', 'none before the host sends it');
        handlers.message({ origin: 'https://openvibe.live', data: { type: 'ov-chat-token', token: 'tok-from-host' }, source: { postMessage() {} } });
        assert.strictEqual(win.OpenVibeNavbar.viewerToken(), 'tok-from-host', 'the host\'s latest token');
        handlers.message({ origin: 'https://evil.example', data: { type: 'ov-chat-token', token: 'stolen' }, source: { postMessage() {} } });
        assert.strictEqual(win.OpenVibeNavbar.viewerToken(), 'tok-from-host', 'another origin never sets it');
    }
    assert.match((await get('/')).text, /class="oc-hero"/, 'on openvibe.chat itself the welcome stays');
    const who = await get('/embed/whoami', { cookie: `ov_embed=1; ov_token=${ann.token}` });
    assert.deepStrictEqual(JSON.parse(who.text), { signed_in: true });
    const normal = await get('/', { cookie: `ov_token=${ann.token}` });
    assert.match(normal.headers.get('content-security-policy'), /frame-ancestors 'self'/);
    assert.match(normal.text, /\/navbar\.js/);
    assert.ok(!/oc-embedded/.test(normal.text));
});

t('the framed page\'s chat socket is the person: its session cookie is HttpOnly (the owner, 12-13: "why anon me")', async () => {
    const own = require('../server/config').web.baseUrl;
    const signedIn = `ov_embed=${encodeURIComponent('https://openvibe.live')}; ov_token=${ann.token}`;
    const ws = await h.ws({ ip: '198.51.100.41', origin: own, cookie: signedIn });
    ws.sendJson({ type: 'join' });
    const auth = await ws.next((m) => m.type === 'auth');
    assert.strictEqual(auth.authenticated, true, JSON.stringify(auth));
    assert.strictEqual(auth.user_id, ann.id);
    ws.close();
    // Another site's page with the same cookies, and Chat's own page without ov_embed, still sign in with a token.
    for (const [ip, origin, cookie] of [['198.51.100.42', 'https://openvibe.live', signedIn], ['198.51.100.43', own, `ov_token=${ann.token}`]]) {
        const other = await h.ws({ ip, origin, cookie });
        other.sendJson({ type: 'join' });
        assert.strictEqual((await other.next((m) => m.type === 'auth')).authenticated, false, origin);
        other.close();
    }
});

t('a page may send attachments to Media (the composer\'s uploads; "The file did not upload", 12-13)', async () => {
    const page = await get('/');
    assert.match(String(page.headers.get('content-security-policy') || ''), /connect-src[^;]*https:\/\/openvibe\.media(\s|;|$)/);
});

t('done', async () => { await h.close(); });
