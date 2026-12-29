'use strict';
// First-paint theme assets (Shared 4.575+). The existing lock may precede their release; then the old head stays usable.
const assert = require('node:assert/strict');
const serve = require('openvibe-shared/serve');
const { renderPage, legalPages } = require('../server/web/layout');
const { mountAppEmbedPages } = require('../server/web/app-embed-pages');
const config = { web: { baseUrl: 'https://openvibe.chat' }, isProduction: true };
let season = null;
try { season = require('openvibe-shared/theme-season'); } catch (err) { if (err.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED' && err.code !== 'MODULE_NOT_FOUND') throw err; }
const head = html => /<head>([\s\S]*?)<\/head>/.exec(html)[1];
const render = (path, extras = {}) => renderPage({ config, path, title: 'Public fixture', robots: 'noindex, follow', body: '<p>Public fixture</p>', ...extras });
function response() {
    const res = { html: '', send(body) { this.html = body; return this; }, set() { return this; }, setHeader() {}, type() { return this; }, status() { return this; }, end() {} };
    return res;
}
function legal(path) {
    const res = response();
    legalPages()({ path, url: path, originalUrl: path, method: 'GET', headers: {}, get: () => '', query: {} }, res, () => {});
    return res.html;
}
// Only the public bootstrap markup is called; no session, account, requests or app scripts run.
function embedded() {
    const routes = new Map(), router = { get: (path, fn) => routes.set(path, fn), post() {} };
    mountAppEmbedPages(router, { config });
    const res = response();
    routes.get('/embed/app')({ get: () => '', query: { path: '/' } }, res);
    return res.html;
}
function check(html, label, external = false) {
    const h = head(html), sheets = [...h.matchAll(/<link rel="stylesheet"[^>]*href="([^"]+)"[^>]*>/g)].map(x => x[1]);
    if (!season) {
        assert.ok(!h.includes('theme-season.css') && !h.includes('theme-first.js'), `${label}: old Shared emits neither new asset`);
        return;
    }
    const url = serve.url('theme-season.css');
    assert.match(url, /^\/shared\/theme-season\.css\?v=[a-f0-9]{12}$/);
    assert.equal(sheets[0], url, `${label}: first stylesheet is today's hashed season sheet`);
    assert.equal(sheets.filter(x => x.includes('theme-season.css')).length, 1, `${label}: exactly one season stylesheet`);
    if (external) {
        assert.ok(h.includes(`<script src="${serve.url('theme-first.js')}"></script>`), `${label}: first theme script is same-origin and synchronous`);
        assert.ok(h.indexOf(url) < h.indexOf('theme-first.js'), `${label}: stylesheet precedes the theme script`);
    } else {
        const boot = h.indexOf("getItem('ov_paint')");
        assert.ok(boot > h.indexOf(url), `${label}: existing inline boot follows the season sheet`);
        assert.match(h, /<script src="\/shared\/theme-loader\.js(?:\?v=[^"]+)?" defer><\/script>/, `${label}: loader deferred`);
    }
}
for (const [name, html] of [
    ['Global', render('/', { shell: true })], ['Room', render('/r/fixture', { shell: true, script: true, page: { view: 'room' } })],
    ['Error', render('/missing')], ['App embed', render('/channel/fixture', { embedded: true, embedOrigins: ['https://openvibe.live'] })],
    ...['/terms', '/privacy', '/dmca'].map(p => [p, legal(p)]),
]) check(html, name);
check(embedded(), 'Embed opening screen', true);
console.log(`theme-first-paint: ${season ? '8 actual heads with first hashed theme assets' : '8 old-pin heads preserved, no new asset URLs'}`);
