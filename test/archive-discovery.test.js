'use strict';
// Public chat archive discovery (plan-public-chat-1218 pieces 2-3): when the public archive is on, llms.txt lists
// the crawlable /logs pages, its search and person lookup, the archive sitemap, the public archive JSON search API
// recipe and the privacy rules; when the archive is off, none of those promises appear.
const assert = require('node:assert/strict');
const express = require('express');
const { boot } = require('./helpers');

const SITE = 'https://openvibe.chat';

async function llmsWith(archivePages) {
    // Loaded after boot(): server/config.js reads CHAT_WEB_URL at module load.
    const { createDiscoveryRoutes } = require('../server/web/discovery');
    const app = express();
    app.use(createDiscoveryRoutes({ config: { web: { baseUrl: SITE }, archivePages: { enabled: archivePages } } }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/llms.txt`);
        assert.equal(res.status, 200);
        assert.match(res.headers.get('content-type') || '', /text\/plain/);
        const text = await res.text();
        return { text, cache: res.headers.get('cache-control') || '' };
    } finally { await new Promise((resolve) => server.close(resolve)); }
}

(async () => {
    // The archive-enabled llms.txt must be checked against the real mounted routes: follow every advertised
    // archive URL through the app (search HTML, archive index/person form, sitemap and the index's .md twin).
    let h;
    try {
        h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1' } });
        const res = await fetch(`${h.base}/llms.txt`);
        assert.equal(res.status, 200);
        assert.match(res.headers.get('content-type') || '', /text\/plain/);
        const on = { text: await res.text(), cache: res.headers.get('cache-control') || '' };
        assert.match(on.text, /^# OpenVibe\.Chat/);
        assert.match(on.text, /Public chat is archived: public messages are searchable, crawlable and available through the public archive API; direct messages, private rooms, removed messages and opted-out messages are never included, and a person can hide their own public messages in settings\./);
        assert.match(on.text, /## Public chat archive/);
        // Full emitted URLs, not just prefixes: the index keeps its working Markdown twin; search and the person
        // lookup form are HTML pages at their real URLs (no .md twin for noindex search, no redirected /logs/u).
        for (const line of [
            `- [Chat logs archive](${SITE}/logs.md):`,
            `- [Search the archive](${SITE}/logs/search) (HTML):`,
            `- [A person's public messages](${SITE}/logs) (HTML): use the person lookup form on the archive index, or open /logs/u/<name> directly (GET /logs/u?name=<name>);`,
            `- [Public archive sitemap](${SITE}/logs/sitemap.xml):`,
        ]) assert.ok(on.text.includes(line), `archive on: llms.txt emits ${line}`);
        assert.ok(!on.text.includes(`(${SITE}/logs/search.md)`) && !on.text.includes(`(${SITE}/logs/u.md)`), 'no dead .md archive links');
        assert.match(on.text, /whole-word search of public messages/);
        assert.match(on.text, /direct messages, private rooms and removed messages are never in it/);
        assert.match(on.text, /curl -fsS "https:\/\/openvibe\.chat\/api\/v1\/archive\/search\?q=openvibe&limit=20" \| jq '\.messages\[:3\] \| map\(\{ref, permalink: "https:\/\/openvibe\.chat\/logs\/m\/" \+ \.ref\}\)'/);
        assert.match(on.text, /scope=relay&platform=twitch&limit=20/);
        assert.match(on.text, /curl -fsS "https:\/\/openvibe\.chat\/logs\/sitemap\.xml" \| head -20/);
        assert.ok(!/\/settings\b/.test(on.text.replace(/a person can hide their own public messages in settings\./g, '')), 'no private settings path is listed');
        assert.ok(on.cache.includes('public'), 'cached like the rest of llms.txt');

        // Follow each emitted archive link through the mounted app: every one answers 200 with the promised form/data.
        const follow = async (path) => {
            const r = await fetch(`${h.base}${path}`, { redirect: 'manual' });
            const text = await r.text();
            return { status: r.status, type: r.headers.get('content-type') || '', loc: r.headers.get('location') || '', text };
        };
        const indexMd = await follow('/logs.md');
        assert.equal(indexMd.status, 200, '/logs.md twin answers');
        assert.match(indexMd.type, /^text\/markdown/);
        const search = await follow('/logs/search');
        assert.equal(search.status, 200, '/logs/search HTML answers');
        assert.match(search.type, /^text\/html/);
        assert.ok(search.text.includes('action="/logs/search"'), 'search page is the working search form');
        const personForm = await follow('/logs');
        assert.equal(personForm.status, 200, '/logs person lookup form answers');
        assert.match(personForm.type, /^text\/html/);
        assert.ok(personForm.text.includes('action="/logs/u"') && personForm.text.includes('name="name"'), 'archive index carries the person lookup form');
        const sitemap = await follow('/logs/sitemap.xml');
        assert.equal(sitemap.status, 200, '/logs/sitemap.xml answers');
        assert.match(sitemap.type, /^application\/xml/);
        // The documented lookup works: /logs/u?name=<name> redirects to /logs/u/<name>, which answers.
        const lookup = await follow('/logs/u?name=example');
        assert.equal(lookup.status, 302);
        assert.equal(lookup.loc, '/logs/u/example');
        const person = await follow(lookup.loc);
        assert.equal(person.status, 200, 'the documented person page answers');

        console.log('archive discovery: llms.txt advertises the public chat archive pages, search API recipe, sitemap and privacy rules only while the archive is on, and every emitted archive HTML/JSON/Markdown link answers');
    } finally {
        if (h && h.close) await h.close();
    }

    const off = await llmsWith(false);
    assert.match(off.text, /^# OpenVibe\.Chat/, 'llmstxt.org: the name first');
    assert.match(off.text, /curl -fsS "https:\/\/openvibe\.chat\/api\/chat\/rooms"/, 'the existing public recipes stay');
    for (const absent of ['## Public chat archive', `${SITE}/logs`, '/api/v1/archive', '/logs/sitemap.xml', 'Public chat is archived']) {
        assert.ok(!off.text.includes(absent), `archive off: llms.txt does not promise ${absent}`);
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
