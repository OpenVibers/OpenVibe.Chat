'use strict';
/**
 * A reader that prefers Markdown (an agent fetcher sends `Accept: text/markdown, text/html;q=0.9, *\/*;q=0.8`)
 * still gets the crawl files: robots.txt, llms.txt, llms-full.txt, sitemap.xml and security.txt answer it as they
 * answer a browser, never the JSON 404. A page that also has a Markdown twin says `Vary: Accept` on its HTML, so a
 * cache that keeps one format never hands it to a reader who asked for the other (plan card 37, SEARCH-02).
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('markdown-accept');
let h;
const SITE = 'https://openvibe.chat';
const MARKDOWN_FIRST = 'text/markdown, text/html;q=0.9, */*;q=0.8';
const FILES = ['/robots.txt', '/llms.txt', '/llms-full.txt', '/sitemap.xml', '/.well-known/security.txt'];
// The pages whose twin llms.txt names (test/discovery.test.js checks that list).
const TWINNED = ['/', '/rooms', '/servers', '/updates', '/vibe', '/developers'];

const get = async (path, accept, method = 'GET') => {
    const headers = accept ? { accept } : {};
    const r = await fetch(`${h.base}${path}`, { method, headers, redirect: 'manual' });
    return { status: r.status, type: r.headers.get('content-type') || '', vary: r.headers.get('vary') || '', text: await r.text() };
};
const varies = (vary) => vary.split(/,\s*/).some((v) => v.toLowerCase() === 'accept' || v === '*');

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE } });
});

t('the crawl files answer a Markdown-first reader as they answer a browser', async () => {
    for (const p of FILES) {
        const plain = await get(p, '*/*');
        const md = await get(p, MARKDOWN_FIRST);
        assert.strictEqual(plain.status, 200, `${p} is served`);
        assert.strictEqual(md.status, 200, `${p} with a Markdown-first Accept is not a 404`);
        assert.strictEqual(md.type, plain.type, `${p} keeps its own type`);
        assert.ok(!/json|markdown/.test(md.type), `${p} is not the JSON 404 or a made-up twin`);
        assert.strictEqual(md.text, plain.text, `${p} is the same file for both readers`);
    }
    const only = await get('/robots.txt', 'text/markdown');
    assert.strictEqual(only.status, 200, 'Accept: text/markdown alone still gets robots.txt');
    const head = await get('/sitemap.xml', MARKDOWN_FIRST, 'HEAD');
    assert.strictEqual(head.status, 200, 'HEAD of the sitemap with a Markdown-first Accept answers too');
    assert.match(head.type, /xml/);
});

t('a page with a twin says Vary: Accept on its HTML, and its twin does too', async () => {
    for (const p of TWINNED) {
        const page = await get(p, 'text/html');
        assert.strictEqual(page.status, 200, `${p} answers`);
        assert.match(page.type, /^text\/html/);
        assert.ok(varies(page.vary), `${p}'s HTML says Vary: Accept (got "${page.vary}")`);
        const twin = await get(p, MARKDOWN_FIRST);
        assert.strictEqual(twin.status, 200, `${p} by Accept is its twin`);
        assert.match(twin.type, /^text\/markdown/, `${p} by Accept is Markdown`);
        assert.ok(varies(twin.vary), `${p}'s twin says Vary: Accept`);
        assert.ok(twin.text.includes(`canonical: ${JSON.stringify(SITE + p)}`) || twin.text.includes(`canonical: "${SITE}${p}`), `${p}'s twin names its page`);
    }
});

t('warm cache order: HTML then Markdown then HTML at one address give the right format each time', async () => {
    const order = [['text/html', /^text\/html/], [MARKDOWN_FIRST, /^text\/markdown/], ['text/html', /^text\/html/]];
    for (const [accept, type] of order) {
        const r = await get('/updates', accept);
        assert.strictEqual(r.status, 200);
        assert.match(r.type, type, `/updates with ${accept}`);
        assert.ok(varies(r.vary), `/updates with ${accept} says Vary: Accept`);
    }
});

t('the named twins are unchanged', async () => {
    const twin = await get('/updates.md');
    assert.strictEqual(twin.status, 200);
    assert.match(twin.type, /^text\/markdown/);
    assert.strictEqual((await get('/no-such-page.md')).status, 404, 'an unknown named twin is still a 404');
});

t.run(async () => { if (h && h.close) await h.close(); });
