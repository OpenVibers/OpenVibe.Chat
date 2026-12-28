'use strict';
// A public page below the home says where it sits: the trail is on the page and in its structured data, and the home
// shows none (the owner, 12-27: pages say what they belong to). Read as a crawler reads it: the three checks
// openvibe-shared/crawler-readability makes of a trail (no-structured-data, no-breadcrumbs, schema-not-on-page), made here
// the same way. That module is not in a released Shared yet (OpenVibe.Shared#1317, after v4.557.0): requiring it made this
// file fail at the pin before a single page was read.
//
//   node test/pages-say-where-they-sit.test.js
const assert = require('assert');
const http = require('http');
const { boot, suite } = require('./helpers');

// The page's JSON-LD nodes, each @graph opened (crawler-readability's nodes()).
function ldNodes(html) {
    const out = [];
    for (const m of String(html).matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
        const walk = (v) => {
            if (Array.isArray(v)) return v.forEach(walk);
            if (v && typeof v === 'object') {
                if (v['@type']) out.push(v);
                if (Array.isArray(v['@graph'])) v['@graph'].forEach(walk);
            }
        };
        walk(JSON.parse(m[1]));
    }
    return out;
}
const typesOf = (n) => [].concat(n['@type'] || []).map(String);
const norm = (s) => String(s == null ? '' : s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const unescape = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
// What the page shows a reader: the body's words without scripts, styles, templates and drawings, its title and description.
function shownText(html) {
    const body = (/<body[^>]*>([\s\S]*)<\/body>/.exec(html) || [, ''])[1]
        .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ');
    const title = (/<title>([\s\S]*?)<\/title>/.exec(html) || [, ''])[1];
    const description = (/<meta name="description" content="([^"]*)"/.exec(html) || [, ''])[1];
    return norm(unescape([body, title, description].join(' ')));
}
/** The problem codes crawler-readability's page() gives for a trail, read the same way. */
function trailProblems(html) {
    const list = ldNodes(html);
    const codes = [];
    if (!list.length) codes.push('no-structured-data');
    if (!list.some((n) => typesOf(n).includes('BreadcrumbList'))) codes.push('no-breadcrumbs');
    const shown = shownText(html);
    for (const n of list) {
        if (typesOf(n).some((t) => t === 'WebSite' || t === 'Organization')) continue;
        for (const field of ['name', 'headline', 'title', 'text', 'articleBody', 'description']) {
            const value = n[field];
            if (typeof value !== 'string' || value.length < 12) continue;
            const probe = norm(value).slice(0, 30);
            if (probe && !shown.includes(probe)) { codes.push('schema-not-on-page'); break; }
        }
    }
    return codes;
}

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
        const codes = trailProblems(r.text);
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
