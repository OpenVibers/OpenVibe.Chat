'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');
const { finishedNav } = require('./helpers/finished-first-paint-marker');
const { OWN_LINKS, SIGNED_IN_USER, publicPage, signedInPage } = require('./helpers/finished-first-paint-fixture');

// Runs the page's own boot script against a stand-in Frame that does what Shared's navbar.js init does with a user
// (it keeps the given user and asks for no session), and reports what the page called.
function boot(html) {
    const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).find(s => s.includes('window.__OV_PAGE ='));
    assert.ok(script, 'the page has its boot script');
    const calls = [], ready = [];
    const OpenVibeNavbar = {
        init(cfg) { calls.push(['init', cfg]); },
        refreshAuth() { calls.push(['refreshAuth']); return Promise.resolve(null); },
    };
    const window = { OpenVibeNavbar };
    window.window = window;
    vm.runInNewContext(script, { window, OpenVibeNavbar, document: { addEventListener: (type, fn) => { if (type === 'DOMContentLoaded') ready.push(fn); } } });
    ready.forEach(fn => fn());
    return calls;
}

for (const url of ['/', '/inbox', '/rooms']) {
    test(url + ' public first paint uses the actual keyed marker', () => {
        const html = publicPage(url), { document: d } = parseHTML(html);
        const nav = finishedNav(html);
        assert.ok(nav, 'server bar has a keyed hydration marker');
        assert.equal(d.querySelectorAll('#navbar-mount').length, 1);
        const mount = d.querySelector('#navbar-mount'), bar = mount.querySelector('nav[data-ov-hydrate]');
        assert.equal(mount.querySelectorAll('nav[data-ov-hydrate]').length, 1);
        assert.match(nav[1], /class="ov-mark[^"]*"[^>]*><svg/);
        assert.match(nav[1], /id="openvibe-burger"[^>]*>[\s\S]*?<svg/);
        assert.ok(bar.querySelector('.openvibe-navbar-links svg'), 'link icons drawn');
        assert.ok(bar.querySelector('#openvibe-login-btn svg'), 'reserved account control drawn');
        assert.deepEqual([...new Set([...bar.querySelectorAll('a.active')].map(a => a.getAttribute('href')))], [url]);
        assert.ok(d.querySelector('#fixture-main [data-ov-icon="chat"] svg'), 'ordinary page icon drawn');
        const fallback = [...mount.querySelectorAll('noscript nav a')].map(a => a.getAttribute('href'));
        for (const href of OWN_LINKS) assert.equal(fallback.filter(x => x === href).length, href === '/' ? 2 : 1, 'no-JS link ' + href);
    });
}
test('real marker repeats for the same public decision and changes for another route', () => {
    const key = html => parseHTML(html).document.querySelector('nav[data-ov-hydrate]')?.getAttribute('data-ov-hydrate');
    const home = publicPage('/'), inbox = publicPage('/inbox'), a = key(home), b = key(inbox);
    assert.ok(finishedNav(home) && finishedNav(inbox));
    assert.equal(a, key(publicPage('/')));
    assert.notEqual(a, b);
    for (const attr of ['', ' data-ov-hydrate=""', ' data-ov-hydrate="true"', ' data-ov-hydrate="notkey"', ' data-x-data-ov-hydrate="' + a + '"']) {
        const changed = home.replace(' data-ov-hydrate="' + a + '"', attr);
        assert.equal(finishedNav(changed), null, 'rejects ' + attr);
    }
});
test('marker shape rejects missing, empty, old literal, malformed or unrelated attributes', () => {
    for (const attr of ['', ' data-ov-hydrate=""', ' data-ov-hydrate="true"', ' data-ov-hydrate="notkey"', ' data-ov-hydrate="abc-0"', ' data-x-data-ov-hydrate="abc-1"']) {
        assert.equal(finishedNav('<nav class="openvibe-navbar"' + attr + '>Public fixture</nav>'), null, attr);
    }
    // This is only a shape check: an arbitrary valid-shaped value is not proof of reuse.
    assert.ok(finishedNav('<nav class="openvibe-navbar" data-ov-hydrate="abc-1">Public fixture</nav>'));
});
test('prior-good public body, canonical and destinations survive either shell; embed has no nav', () => {
    const { document: d } = parseHTML(publicPage('/'));
    assert.equal(d.querySelector('#fixture-main').textContent.trim(), 'Public fixture');
    assert.equal(d.querySelector('link[rel=canonical]').getAttribute('href'), 'https://openvibe.chat/');
    const links = [...d.querySelectorAll('#navbar-mount a')].map(a => a.getAttribute('href'));
    for (const href of OWN_LINKS) assert.ok(links.includes(href), 'preserved ' + href);
    const embedded = publicPage('/embed/app', true);
    assert.equal(finishedNav(embedded), null);
    assert.equal(parseHTML(embedded).document.querySelector('#navbar-mount'), null);
});

test('signed-in first paint: the bar is theirs, the token stays out of the page, and the Frame asks for the session', () => {
    // A token-shaped value built here (a fixture, never a credential).
    const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const TOKEN = [part({ alg: 'none' }), part({ sub: SIGNED_IN_USER.subject_id }), 'never-printed'].join('.');
    const html = signedInPage('/', TOKEN), { document: d } = parseHTML(html);
    const bar = d.querySelector('#navbar-mount nav[data-ov-hydrate]');
    assert.ok(finishedNav(html) && bar, 'the signed-in bar is printed and can hydrate');
    assert.equal(bar.querySelector('#openvibe-login-btn'), null, 'no sign-in button for a signed-in person');
    assert.ok(bar.querySelector('img.openvibe-navbar-avatar')?.getAttribute('src').includes(SIGNED_IN_USER.subject_id), 'their avatar is in the printed bar');
    assert.ok(!html.includes(TOKEN) && !html.includes('never-printed'), 'the session token is never printed');
    const calls = boot(html);
    assert.deepEqual(calls.map(c => c[0]), ['init', 'refreshAuth'], 'init draws the printed user, then the Frame fetches the session for its token');
    assert.equal(calls[0][1].user.username, SIGNED_IN_USER.username, 'init keeps the printed user, so the printed bar is reused');
    assert.equal(calls[0][1].token, undefined, 'init gets no token from the page');
    assert.deepEqual(boot(publicPage('/')).map(c => c[0]), ['init'], 'a guest page: init asks for the session itself');
});
