'use strict';
// Public chat archive discovery (plan-public-chat-1218 pieces 2-3): when the public archive is on, llms.txt lists
// the crawlable /logs pages, its search and person lookup, the archive sitemap, the public archive JSON search API
// recipe and the privacy rules; when the archive is off, none of those promises appear.
const assert = require('node:assert/strict');
const express = require('express');
const { createDiscoveryRoutes } = require('../server/web/discovery');

const SITE = 'https://openvibe.chat';

async function llmsWith(archivePages) {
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
    const off = await llmsWith(false);
    assert.match(off.text, /^# OpenVibe\.Chat/, 'llmstxt.org: the name first');
    assert.match(off.text, /curl -fsS "https:\/\/openvibe\.chat\/api\/chat\/rooms"/, 'the existing public recipes stay');
    for (const absent of ['## Public chat archive', `${SITE}/logs`, '/api/v1/archive', '/logs/sitemap.xml', 'Public chat is archived']) {
        assert.ok(!off.text.includes(absent), `archive off: llms.txt does not promise ${absent}`);
    }

    const on = await llmsWith(true);
    assert.match(on.text, /^# OpenVibe\.Chat/);
    assert.match(on.text, /Public chat is archived: public messages are searchable, crawlable and available through the public archive API; direct messages, private rooms, removed messages and opted-out messages are never included, and a person can hide their own public messages in settings\./);
    assert.match(on.text, /## Public chat archive/);
    for (const link of [
        `${SITE}/logs`,
        `${SITE}/logs/search`,
        `${SITE}/logs/u`,
        `${SITE}/logs/sitemap.xml`,
    ]) assert.ok(on.text.includes(link), `archive on: llms.txt links ${link}`);
    assert.match(on.text, /whole-word search of public messages/);
    assert.match(on.text, /direct messages, private rooms and removed messages are never in it/);
    assert.match(on.text, /curl -fsS "https:\/\/openvibe\.chat\/api\/v1\/archive\/search\?q=openvibe&limit=20" \| jq '\.messages\[:3\] \| map\(\{ref, permalink: "https:\/\/openvibe\.chat\/logs\/m\/" \+ \.ref\}\)'/);
    assert.match(on.text, /scope=relay&platform=twitch&limit=20/);
    assert.match(on.text, /curl -fsS "https:\/\/openvibe\.chat\/logs\/sitemap\.xml" \| head -20/);
    assert.ok(!/\/settings\b/.test(on.text.replace(/a person can hide their own public messages in settings\./g, '')), 'no private settings path is listed');
    assert.ok(on.cache.includes('public'), 'cached like the rest of llms.txt');

    console.log('archive discovery: llms.txt advertises the public chat archive pages, search API recipe, sitemap and privacy rules only while the archive is on');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
