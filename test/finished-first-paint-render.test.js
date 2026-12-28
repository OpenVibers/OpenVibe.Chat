'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseHTML } = require('linkedom');
const { finishedNav } = require('./helpers/finished-first-paint-marker');
const { OWN_LINKS, publicPage } = require('./helpers/finished-first-paint-fixture');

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
