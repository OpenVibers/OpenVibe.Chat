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
        // Seed one visible account message and one relay-log message so the emitted archive recipes,
        // supported person lookup and API-to-permalink round trips can all be exercised for real.
        const db = require('../server/db/database');
        const SA = 'usr_' + 'A'.repeat(26);
        await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (?, ?, ?, ?)', [9101, 'zedalpha', 'Zed Alpha', SA]);
        await db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [9001, null, 9101, null, 'zedalpha', 'openvibe archive search fixture', 'chat', 1, 0, 0, null, SA, null, '2026-10-26T10:00:00.000Z', null]);
        await db.logRelayMessage({ platform: 'twitch', channel: 'desk-fixture', channelName: 'Fixture Desk', username: 'RelayViewer', message: 'hello from twitch relay fixture', sentAt: '2026-10-26T10:01:00.000Z' });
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
            `- [A person's public messages](${SITE}/logs) (HTML): type the name in the archive index's search box, or open /logs/u/<name> directly (GET /logs/u?name=<name>);`,
            `- [Public archive sitemap](${SITE}/logs/sitemap.xml):`,
        ]) assert.ok(on.text.includes(line), `archive on: llms.txt emits ${line}`);
        assert.ok(!on.text.includes(`(${SITE}/logs/search.md)`) && !on.text.includes(`(${SITE}/logs/u.md)`), 'no dead .md archive links');
        assert.match(on.text, /whole-word search of public messages/);
        assert.match(on.text, /direct messages, private rooms and removed messages are never in it/);
        assert.match(on.text, /the settings account opt-out hides messages from OpenVibe accounts, while relayed platform messages in the relay log are removed by the separate archive-removal process/);
        assert.ok(!on.text.includes('guest label'), 'the person lookup does not promise guest-label history (guests are excluded from lookup)');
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
        assert.ok(personForm.text.includes('action="/logs/search"') && personForm.text.includes('data-ov-searchbox="/logs/suggest"'), 'archive index carries the one box that finds people too');
        const sitemap = await follow('/logs/sitemap.xml');
        assert.equal(sitemap.status, 200, '/logs/sitemap.xml answers');
        assert.match(sitemap.type, /^application\/xml/);
        // A channel-only day cannot create a Global sitemap URL or take a grouping slot.
        const now = Date.now();
        const dayAgo = (n) => new Date(now - n * 86400000).toISOString().slice(0, 10);
        const channelOnly = dayAgo(1), mixed = dayAgo(2), globalOnly = dayAgo(3);
        await db.run('INSERT INTO ctx_streams (id, user_id, archive_public) VALUES (9102, 9101, 1)');
        const seedDay = (day, global) => db.run(`INSERT INTO chat_messages
            (stream_id, user_id, username, message, message_type, is_global, is_deleted, is_filtered, subject_id, timestamp)
            VALUES (?, 9101, 'zedalpha', 'sitemap day fixture', 'chat', ?, 0, 0, ?, ?)`,
        [global ? null : 9102, global ? 1 : 0, SA, `${day}T12:00:00.000Z`]);
        await seedDay(channelOnly, false);
        await seedDay(mixed, false);
        await seedDay(mixed, true);
        await seedDay(globalOnly, true);
        const groupedSitemap = await follow('/logs/sitemap.xml');
        assert.equal(groupedSitemap.status, 200);
        assert.ok(!groupedSitemap.text.includes(`/logs/global/${channelOnly}`), 'channel-only day is not listed as Global');
        assert.ok(groupedSitemap.text.includes(`/logs/global/${globalOnly}`), 'Global-only day stays listed');
        assert.equal(groupedSitemap.text.split(`/logs/global/${mixed}`).length - 1, 1, 'the mixed day is listed once');
        const archive = require('../server/archive/archive').createChatArchive(db);
        const days = await archive.publicDays({ since: globalOnly, until: dayAgo(0), limit: 2 });
        assert.deepEqual(days.global, [mixed, globalOnly], 'channel-only messages do not consume the cap');
        assert.equal(days.truncated, false);
        const bounded = await archive.publicDays({ since: mixed, until: channelOnly, limit: 2 });
        assert.deepEqual(bounded.global, [mixed], 'include the since day and exclude the until day');
        // Execute both emitted archive JSON recipes against the mounted app and follow the seeded result
        // from the API to its HTML permalink.
        const apiRecipes = [...on.text.matchAll(/^curl -fsS "([^"]+)" \| jq '([^']+)'$/gm)]
            .map((m) => ({ url: m[1], jq: m[2] }))
            .filter((r) => r.url.includes('/api/v1/archive/'));
        assert.equal(apiRecipes.length, 2, 'llms.txt emits both archive JSON recipes');
        const [globalRecipe, relayRecipe] = apiRecipes;
        assert.deepEqual(globalRecipe, {
            url: `${SITE}/api/v1/archive/search?q=openvibe&limit=20`,
            jq: `.messages[:3] | map({ref, permalink: "${SITE}/logs/m/" + .ref})`,
        });
        assert.deepEqual(relayRecipe, {
            url: `${SITE}/api/v1/archive/search?q=hello&scope=relay&platform=twitch&limit=20`,
            jq: '.nextCursor',
        });
        const apiGet = async (url) => {
            const u = new URL(url);
            const r = await fetch(`${h.base}${u.pathname}${u.search}`);
            assert.equal(r.status, 200, `archive recipe ${url} answers`);
            assert.match(r.headers.get('content-type') || '', /^application\/json/);
            return await r.json();
        };
        const globalPage = await apiGet(globalRecipe.url);
        assert.equal(globalPage.ok, true);
        const globalHit = globalPage.messages.find((m) => m.ref === 'c9001');
        assert.ok(globalHit && globalHit.text === 'openvibe archive search fixture', 'emitted global search recipe returns the seeded account message');
        const globalPermalink = `${SITE}/logs/m/${globalHit.ref}`;
        const globalHtml = await follow(new URL(globalPermalink).pathname);
        assert.equal(globalHtml.status, 200, 'API result permalink answers');
        assert.match(globalHtml.type, /^text\/html/);
        assert.ok(globalHtml.text.includes('openvibe archive search fixture'), 'permalink page renders the seeded message');
        const relayPage = await apiGet(relayRecipe.url);
        assert.equal(relayPage.ok, true);
        assert.ok('nextCursor' in relayPage, 'emitted relay recipe can read nextCursor');
        const relayHit = relayPage.messages.find((m) => m.scope === 'relay' && m.text === 'hello from twitch relay fixture');
        assert.ok(relayHit, 'emitted relay search recipe returns the seeded relay-log message');
        const relayHtml = await follow(`/logs/m/${relayHit.ref}`);
        assert.equal(relayHtml.status, 200, 'relay API result permalink answers');
        assert.ok(relayHtml.text.includes('hello from twitch relay fixture'), 'relay permalink renders the seeded relay message');

        // The documented lookup works for a supported person: /logs/u?name=<name> redirects to
        // /logs/u/<name>, which lists the seeded archived message and its permalink.
        const lookup = await follow('/logs/u?name=zedalpha');
        assert.equal(lookup.status, 302);
        assert.equal(lookup.loc, '/logs/u/zedalpha');
        const person = await follow(lookup.loc);
        assert.equal(person.status, 200, 'the documented person page answers');
        assert.ok(person.text.includes('openvibe archive search fixture'), 'supported person lookup shows the seeded archived message');
        assert.ok(person.text.includes('/logs/m/c9001'), 'person page links the message permalink');

        console.log('archive discovery: llms.txt advertises the public chat archive pages, both JSON recipes execute to seeded results and permalinks, the supported person lookup returns real messages, and every emitted archive HTML/JSON/Markdown link answers');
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
