'use strict';
// Chat#1179 review: a signed-in page prints the person's bar and hands their user to OpenVibeNavbar.init without a token
// (the page never prints one). Shared's navbar asks for the session only when it is given no user, so without the page's
// refreshAuth() it never had a token: no bell, no presence, no Dock, and in a room box (data-ovc-media) the + offered no
// Images or Files, as ov-composer reads OpenVibeNavbar.viewerToken(). This runs the real released navbar.js on the real
// signed-in Chat layout, with Network answered by this test's own server (OV_LOCAL_QUIET), and checks that the bar stays
// the person's from the first paint through init (never a guest bar in between) and that the Frame gets their token.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const h = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');
const { SIGNED_IN_USER, signedInPage } = require('./helpers/finished-first-paint-fixture');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('finished-first-paint-signed-in-chrome: skipped (no Chrome)'); process.exit(0);
}

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const TOKEN = `${b64({ alg: 'none' })}.${b64({ sub: SIGNED_IN_USER.subject_id, exp: Math.floor(Date.now() / 1000) + 3600 })}.fixture`;
const asked = [];
const app = express();
app.use('/web', express.static(path.join(__dirname, '../public/web')));
app.get('/shared/:file', (req, res) => shared.isBrowserFile(req.params.file) ? res.sendFile(shared.path(req.params.file)) : res.sendStatus(404));
app.get('/net/api/auth/me', (req, res) => {
    asked.push(req.get('authorization') || '');
    if (req.get('authorization') !== `Bearer ${TOKEN}`) return res.sendStatus(401);
    res.json({ user: { ...SIGNED_IN_USER } });
});
app.use('/net', (req, res) => res.sendStatus(404));
app.get('/', (req, res) => res.set('Set-Cookie', `ov_token=${TOKEN}; Path=/; SameSite=Lax`).type('html').send(signedInPage('/', TOKEN)));

(async () => {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
    const base = 'http://127.0.0.1:' + server.address().port;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-signed-in-paint-'));
    let browser;
    try {
        browser = await h.launch({ tmpDir: tmp, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        const page = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 844 });
        // Network is this server. The printed bar is read before the page's own DOMContentLoaded handler runs init, and the
        // bar again right after init, before Network has answered.
        await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `window.OV_LOCAL_QUIET = true; window.OV_NETWORK_ORIGIN = ${JSON.stringify(base + '/net')};
            window.__auth = []; document.addEventListener('openvibe-navbar-auth', (e) => window.__auth.push({ token: e.detail && e.detail.token, user: e.detail && e.detail.user && e.detail.user.username }));
            document.addEventListener('DOMContentLoaded', () => { window.__printed = document.querySelector('#navbar-mount nav[data-ov-hydrate]');
                window.__printedSignedIn = !!(window.__printed && window.__printed.querySelector('img.openvibe-navbar-avatar') && !window.__printed.querySelector('#openvibe-login-btn'));
                setTimeout(() => { const n = document.querySelector('#navbar-mount nav.openvibe-navbar');
                    window.__initSignedIn = !!(n && n.querySelector('img.openvibe-navbar-avatar') && !n.querySelector('#openvibe-login-btn')); }, 0); });` });
        await page.goto(base + '/', { maxMs: 10000 });
        const s = await page.evaluate(`new Promise((resolve, reject) => {
            const read = () => resolve({ auth: window.__auth, token: OpenVibeNavbar.viewerToken(), printed: !!window.__printed,
                printedSignedIn: window.__printedSignedIn, initSignedIn: window.__initSignedIn, login: !!document.querySelector('#navbar-mount #openvibe-login-btn'), avatar: !!document.querySelector('#navbar-mount img.openvibe-navbar-avatar') });
            if (window.__auth.length) return read();
            document.addEventListener('openvibe-navbar-auth', () => setTimeout(read, 0), { once: true });
            setTimeout(read, 5000);
        })`);
        const label = JSON.stringify({ ...s, token: s.token ? '(set)' : '' });
        assert.equal(s.printed, true, `the server printed a hydratable bar: ${label}`);
        assert.equal(s.printedSignedIn, true, `the printed bar is the signed-in person's: ${label}`);
        assert.equal(s.initSignedIn, true, `init keeps it the person's, no guest bar before Network answers: ${label}`);
        assert.ok(s.avatar && !s.login, `and it stays theirs once the session is in: ${label}`);
        assert.ok(asked.includes(`Bearer ${TOKEN}`), 'the Frame asked Network for the session with the person\'s token');
        assert.equal(s.token, TOKEN, `OpenVibeNavbar.viewerToken() has the token (a room box offers Images and Files): ${label}`);
        assert.ok(s.auth.some((a) => a.token === TOKEN && a.user === SIGNED_IN_USER.username), `openvibe-navbar-auth fired with the token: ${label}`);
        console.log('finished-first-paint-signed-in-chrome: the bar is the person\'s from the first paint on and the Frame gets their token');
        await page.close();
    } finally {
        if (browser) await browser.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
