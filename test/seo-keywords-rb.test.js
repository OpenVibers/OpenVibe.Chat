'use strict';
/**
 * SEO keywords (M5-1): the rooms index carries the words people search ("free chat rooms"),
 * a public room page carries BreadcrumbList JSON-LD, the home structured data names the
 * features, and llms.txt links the sibling sites. A private room leaks nothing to a
 * signed-out crawler: no name, no structured data.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('seo-keywords-rb');
let h, alice;
const SITE = 'https://openvibe.chat';
const get = async (path) => {
    const r = await fetch(`${h.base}${path}`, { redirect: 'manual' });
    return { status: r.status, text: await r.text() };
};

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE } });
    alice = h.addUser('alice', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(alice.id));
    const rooms = require('../server/rooms/rooms');
    const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
    globalThis.__rbPublicSlug = `rb-owls-${suffix}`;
    globalThis.__rbPrivateSlug = `rb-private-${suffix}`;
    await rooms.create(alice, { name: 'RB Night Owls', topic: 'Late chats', slug: globalThis.__rbPublicSlug });
    await rooms.create(alice, { name: 'RB Closed Room', slug: globalThis.__rbPrivateSlug, visibility: 'private' });
});

t('home JSON-LD names the features people search for', async () => {
    const { homeJsonLd } = require('../server/web/discovery');
    const nodes = homeJsonLd({ web: { baseUrl: SITE } });
    const app = nodes.find((n) => n['@type'] === 'WebApplication');
    assert.ok(app, 'softwareApp node present');
    assert.ok(Array.isArray(app.featureList) && app.featureList.length >= 3, 'featureList names the features');
    assert.match(app.featureList.join(' '), /free public chat rooms/i, 'featureList carries the search phrase');
    assert.ok(nodes.some((n) => n['@type'] === 'WebSite'), 'WebSite node present');
});

t('/rooms title and description carry the search terms', async () => {
    const r = await get('/rooms');
    assert.strictEqual(r.status, 200);
    assert.match(r.text, /<title>[^<]*free chat rooms[^<]*<\/title>/i, 'title carries "free chat rooms"');
    assert.match(r.text, /<meta name="description" content="[^"]*free[^"]*"/i, 'description says free');
    assert.ok(r.text.includes('BreadcrumbList'), 'rooms index carries breadcrumbs JSON-LD');
});

t('a public room page carries BreadcrumbList JSON-LD', async () => {
    const r = await get(`/r/${globalThis.__rbPublicSlug}`);
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('"@type":"BreadcrumbList"'), 'breadcrumb JSON-LD present');
    assert.ok(r.text.includes('RB Night Owls'), 'room named in the page');
});

t('a private room leaks nothing to a signed-out crawler', async () => {
    const r = await get(`/r/${globalThis.__rbPrivateSlug}`);
    assert.ok(!r.text.includes('RB Closed Room'), 'private room name absent');
    assert.ok(!r.text.includes('"@type":"BreadcrumbList"'), 'no breadcrumb JSON-LD for a private room');
});

t('llms.txt links the sibling sites with descriptive anchors', async () => {
    const r = await get('/llms.txt');
    assert.strictEqual(r.status, 200);
    assert.match(r.text, /openvibe\.video/, 'links OpenVibe.Video');
    assert.match(r.text, /upload.*free|free.*upload/i, 'says upload free');
    assert.match(r.text, /openvibe\.live/, 'links OpenVibe.Live');
});
