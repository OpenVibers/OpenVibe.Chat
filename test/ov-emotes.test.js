'use strict';
// OpenVibe's own emotes (plan 6.1, 12-09): a set drawn in OpenVibe's style, first in every chat's global emotes.
//   - the set: ov-prefixed codes, each a self-contained SVG (a viewBox, no script, no event handler, no outside link);
//   - /api/emotes/ov/<code>.svg serves one as an image that cannot run anything, kept a year at its versioned address;
//   - /api/emotes/global lists the set first, each with the address it is served at.
//   node test/ov-emotes.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');
const ov = require('../server/chat/ov-emotes');
const routes = require('../server/chat/emotes-routes');
const db = require('../server/db/database');

(async () => {
    await db.initDb();
    const set = ov.list();
    assert.ok(set.length >= 12, `a starter set (${set.length})`);
    assert.strictEqual(new Set(set.map((e) => e.code)).size, set.length, 'every code once');
    for (const e of set) {
        assert.match(e.code, /^ov[A-Z0-9][A-Za-z0-9]*$/, e.code);
        assert.match(e.svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="/, `${e.code}: an SVG with a viewBox`);
        assert.doesNotMatch(e.svg, /<script|\son[a-z]+=|href=|<foreignObject|url\((?!#)/i, `${e.code}: nothing that runs or reaches out`);
        assert.doesNotMatch(e.svg, /NaN|undefined/, `${e.code}: every number drawn`);
    }
    assert.ok(set.some((e) => e.code === 'ovVibe'), 'the mark is one of them');

    const app = express();
    app.use('/api/emotes', routes);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/api/emotes`;
    try {
        const listed = ov.emotes();
        const hi = listed.find((e) => e.code === 'ovHi');
        let res = await fetch(base + hi.url.replace('/api/emotes', ''));
        assert.strictEqual(res.status, 200);
        assert.match(res.headers.get('content-type'), /^image\/svg\+xml/);
        assert.match(res.headers.get('content-security-policy'), /default-src 'none'/, 'an SVG opened on its own runs nothing');
        assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff');
        assert.match(res.headers.get('cache-control'), /immutable/, 'the versioned address is kept');
        assert.match(await res.text(), /^<svg /);

        res = await fetch(`${base}/ov/ovHi.svg`);
        assert.strictEqual(res.status, 200);
        assert.doesNotMatch(res.headers.get('cache-control'), /immutable/, 'an unversioned address is kept an hour');

        for (const bad of ['ovNope.svg', 'ovHi.png', '..%2Fsecret.svg', 'LUL.svg']) {
            res = await fetch(`${base}/ov/${bad}`);
            assert.strictEqual(res.status, 404, bad);
        }

        res = await fetch(`${base}/global`);
        assert.strictEqual(res.status, 200);
        const { emotes } = await res.json();
        assert.deepStrictEqual(emotes.slice(0, listed.length).map((e) => e.code), listed.map((e) => e.code), 'the set comes first');
        assert.ok(emotes.slice(0, listed.length).every((e) => e.source === 'openvibe' && /^\/api\/emotes\/ov\/ov\w+\.svg\?v=[0-9a-f]{10}$/.test(e.url)));
    } finally {
        server.close();
    }
    console.log('ov-emotes: ok');
})().catch((e) => { console.error(e); process.exit(1); });
