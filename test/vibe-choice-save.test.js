'use strict';
// "Use this for every Vibe" saves (12-16, the owner's shot: it answered "PUT http://127.0.0.1:4700/api/v1/me/choices/
// chat.reply -> 403 capability.denied: a write needs a user token for audience openvibe.ai; a site session token may
// only read these settings"). AI lets a site save a person's choice from the site's own origin; Chat's server call
// carried none. It now sends Chat's origin, and the page never sees AI's own error text (it named an internal address).
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');

(async () => {
    const seen = [];
    const ai = http.createServer((req, res) => {
        let body = ''; req.on('data', (c) => { body += c; });
        req.on('end', () => {
            seen.push({ method: req.method, url: req.url, origin: req.headers.origin || null, auth: req.headers.authorization || null, body });
            res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ task: 'chat.reply', choice: JSON.parse(body || '{}') }));
        });
    });
    await new Promise((ok) => ai.listen(0, '127.0.0.1', ok));
    const config = require('../server/config');
    config.ai.internalUrl = `http://127.0.0.1:${ai.address().port}`;
    const aiClient = require('../server/ai/client');
    try {
        await aiClient.asPerson('person-token', { origin: 'https://openvibe.chat' }).choices.set('chat.reply', { model: 'openvibe/auto', source: 'openvibe' });
        const put = seen.find((r) => r.method === 'PUT');
        assert.ok(put, `a PUT reached AI: ${JSON.stringify(seen)}`);
        assert.strictEqual(put.url, '/api/v1/me/choices/chat.reply');
        assert.strictEqual(put.origin, 'https://openvibe.chat', 'the site\'s own origin rides on the save');
        assert.strictEqual(put.auth, 'Bearer person-token', 'as the person');
        await aiClient.asPerson('person-token').choices.get('chat.reply').catch(() => null);
        assert.strictEqual(seen[seen.length - 1].origin, null, 'a read without an origin asked sends none');
    } finally { ai.close(); }
    const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'rooms', 'vibe-api.js'), 'utf8');
    assert.ok(src.includes("const person = aiAsPerson(req, { origin: config.web.baseUrl });"), 'the save asks with Chat\'s origin');
    const put = src.slice(src.indexOf("router.put('/choices/:task'"), src.indexOf("router.post('/settings'"));
    assert.ok(!/err\.message/.test(put), 'AI\'s own error text never reaches the page');
    console.log('vibe-choice-save: the save carries Chat\'s origin, errors are plain words');
})().catch((e) => { console.error(e); process.exit(1); });
