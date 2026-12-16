'use strict';
/**
 * Views wiring (12-16, Task 8): when a person opens a room Chat calls OpenVibeViews.open(ref) (openvibe-shared 4.457.0,
 * guarded so it does nothing before the pin has it), DMs are counted by conversation id only and never expose real
 * numbers to anyone but their participants, and a server owner's settings page asks Media for the server's real counts
 * with the owner's own token.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('views-wiring');
const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

let h, ann, bob;
let media, mediaBase, asked = [];

t('boot', async () => {
    h = await boot();
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    for (const u of [ann, bob]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
    media = http.createServer((req, res) => {
        asked.push({ url: req.url, auth: req.headers.authorization || '' });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ref: { service: 'chat', kind: 'server', id: 'views-test' }, counts: { views: 77, peak_concurrent: 4, real: { people: 12, watched: 11, engaged: 5, completed: 3 } } }));
    });
    await new Promise((r) => media.listen(0, '127.0.0.1', r));
    mediaBase = `http://127.0.0.1:${media.address().port}`;
    require('../server/config').media.baseUrl = mediaBase;
});


t('static wiring: guarded OpenVibeViews.open, refs in page JSON, no service token for the owner call', async () => {
    const layout = read('server/web/layout.js');
    assert.ok(layout.includes("ovServe.url('ov-views.js')") && layout.includes("require.resolve('openvibe-shared/package.json')"), 'layout loads the shared ov-views.js once the pin has it');
    assert.ok(layout.indexOf('VIEWS_SCRIPT') < layout.indexOf("ovServe.url('navbar.js')"), 'the views script loads before the navbar');
    const chat = read('public/web/chat.js');
    assert.ok(chat.includes('var ref = cfg.openRef;') && chat.includes('!window.OpenVibeViews') && chat.includes('window.OpenVibeViews.open(ref)'), 'chat.js calls OpenVibeViews.open guarded');
    assert.ok(/A DM's numbers are never shown to anyone but the two people in it/.test(chat), 'the DM privacy comment');
    const pages = read('server/web/pages.js');
    assert.ok(pages.includes("openRef: { service: 'chat', kind: 'global', id: 'global' }"), 'global room ref');
    assert.ok(pages.includes("openRef: { service: 'chat', kind: 'dm', id: String(id) }"), 'DM ref: conversation id only');
    assert.ok(/kind: 'room', id: room\.slug/.test(pages), 'a standalone room is counted');
    const serverPages = read('server/web/server-pages.js');
    assert.ok(serverPages.includes("kind: 'channel', id: `${server.slug}/${pick.slug}`"), 'channel ref is server/channel');
    assert.ok(serverPages.includes("kind: 'server', id: server.slug"), 'server ref is the server slug');
    assert.ok(serverPages.includes('ownerCreator(server.owner_subject)'), 'the server/channel ref carries the owner creator');
    assert.ok(serverPages.includes('can.owner && actor && actor.token') && serverPages.includes('countsForServer(server, actor.token)'), 'the owner settings call uses the owner token');
    assert.ok(!serverPages.includes('countsForServer(server, req.cookies') && !/serviceToken/i.test(read('server/web/server-views.js')), 'never a service token');
    const helper = read('server/web/server-views.js');
    assert.ok(helper.includes('/api/v1/views/counts') && helper.includes("set('real', '1')") && helper.includes("set('service', 'chat')") && helper.includes("set('kind', 'server')"));
});

t('countsForServer reads Media /counts?real=1 with the owner token and stays null on failure', async () => {
    const { countsForServer } = require('../server/web/server-views');
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        calls.push({ url: String(url), headers: init.headers || {} });
        return { ok: true, status: 200, json: async () => ({ ref: { service: 'chat', kind: 'server', id: 'raiders' }, counts: { views: 42, peak_concurrent: 3, real: { people: 10, watched: 9, engaged: 4, completed: 2 } } }) };
    };
    const got = await countsForServer({ slug: 'raiders' }, 'person-jwt', { fetchImpl, mediaUrl: 'http://media.test/' });
    assert.deepStrictEqual(got, { ref: { service: 'chat', kind: 'server', id: 'raiders' }, counts: { views: 42, peak_concurrent: 3, real: { people: 10, watched: 9, engaged: 4, completed: 2 } } });
    const u = new URL(calls[0].url);
    assert.strictEqual(u.origin + u.pathname, 'http://media.test/api/v1/views/counts');
    assert.deepStrictEqual([u.searchParams.get('service'), u.searchParams.get('kind'), u.searchParams.get('id'), u.searchParams.get('real')], ['chat', 'server', 'raiders', '1']);
    assert.strictEqual(calls[0].headers.Authorization, 'Bearer person-jwt');
    assert.strictEqual(await countsForServer({ slug: 'raiders' }, 'person-jwt', { fetchImpl: async () => ({ ok: false, status: 500 }) }), null);
    assert.strictEqual(await countsForServer({ slug: 'raiders' }, 'person-jwt', { fetchImpl: async () => { throw new Error('down'); } }), null);
    assert.strictEqual(await countsForServer({ slug: 'raiders' }, '', { fetchImpl }), null);
});

const getPage = async (urlPath, u) => {
    const r = await fetch(`${h.base}${urlPath}`, { headers: u ? { cookie: `ov_token=${u.token}` } : {}, redirect: 'manual' });
    return { status: r.status, text: await r.text(), location: r.headers.get('location') };
};

t('the pages carry their refs; the owner settings page carries Media\'s real numbers with the owner\'s token', async () => {
    // Global chat: anyone, the global ref in the page data.
    const home = await getPage('/', null);
    assert.strictEqual(home.status, 200);
    assert.ok(home.text.includes('"openRef":{"service":"chat","kind":"global","id":"global"}'), 'global room ref in the page');

    // A server with its default #general channel, created over the API as ann.
    const created = await h.http('POST', '/api/chat/servers', { token: ann.token, body: { name: 'Views Test' } });
    assert.strictEqual(created.status, 201, created.text);

    const serverPage = await getPage('/s/views-test', null);
    assert.strictEqual(serverPage.status, 200);
    assert.ok(serverPage.text.includes(`"openRef":{"service":"chat","kind":"server","id":"views-test","creator":"${ann.subject_id}"}`), 'server page ref carries the owner creator');

    const channelPage = await getPage('/s/views-test/general', null);
    assert.strictEqual(channelPage.status, 200);
    assert.ok(channelPage.text.includes(`"openRef":{"service":"chat","kind":"channel","id":"views-test/general","creator":"${ann.subject_id}"}`), 'channel page ref is server/channel');

    // The owner's settings page asks Media with the owner's token and puts the answer in the page data.
    asked = [];
    const settings = await getPage('/s/views-test/settings', ann);
    assert.strictEqual(settings.status, 200);
    assert.ok(settings.text.includes('"views":{"server":{"ref":{"service":"chat","kind":"server","id":"views-test"},"counts":{"views":77'), 'the owner gets the server counts');
    assert.ok(settings.text.includes('"real":{"people":12,"watched":11,"engaged":5,"completed":3}'), 'with the real numbers');
    assert.strictEqual(asked.length, 1);
    assert.strictEqual(asked[0].url, '/api/v1/views/counts?service=chat&kind=server&id=views-test&real=1');
    assert.strictEqual(asked[0].auth, `Bearer ${ann.token}`, 'the call uses the owner\'s own token');

    // Someone who is not the owner never makes the Media call.
    asked = [];
    const other = await getPage('/s/views-test/settings', bob);
    assert.strictEqual(other.status, 303);
    assert.strictEqual(asked.length, 0);
});

t('cleanup', async () => {
    if (media) await new Promise((r) => media.close(r));
});
