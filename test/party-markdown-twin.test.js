'use strict';
// openvibe.party's home page has a Markdown twin and its own agent.json (the owner, 12-27: every page names its
// Markdown twin; an agent asking for Markdown gets Markdown). The page named https://openvibe.party/index.md in its
// head while that address answered 404, and Accept: text/markdown got the HTML page.
//
//   node test/party-markdown-twin.test.js
const assert = require('assert');
const http = require('http');
const { boot, suite } = require('./helpers');

const t = suite('party markdown twin');
let h;
function raw(path, host = 'openvibe.party', headers = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: h.port, path, method: 'GET', headers: { host, ...headers } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
        });
        req.on('error', reject);
        req.end();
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
