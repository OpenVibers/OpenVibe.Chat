'use strict';
/**
 * A reader that prefers Markdown (an agent fetcher sends `Accept: text/markdown, text/html;q=0.9, *\/*;q=0.8`)
 * still gets the crawl files: robots.txt, llms.txt, llms-full.txt, sitemap.xml and security.txt answer it as they
 * answer a browser, never the JSON 404. A page that also has a Markdown twin says `Vary: Accept` on its HTML, so a
 * cache that keeps one format never hands it to a reader who asked for the other (plan card 37, SEARCH-02).
 * A page with no twin (a signed-in person's /messages, /settings, /inbox) stays that page, in HTML, for a reader whose
 * Accept puts Markdown first: before 12-23 it was the JSON 404.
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

const get = async (path, accept, method = 'GET', user = null) => {
    const headers = { ...(accept ? { accept } : {}), ...(user ? { cookie: `ov_token=${user.token}` } : {}) };
    const r = await fetch(`${h.base}${path}`, { method, headers, redirect: 'manual' });
    return { status: r.status, type: r.headers.get('content-type') || '', vary: r.headers.get('vary') || '', cache: r.headers.get('cache-control') || '', text: await r.text() };
};
const varies = (vary) => vary.split(/,\s*/).some((v) => v.toLowerCase() === 'accept' || v === '*');

let ann;
const title = (html) => (String(html).match(/<title>([^<]*)<\/title>/) || [])[1];

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE } });
    ann = h.addUser('ann', { subject: require('openvibe-contracts').ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(ann.id));
});

t('signed in, a page with no twin stays the page in HTML for a Markdown-first reader, never the JSON 404', async () => {
    for (const p of ['/messages', '/settings', '/inbox', '/activity']) {
        const plain = await get(p, 'text/html', 'GET', ann);
        assert.strictEqual(plain.status, 200, `${p} answers ann in HTML: ${plain.type} ${title(plain.text) || plain.text.slice(0, 200)}`);
        for (const accept of [MARKDOWN_FIRST, 'text/markdown']) {
            const r = await get(p, accept, 'GET', ann);
            assert.strictEqual(r.status, 200, `${p} with Accept ${accept} is not a 404 (got ${r.status} ${r.type})`);
            assert.match(r.type, /^text\/html/, `${p} with Accept ${accept} is the page, not JSON or a twin`);
            assert.strictEqual(title(r.text), title(plain.text), `${p} with Accept ${accept} is the same page`);
            assert.ok(!/<h1>Sign in to/.test(r.text), `${p} is ann's own signed-in page, not the sign-in page`);
            assert.match(r.cache, /no-store/, `${p} keeps its own private cache rule`);
            assert.ok(varies(r.vary), `${p} says Vary: Accept`);
            const head = await get(p, accept, 'HEAD', ann);
            assert.strictEqual(head.status, 200, `HEAD ${p} with Accept ${accept} answers`);
            assert.match(head.type, /^text\/html/);
        }
    }
});

