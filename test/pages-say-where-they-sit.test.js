'use strict';
// A public page below the home says where it sits: the trail is on the page and in its structured data, and the home
// shows none (the owner, 12-27: pages say what they belong to). Read as a crawler with
// openvibe-shared/crawler-readability.
//
//   node test/pages-say-where-they-sit.test.js
const assert = require('assert');
const http = require('http');
const audit = require('openvibe-shared/crawler-readability');
const { boot, suite } = require('./helpers');

const t = suite('pages say where they sit');
let h;
function raw(path) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: h.port, path, method: 'GET', headers: { host: 'openvibe.chat', accept: 'text/html' } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => resolve({ status: res.statusCode, text }));
        });
        req.on('error', reject);
        req.end();
    });
}

t('boot', async () => { h = await boot(); });

for (const [path, last] of [['/updates', 'What shipped'], ['/developers', 'Build with OpenVibe Chat'], ['/logs', 'Chat logs']]) {
    t(`${path} shows its trail and names it in the data`, async () => {
        const r = await raw(path);
        assert.strictEqual(r.status, 200, `${path} answers`);
        assert.match(r.text, /<nav class="oc-crumbs" aria-label="Breadcrumbs">/, 'the trail is on the page');
        assert.match(r.text, /<a href="\/">OpenVibe\.Chat<\/a> \/ <span aria-current="page">/, 'from the site to this page');
        // (The site and the organization are named by the shared head rule from the page's canonical address; a local boot's
        // canonical is localhost, so that part is not asked here.)
        const codes = audit.page(r.text, { url: `https://openvibe.chat${path}` }).problems.map((p) => p.code);
        for (const code of ['no-breadcrumbs', 'no-structured-data', 'schema-not-on-page']) {
            assert.ok(!codes.includes(code), `${path} is not missing ${code} (found: ${codes.join(', ')})`);
        }
        const ld = JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(r.text)[1]);
        const crumbs = [].concat(ld['@graph'] || ld).find((n) => n['@type'] === 'BreadcrumbList');
        assert.ok(crumbs && crumbs.itemListElement.length === 2, 'two crumbs in the data');
        assert.ok(r.text.includes(crumbs.itemListElement[1].name), `the last crumb is on the page: ${last}`);
    });
}

t('the home shows no trail', async () => {
    const r = await raw('/');
    assert.strictEqual(r.status, 200);
    assert.doesNotMatch(r.text, /oc-crumbs/);
    assert.doesNotMatch(r.text, /BreadcrumbList/);
});

t('done', async () => { await h.close(); });
t.run();
