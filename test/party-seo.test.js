'use strict';
const assert = require('assert');
const http = require('http');
const { boot } = require('./helpers');
function raw(port, path) { return new Promise((resolve, reject) => { const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers: { host: 'openvibe.party' } }, (res) => { let text = ''; res.on('data', (c) => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, text })); }); req.on('error', reject); req.end(); }); }
(async () => {
    const h = await boot();
    try {
        const r = await raw(h.port, '/');
        assert.strictEqual(r.status, 200);
        const blocks = [...r.text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
        const types = blocks.flatMap((b) => [].concat(b['@type']));
        assert(types.includes('WebSite'), 'WebSite JSON-LD');
        assert(types.includes('Organization'), 'Organization JSON-LD');
        assert.strictEqual(blocks.find((b) => b['@type'] === 'WebSite').name, 'OpenVibe.Party');
        console.log('seo: party home WebSite and Organization JSON-LD: passed');
    } finally { await h.close(); }
})().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
