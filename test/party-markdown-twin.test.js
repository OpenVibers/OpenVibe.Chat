'use strict';
// openvibe.party's home page has a Markdown twin and its own agent.json (the owner, 12-27: every page names its
// Markdown twin; an agent asking for Markdown gets Markdown). The page named https://openvibe.party/index.md in its
// head while that address answered 404, and Accept: text/markdown got the HTML page.
//
//   node test/party-markdown-twin.test.js
const assert = require('assert');
const http = require('http');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('party markdown twin');
let h;
function raw(path, host = 'openvibe.party', headers = {}, method = 'GET', body = null) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: h.port, path, method, headers: { host, ...headers } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
        });
        req.on('error', reject);
        req.end(body || undefined);
    });
}

t('boot', async () => { h = await boot(); });

t('the home page names a twin that answers, in Markdown', async () => {
    const page = await raw('/');
    assert.strictEqual(page.status, 200);
    assert.match(page.text, /<link rel="alternate" type="text\/markdown" href="[^"]*index\.md">/);
    const twin = await raw('/index.md');
    assert.strictEqual(twin.status, 200);
    assert.match(twin.headers['content-type'], /text\/markdown/);
    assert.match(twin.text, /^# Share a computer with friends/m, 'the twin starts with the page\'s own h1');
    assert.match(twin.text, /^canonical: "https:\/\/openvibe\.party\/"$/m, 'and names the page it is a copy of');
    assert.match(twin.text, /OpenVibe\.Party/, 'the account at the end speaks for this site');
});

t('a reader that prefers Markdown gets the twin, not the page', async () => {
    const r = await raw('/', 'openvibe.party', { accept: 'text/markdown' });
    assert.strictEqual(r.status, 200);
    assert.match(r.headers['content-type'], /text\/markdown/);
});

t('the host answers with its own agent.json', async () => {
    const r = await raw('/.well-known/agent.json');
    assert.strictEqual(r.status, 200);
    const card = JSON.parse(r.text);
    assert.strictEqual(card.home, 'https://openvibe.party');
    assert.strictEqual(card.name, 'OpenVibe.Party');
    assert.strictEqual(card.llms, 'https://openvibe.party/llms.txt');
    assert.strictEqual(card.llmsFull, undefined, 'no full-text file is named: there is none');
});

t('the twin is drawn in-process by the party router, not by a second read of the page over HTTP', async () => {
    // The layer's fallback asks this same server for the page again, marked x-ov-twin. The party's own render answered
    // nothing (the pinned layer gives render() no host), so every party twin cost that second read.
    const reread = [];
    const count = (req) => { if (req.headers['x-ov-twin']) reread.push(req.url); };
    h.server.on('request', count);
    try {
        for (const [path, headers] of [['/index.md', {}], ['/', { accept: 'text/markdown' }], ['/index.md', { host: 'www.openvibe.party' }]]) {
            const r = await raw(path, headers.host || 'openvibe.party', headers);
            assert.strictEqual(r.status, 200, `${path} has its twin`);
            assert.match(r.text, /^canonical: "https:\/\/openvibe\.party\/"$/m);
        }
    } finally { h.server.off('request', count); }
    assert.deepStrictEqual(reread, [], 'no twin read the page again over HTTP');
});

t('the host has no search of its own: /.well-known/search is the party\'s 404, not a search facade', async () => {
    for (const headers of [{}, { accept: 'text/markdown' }]) {
        const r = await raw('/.well-known/search?q=party', 'openvibe.party', headers);
        assert.strictEqual(r.status, 404, `not answered (accept ${headers.accept || 'none'})`);
        assert.doesNotMatch(String(r.headers['content-type'] || ''), /text\/markdown/, 'not a search answer');
    }
    const card = JSON.parse((await raw('/.well-known/agent.json')).text);
    assert.strictEqual(card.search, undefined, 'agent.json names no search');
});

t('a signed-in person\'s home page is still theirs: the start form, private cache and the party\'s CSP', async () => {
    // Given a render(), the layer answered every plain read of / itself, with the anonymous page under a public cache:
    // the person saw the sign-in button instead of the start form, and a shared cache could keep that page.
    const ann = h.addUser('ann', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(ann.id));
    const cookie = `ov_token=${ann.token}`;
    for (const accept of [undefined, 'text/html,application/xhtml+xml,*/*;q=0.8']) {
        const r = await raw('/', 'openvibe.party', { cookie, ...(accept ? { accept } : {}) });
        assert.strictEqual(r.status, 200, r.text.slice(0, 200));
        assert.match(r.text, /action="\/new"/, `the start form is there (accept ${accept || 'none'})`);
        assert.match(r.text, /name="media"/);
        assert.doesNotMatch(r.text, /Sign in to start a shared computer/, 'not the signed-out page');
        assert.match(String(r.headers['cache-control']), /private/, 'not a page for a shared cache');
        assert.doesNotMatch(String(r.headers['cache-control']), /public/);
        assert.match(String(r.headers['content-security-policy'] || ''), /connect-src[^;]*https:\/\/openvibe\.chat(\s|;|$)/, 'the party\'s own CSP');
    }
    // A sign-in error is still shown to the person who got it.
    const err = await raw('/?error=state', 'openvibe.party');
    assert.strictEqual(err.status, 200);
    assert.match(String(err.headers['cache-control']), /private/);
    // An agent asking for Markdown still gets the twin of the public page.
    const twin = await raw('/', 'openvibe.party', { cookie, accept: 'text/markdown' });
    assert.match(twin.headers['content-type'], /text\/markdown/);
});

t('no search is answered for openvibe.party by any method, openvibe.chat\'s facade included', async () => {
    for (const method of ['QUERY', 'POST']) {
        const r = await raw('/.well-known/search', 'openvibe.party', { 'content-type': 'application/json' }, method, JSON.stringify({ q: 'party' }));
        assert.strictEqual(r.status, 404, `${method} is not answered`);
        assert.doesNotMatch(r.text, /results/, `${method} is no search answer`);
    }
});

t('a party is private: its page has no twin', async () => {
    const r = await raw('/p/nosuchparty.md');
    assert.strictEqual(r.status, 404);
    const page = await raw('/p/nosuchparty');
    assert.strictEqual(page.status, 404);
});

t('openvibe.chat keeps its own twin', async () => {
    const twin = await raw('/index.md', 'openvibe.chat');
    assert.strictEqual(twin.status, 200);
    assert.match(twin.headers['content-type'], /text\/markdown/);
    assert.match(twin.text, /^canonical: "https:\/\/openvibe\.chat\/"$/m);
    assert.match(twin.text, /OpenVibe\.Chat/);
});

t('done', async () => { await h.close(); });
t.run();
