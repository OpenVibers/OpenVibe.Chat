'use strict';
const assert = require('node:assert/strict');
const { boot, suite } = require('./helpers');

const t = suite('finished-first-paint');
let app;
t('boot', async () => { app = await boot(); });
t('served pages have a finished bar and drawn icons before JavaScript', async () => {
    for (const path of ['/', '/inbox']) {
        const response = await fetch(app.base + path);
        const html = await response.text();
        assert.equal(response.status, 200, path);
        const nav = /<nav class="openvibe-navbar[^\"]*"[^>]*data-ov-hydrate="true"[^>]*>([\s\S]*?)<\/nav>/.exec(html);
        assert.ok(nav, `${path}: server bar can hydrate`);
        assert.match(nav[1], /class="ov-mark[^\"]*"[^>]*><svg/, `${path}: mark is inline`);
        assert.match(nav[1], /id="openvibe-burger"[^>]*>[\s\S]*?<svg/, `${path}: menu icon is inline`);
        assert.match(nav[1], /class="openvibe-navbar-links"[\s\S]*?<svg/, `${path}: link icons are inline`);
        assert.doesNotMatch(html, /<i\b(?=[^>]*data-ov-(?:icon|brand)=)[^>]*>\s*<\/i>/, `${path}: no empty page icon`);
    }
});
t('done', async () => { await app.close(); });
t.run();