t('signed out, the gated page is its sign-in page for a Markdown-first reader, and has no twin', async () => {
    const plain = await get('/messages', 'text/html');
    const md = await get('/messages', MARKDOWN_FIRST);
    assert.strictEqual(md.status, plain.status, 'the same status as a browser gets');
    assert.match(md.type, /^text\/html/, 'the sign-in page, not the JSON 404');
    assert.ok(md.text.includes('Sign in to see your messages'));
    assert.ok(/noindex/.test(md.text), 'still noindex');
    // A named twin is made signed out, even with ann's cookie: the shared agent layer (openvibe-shared 4.506, Ask 39)
    // answers it with the page's own signed-out refusal, in Markdown and no-store, and nothing of the page.
    assert.strictEqual(plain.status, 401, '/messages signed out is a 401 page');
    const named = await get('/messages.md', MARKDOWN_FIRST, 'GET', ann);
    assert.strictEqual(named.status, plain.status, 'a named twin of a private page is its signed-out refusal, never the page');
    assert.match(named.type, /^text\/markdown/, 'the refusal is in Markdown');
    assert.match(named.cache, /no-store/, 'and is never kept');
    assert.ok(/^# Sign-in needed\b/.test(named.text), `it says sign-in is needed (got ${named.text.slice(0, 80)})`);
    assert.ok(!named.text.includes('ann') && !named.text.includes('Sign in to see your messages'), 'and says nothing of the person or the page');
    const nowhere = await get('/no-such-page', MARKDOWN_FIRST);
    assert.strictEqual(nowhere.status, 404);
    assert.match(nowhere.type, /^text\/html/, 'an unknown page is the site\'s 404 page, as a browser gets it');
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

// The twin is made in-process by the page's own route (server/web/agent-pages.js). The page calls res.vary('Accept'), so
// the captured response must have it: without it the render threw and only the layer's HTTP fallback made the twin.
t('direct renderer: a twin is rendered in-process, with no fallback, and keeps the page\'s Vary', async () => {
    const config = require('../server/config');
    const { createWebRoutes } = require('../server/web/pages');
    const agentPages = require('../server/web/agent-pages');
    const router = createWebRoutes({ config });
    const { renderPublicPage } = agentPages.createAgentPages({ router });
    for (const p of TWINNED) {
        const page = await renderPublicPage(p);
        assert.ok(page && typeof page.html === 'string', `${p} renders in-process (no fallback)`);
        assert.match(page.html, /<meta\s+name=["']robots["']\s+content=["']index/i, `${p} renders its public page`);
    }
    // The page's own answer, as the renderer captures it: Vary: Accept is kept, merged with what was there. Since plan
    // 142 the page also varies on who it is drawn for (Cookie, Authorization), so a kept guest page never answers a
    // signed-in request.
    const res = agentPages.captureResponse();
    res.setHeader('vary', 'Origin');
    await new Promise((resolve, reject) => {
        const send = res.send.bind(res);
        res.send = (body) => { send(body); resolve(); return res; };
        router(agentPages.anonymousRequest('/updates'), res, (err) => (err ? reject(err) : reject(new Error('/updates was not answered'))));
    });
    assert.strictEqual(res.statusCode, 200);
    assert.match(String(res.headers['Content-Type']), /^text\/html/);
    assert.strictEqual(res.headers.Vary, 'Origin, Accept, Cookie, Authorization', 'the captured page keeps Vary: Origin and adds Accept, Cookie and Authorization, once');
    res.vary('accept');
    res.vary('cookie');
    assert.strictEqual(res.headers.Vary, 'Origin, Accept, Cookie, Authorization', 'a second vary on the same field adds nothing');
    // The page also adds to headers (res.append: Global's Server-Timing clock), kept as Express keeps it.
    const added = agentPages.captureResponse();
    added.append('Server-Timing', 'a;dur=1').append('server-timing', 'b;dur=2');
    assert.deepStrictEqual(added.headers['Server-Timing'], ['a;dur=1', 'b;dur=2'], 'res.append keeps both values under one name');
    // Over HTTP with the layer's fallback shut (x-ov-twin: a twin request never asks the site again): only the direct
    // renderer can answer.
    for (const p of ['/updates.md', '/updates']) {
        const r = await fetch(`${h.base}${p}`, { headers: { accept: MARKDOWN_FIRST, 'x-ov-twin': '1' }, redirect: 'manual' });
        const body = await r.text();
        assert.strictEqual(r.status, 200, `${p} twin answers without the fallback`);
        assert.match(r.headers.get('content-type') || '', /^text\/markdown/, `${p} without the fallback is Markdown`);
        assert.ok(varies(r.headers.get('vary') || ''), `${p} twin says Vary: Accept`);
        assert.ok(body.includes(`canonical: ${JSON.stringify(SITE + '/updates')}`), `${p} twin names its page`);
    }
});

// Express routes /robots.txt/ to /robots.txt (non-strict routing), so the alias is the same file and answers a
// Markdown-first reader with the file's own bytes and type, for GET and HEAD, never the JSON 404.
t('native aliases: the crawl files with a trailing slash answer a Markdown-first reader natively, GET and HEAD', async () => {
    for (const canonical of FILES) {
        const native = await get(canonical, '*/*');
        assert.strictEqual(native.status, 200, `${canonical} is served`);
        for (const p of [canonical, `${canonical}/`]) {
            for (const accept of [MARKDOWN_FIRST, 'text/markdown']) {
                const md = await get(p, accept);
                assert.strictEqual(md.status, 200, `${p} with Accept ${accept} is not a 404`);
                assert.strictEqual(md.type, native.type, `${p} keeps ${canonical}'s type`);
                assert.strictEqual(md.text, native.text, `${p} is ${canonical}'s bytes`);
                const head = await get(p, accept, 'HEAD');
                assert.strictEqual(head.status, 200, `HEAD ${p} with Accept ${accept} is not a 404`);
                assert.strictEqual(head.type, native.type, `HEAD ${p} keeps ${canonical}'s type`);
                assert.strictEqual(head.text, '', `HEAD ${p} has no body`);
            }
        }
    }
});

t('the named twins are unchanged', async () => {
    const twin = await get('/updates.md');
    assert.strictEqual(twin.status, 200);
    assert.match(twin.type, /^text\/markdown/);
    assert.strictEqual((await get('/no-such-page.md')).status, 404, 'an unknown named twin is still a 404');
});

t.run(async () => { if (h && h.close) await h.close(); });
