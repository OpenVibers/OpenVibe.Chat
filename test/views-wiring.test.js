'use strict';
/**
 * Views wiring (12-16, Task 8/20; chatters added 12-17; server ref 12-19): when a person opens a room Chat calls
 * OpenVibeViews.open(ref) (openvibe-shared 4.457.0, guarded so it does nothing before the pin has it) with
 * chat:room:<room id> and site 'chat' (creator when known) and, on a server's channel page (text, voice or forum),
 * also chat:server:<server slug>; when they post in a room, OpenVibeViews.chat(ref) is guarded the same way - the
 * poster is a chatter, an open-only visit a lurker; DMs never get a ref (a DM is private to its two people), and a
 * server owner's settings page asks Media for the server's and rooms' real counts with the owner's own token.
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
        const url = new URL(req.url, 'http://media.test');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (url.searchParams.get('kind') === 'room') {
            const counts = {};
            for (const id of String(url.searchParams.get('ids') || '').split(',').filter(Boolean)) counts[`chat:room:${id}`] = { views: 3, real: { people: 1 } };
            res.end(JSON.stringify({ counts }));
            return;
        }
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
    assert.ok(chat.includes('var ref = cfg.serverRef;') && chat.includes('Server view counts'), 'chat.js opens the server ref on a server channel page too');
    assert.ok(chat.includes('typeof window.OpenVibeViews.chat !== \'function\'') && chat.includes('window.OpenVibeViews.chat(ref)'), 'chat.js calls OpenVibeViews.chat guarded the same way');
    assert.strictEqual(chat.split('recordChatView();').length - 1, 3, 'the two Global send paths and room send each record once');
    const attachmentStart = chat.indexOf("fetch('/send',");
    assert.ok(attachmentStart >= 0, 'Global attachments use a separate HTTP send path');
    const attachmentEnd = chat.indexOf('.catch(function (err) { showError(', attachmentStart);
    assert.ok(attachmentEnd > attachmentStart, 'the attachment send has its own failure path');
    const attachmentSend = chat.slice(attachmentStart, attachmentEnd);
    assert.match(attachmentSend, /attachments:\s*ids/, 'the new HTTP path sends attachment IDs');
    assert.match(attachmentSend, /if \(!r\.ok\) throw[\s\S]*?\.then\(function \(\) \{[\s\S]*?\brecordChatView\(\);/, 'HTTP attachments record only in the successful completion handler');
    assert.match(chat, /ws\.send\([^\n]+type: 'chat'[^\n]+\n\s*recordChatView\(\);/, 'Global text still records a post');
    assert.match(chat, /ws\.send\([^\n]+type: 'room_message'[^\n]+\n\s*recordChatView\(\);/, 'room posts still record a post');
    assert.strictEqual(chat.split('OpenVibeViews.chat(').length - 1, 1, 'the only chat() call is the guarded room helper - never the DM handler');
    assert.ok(chat.includes('A DM never gets a ref here'), 'the DM privacy comment');
    const pages = read('server/web/pages.js');
    assert.ok(pages.includes("openRef: { service: 'chat', kind: 'room', id: 'global', site: 'chat' }"), 'global room ref');
    assert.ok(!pages.includes("kind: 'dm'"), 'a DM never gets a ref');
    assert.ok(pages.includes("kind: 'room', id: String(room.id), site: 'chat'"), 'a room is counted by room id');
    const serverPages = read('server/web/server-pages.js');
    assert.ok(serverPages.includes("kind: 'room', id: String(room.id), site: 'chat'"), 'a server channel is counted as its room');
    assert.ok(serverPages.includes("kind: 'server', id: String(server.slug), site: 'chat'"), 'and the whole server by its slug');
    assert.ok(serverPages.includes("const publicServer = server.visibility === 'public'"), 'only public servers send Media audience beacons');
    assert.ok(!serverPages.includes('ownerCreator') && !serverPages.includes('creator:'), 'Chat never asserts a client-side creator; ownership is derived server-side');
    assert.ok(serverPages.includes('can.owner && actor && actor.token') && serverPages.includes('countsForServer(server)'), 'the owner settings call runs after the server-side owner check');
    assert.ok(serverPages.includes("if (server.visibility === 'public')") && !serverPages.includes('countsForServer(server, actor.token)'), 'private servers keep counts in Chat and make no Media call');
    const helper = read('server/web/server-views.js');
    assert.ok(helper.includes('service-auth') && helper.includes("headers('openvibe.media'"), 'public owner counts use Chat\'s service principal after the owner check');
    assert.ok(helper.includes('/api/v1/views/counts') && helper.includes("set('real', '1')") && helper.includes("set('service', 'chat')") && helper.includes("set('kind', 'server')"));
    assert.ok(helper.includes('/internal/views/chat-ownership') && helper.includes('syncOwnership'), 'Chat binds trusted chat view ownership through Media\'s service-only route');
    assert.ok(helper.includes('activateOwnership') && helper.includes('activate: true'), 'Chat activates Media\'s staged reader switch after the complete backfill');
    assert.ok(serverPages.includes('syncOwnership') && !serverPages.includes('creator:'), 'server pages send trusted ownership to Media, never a browser creator');
    const servers = read('server/rooms/servers.js');
    assert.ok(servers.includes('syncOwnership') && servers.includes('ownershipRefsForServer'), 'server visibility changes, channel archives and server deletion clear/bind Media ownership');
    const rooms = read('server/rooms/rooms.js');
    assert.ok(rooms.includes('syncOwnership') && rooms.includes('next.visibility === \'public\''), 'standalone room publication/withdrawal binds or clears Media ownership');
    const accountData = read('server/chat/account-data.js');
    assert.ok(accountData.includes('clearOwners') && accountData.includes('syncOwnership'), 'account erasure revokes Media ownership bindings for deleted/ownerless servers and rooms');
});

t('syncOwnership binds trusted chat refs through Chat\'s service principal and caches them', async () => {
    const { syncOwnership, resetOwnershipCache } = require('../server/web/server-views');
    resetOwnershipCache();
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        calls.push({ url: String(url), method: init.method, headers: init.headers || {}, body: JSON.parse(init.body || '{}') });
        return { ok: true, status: 200, json: async () => ({ ok: true, updated: 2 }) };
    };
    const owner = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const ok = await syncOwnership([
        { kind: 'server', id: 'raiders', owner },
        { kind: 'room', id: '42', owner },
        { kind: 'channel', id: 'raiders/general', owner },
        { kind: 'dm', id: 'never', owner },
        { kind: 'room', id: '43', owner: 'not-a-subject' },
    ], { fetchImpl, authHeaders: async () => ({ Authorization: 'Bearer chat-service-token' }), mediaUrl: 'http://media.test/' });
    assert.strictEqual(ok, true);
    assert.strictEqual(calls.length, 1, 'one batch call for the valid refs');
    assert.strictEqual(calls[0].method, 'POST');
    assert.strictEqual(calls[0].url, 'http://media.test/internal/views/chat-ownership');
    assert.strictEqual(calls[0].headers.Authorization, 'Bearer chat-service-token');
    assert.deepStrictEqual(calls[0].body.refs, [
        { kind: 'server', id: 'raiders', owner },
        { kind: 'room', id: '42', owner },
        { kind: 'channel', id: 'raiders/general', owner },
    ], 'only valid chat kinds/owners are bound; DMs and bad owners are never sent');
    assert.strictEqual(await syncOwnership([{ kind: 'room', id: '42', owner }], { fetchImpl, authHeaders: async () => ({ Authorization: 'Bearer x' }), mediaUrl: 'http://media.test/' }), true, 'fresh cached owner is reused');
    assert.strictEqual(calls.length, 1, 'no repeat call inside the cache window');
    const otherOwner = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
    assert.strictEqual(await syncOwnership([{ kind: 'room', id: '42', owner: otherOwner }], { fetchImpl, authHeaders: async () => ({ Authorization: 'Bearer x' }), mediaUrl: 'http://media.test/' }), true, 'owner transfer is sent to Media');
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[1].body.refs[0].owner, otherOwner);
    assert.strictEqual(await syncOwnership([{ kind: 'room', id: '42', owner }], { fetchImpl, authHeaders: async () => ({ Authorization: 'Bearer x' }), mediaUrl: 'http://media.test/' }), true, 'owner transfer back inside the TTL is sent again');
    assert.strictEqual(calls.length, 3);
    assert.strictEqual(calls[2].body.refs[0].owner, owner, 'Media receives the final owner after A→B→A');
    assert.strictEqual(await syncOwnership([{ kind: 'room', id: '44', owner }], { fetchImpl: async () => ({ ok: false, status: 500 }), authHeaders: async () => ({ Authorization: 'Bearer x' }), mediaUrl: 'http://media.test/' }), false, 'failure is reported without throwing');
    resetOwnershipCache();
});

t('syncOwnership serializes concurrent transfers for one ref so an older request cannot overwrite the newer owner', async () => {
    const { syncOwnership, resetOwnershipCache } = require('../server/web/server-views');
    resetOwnershipCache();
    const owner = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const otherOwner = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
    const calls = [];
    let releaseFirst = null;
    const fetchImpl = (url, init = {}) => {
        const refs = JSON.parse(init.body || '{}').refs || [];
        calls.push(refs);
        if (calls.length === 1) {
            return new Promise((resolve) => {
                releaseFirst = () => resolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
            });
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
    };
    const opts = { fetchImpl, authHeaders: async () => ({ Authorization: 'Bearer chat-service-token' }), mediaUrl: 'http://media.test/' };
    const first = syncOwnership([{ kind: 'room', id: '77', owner }], opts);
    await new Promise((resolve) => setImmediate(resolve));
    const second = syncOwnership([{ kind: 'room', id: '77', owner: otherOwner }], opts);
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(calls.length, 1, 'a newer same-ref update waits for the older request to finish');
    assert.strictEqual(typeof releaseFirst, 'function');
    releaseFirst();
    assert.strictEqual(await first, true);
    assert.strictEqual(await second, true);
    assert.strictEqual(calls.length, 2, 'both owners reach Media in call order');
    assert.deepStrictEqual(calls.map((refs) => refs[0].owner), [owner, otherOwner], 'Media receives the older then the newer owner, never the reverse');
    const after = calls.length;
    assert.strictEqual(await syncOwnership([{ kind: 'room', id: '77', owner: otherOwner }], opts), true);
    assert.strictEqual(calls.length, after, 'the newer owner is cached fresh');
    assert.strictEqual(await syncOwnership([{ kind: 'room', id: '77', owner }], opts), true);
    assert.strictEqual(calls.length, after + 1, 'a transfer back to the first owner is sent to Media');
    assert.strictEqual(calls.at(-1)[0].owner, owner);
    resetOwnershipCache();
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
    assert.ok(home.text.includes('"openRef":{"service":"chat","kind":"room","id":"global","site":"chat"}'), 'global room ref in the page');
    assert.ok(!home.text.includes('"serverRef"'), 'Global has no server ref');

    // A server with its default #general channel, created over the API as ann.
    const created = await h.http('POST', '/api/chat/servers', { token: ann.token, body: { name: 'Views Test' } });
    assert.strictEqual(created.status, 201, created.text);

    const channelRoom = await h.db.get("SELECT r.id FROM rooms r JOIN chat_servers s ON s.id = r.server_id WHERE s.slug = 'views-test' AND r.channel_slug = 'general'");
    const expectedRef = `"openRef":{"service":"chat","kind":"room","id":"${channelRoom.id}","site":"chat"}`;
    const expectedServerRef = `"serverRef":{"service":"chat","kind":"server","id":"views-test","site":"chat"}`;
    // The whole-server open is off by default: an older Media would add it to site totals and milestones beside the
    // room open on the same page. Only the room ref goes out until config.media.serverOpens is turned on.
    const config = require('../server/config');
    assert.strictEqual(config.media.serverOpens, false, 'the server-open switch is off by default');
    const offPage = await getPage('/s/views-test/general', null);
    assert.strictEqual(offPage.status, 200);
    assert.ok(offPage.text.includes(expectedRef), 'the room ref still goes out with the switch off');
    assert.ok(!offPage.text.includes('"serverRef"'), 'no whole-server open while the switch is off');
    config.media.serverOpens = true;
    const serverPage = await getPage('/s/views-test', null);
    assert.strictEqual(serverPage.status, 200);
    assert.ok(serverPage.text.includes(expectedRef), 'server page ref is its channel room');
    assert.ok(serverPage.text.includes(expectedServerRef), 'server page also opens the whole server');

    const channelPage = await getPage('/s/views-test/general', null);
    assert.strictEqual(channelPage.status, 200);
    assert.ok(channelPage.text.includes(expectedRef), 'channel page ref is its room');
    assert.ok(channelPage.text.includes(expectedServerRef), 'channel page also opens the whole server');

    // A forum channel page opens both too (its branch returns before the main channel renderer).
    const forum = require('../server/rooms/community-forum');
    const keepForum = forum.list;
    forum.list = async () => ({ space: { slug: 'views-forum', name: 'Views Forum' }, categories: [], threads: [] });
    try {
        const servers = require('../server/rooms/servers');
        const srv = await servers.bySlug('views-test');
        const room = await servers.createChannel(srv, { id: ann.id, subject_id: ann.subject_id, username: ann.username }, { name: 'Forum', kind: 'forum', community_space: 'views-forum' });
        const forumPage = await getPage(`/s/views-test/${room.channel_slug}`, null);
        assert.strictEqual(forumPage.status, 200);
        assert.ok(forumPage.text.includes(`"openRef":{"service":"chat","kind":"room","id":"${room.id}","site":"chat"}`), 'forum page opens its room');
        assert.ok(forumPage.text.includes(expectedServerRef), 'forum page opens the whole server');
    } finally { forum.list = keepForum; }
    config.media.serverOpens = false;

    // The owner's settings page asks Media with the owner's token and puts the answer in the page data.
    asked = [];
    const settings = await getPage('/s/views-test/settings', ann);
    assert.strictEqual(settings.status, 200);
    assert.ok(settings.text.includes('"views":{"server":{"ref":{"service":"chat","kind":"server","id":"views-test"},"counts":{"views":77'), 'the owner gets the server counts');
    assert.ok(settings.text.includes('"real":{"people":12,"watched":11,"engaged":5,"completed":3}'), 'with the real numbers');
    assert.strictEqual(asked.length, 2, 'one Media call for the server counts and one for its rooms');
    const serverCall = asked.find((x) => x.url.includes('kind=server'));
    const roomsCall = asked.find((x) => x.url.includes('kind=room'));
    assert.strictEqual(serverCall.url, '/api/v1/views/counts?service=chat&kind=server&id=views-test&real=1');
    const roomUrl = new URL(roomsCall.url, 'http://chat.test');
    assert.deepStrictEqual([roomUrl.pathname, roomUrl.searchParams.get('service'), roomUrl.searchParams.get('kind'), roomUrl.searchParams.get('real')], ['/api/v1/views/counts', 'chat', 'room', '1']);
    assert.ok(roomUrl.searchParams.get('ids').split(',').length >= 1, 'asks for its rooms by id');
    assert.match(serverCall.auth, /^Bearer \S+$/, 'the server call uses Chat\'s service principal');
    assert.notStrictEqual(serverCall.auth, `Bearer ${ann.token}`, 'not the owner\'s raw token');
    assert.match(roomsCall.auth, /^Bearer \S+$/, 'the room call uses Chat\'s service principal');
    assert.notStrictEqual(roomsCall.auth, `Bearer ${ann.token}`, 'not the owner\'s raw token');

    // Someone who is not the owner never makes the Media call.
    asked = [];
    const other = await getPage('/s/views-test/settings', bob);
    assert.strictEqual(other.status, 303);
    assert.strictEqual(asked.length, 0);
});

t('an invite-only server\'s text, voice, stage and forum pages send nothing to Media; its owner reads Chat\'s own counts', async () => {
    const config = require('../server/config');
    const servers = require('../server/rooms/servers');
    const forum = require('../server/rooms/community-forum');
    const keepForum = forum.list;
    // Even with the whole-server open switched on, privacy decides: no ref, no ownership binding, no Media read.
    config.media.serverOpens = true;
    forum.list = async () => ({ space: { slug: 'hidden-forum', name: 'Hidden Forum' }, categories: [], threads: [] });
    try {
        const created = await h.http('POST', '/api/chat/servers', { token: ann.token, body: { name: 'Hidden Views', visibility: 'private' } });
        assert.strictEqual(created.status, 201, created.text);
        assert.strictEqual(created.body.server.visibility, 'private');
        const srv = await servers.bySlug(created.body.server.slug);
        const owner = { id: ann.id, subject_id: ann.subject_id, username: ann.username };
        const voice = await servers.createChannel(srv, owner, { name: 'Hangout', kind: 'voice' });
        const stage = await servers.createChannel(srv, owner, { name: 'Town hall', kind: 'stage' });
        const board = await servers.createChannel(srv, owner, { name: 'Board', kind: 'forum', community_space: 'hidden-forum' });
        asked = [];
        for (const [what, slug] of [['text', 'general'], ['voice', voice.channel_slug], ['stage', stage.channel_slug], ['forum', board.channel_slug]]) {
            const p = await getPage(`/s/${srv.slug}/${slug}`, ann);
            assert.strictEqual(p.status, 200, `${what} page renders for its member`);
            assert.ok(!p.text.includes('"openRef"'), `the private ${what} page carries no room ref`);
            assert.ok(!p.text.includes('"serverRef"'), `the private ${what} page carries no server ref`);
        }
        assert.deepStrictEqual(asked, [], 'rendering private pages binds no ownership in Media');
        const settings = await getPage(`/s/${srv.slug}/settings`, ann);
        assert.strictEqual(settings.status, 200);
        assert.ok(settings.text.includes('id="oc-audience"'), 'the owner still gets the audience panel, from Chat\'s own rollup');
        assert.deepStrictEqual(asked, [], 'the private server\'s owner page makes no Media call');
    } finally { forum.list = keepForum; config.media.serverOpens = false; }
});

t('backfillOwnership sends existing public servers, rooms, channels and standalone rooms to Media', async () => {
    const { backfillOwnership, resetOwnershipCache } = require('../server/web/server-views');
    resetOwnershipCache();
    await h.db.run("INSERT INTO rooms (slug, name, kind, visibility, owner_id, owner_subject) VALUES ('standalone-public', 'Standalone', 'community', 'public', ?, ?)", [ann.id, ann.subject_id]);
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        calls.push({ url: String(url), body: JSON.parse(init.body || '{}'), headers: init.headers || {} });
        return { ok: true, status: 200, json: async () => ({ ok: true, updated: 0 }) };
    };
    const out = await backfillOwnership({ fetchImpl, authHeaders: async () => ({ Authorization: 'Bearer chat-service-token' }), mediaUrl: 'http://media.test/' });
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.activated, true, 'a complete backfill activates Media\'s staged reader switch');
    assert.ok(out.refs >= 3 && out.batches >= 1);
    const activateCall = calls.find((c) => c.body.activate === true);
    assert.ok(activateCall && Array.isArray(activateCall.body.refs) && activateCall.body.refs.length === 0, 'activation is an explicit Chat-service call after the refs');
    const refs = calls.flatMap((c) => c.body.refs);
    assert.ok(calls.every((c) => c.url === 'http://media.test/internal/views/chat-ownership' && c.headers.Authorization === 'Bearer chat-service-token'));
    const find = (kind, id) => refs.find((r) => r.kind === kind && r.id === String(id));
    assert.deepStrictEqual(find('server', 'views-test'), { kind: 'server', id: 'views-test', owner: ann.subject_id }, 'public server owner is backfilled');
    const general = await h.db.get("SELECT r.id FROM rooms r JOIN chat_servers s ON s.id = r.server_id WHERE s.slug = 'views-test' AND r.channel_slug = 'general'");
    assert.deepStrictEqual(find('room', general.id), { kind: 'room', id: String(general.id), owner: ann.subject_id }, 'server rooms are backfilled');
    assert.deepStrictEqual(find('channel', 'views-test/general'), { kind: 'channel', id: 'views-test/general', owner: ann.subject_id }, 'legacy channel refs are backfilled too');
    const standalone = await h.db.get("SELECT id FROM rooms WHERE slug = 'standalone-public'");
    assert.deepStrictEqual(find('room', standalone.id), { kind: 'room', id: String(standalone.id), owner: ann.subject_id }, 'standalone public rooms are backfilled');
    // Owner clearing/transfer is forwarded so Media can revoke the old owner.
    await h.db.run("UPDATE chat_servers SET owner_subject = NULL WHERE slug = 'views-test'");
    resetOwnershipCache();
    calls.length = 0;
    await backfillOwnership({ fetchImpl, authHeaders: async () => ({ Authorization: 'Bearer chat-service-token' }), mediaUrl: 'http://media.test/' });
    const cleared = calls.flatMap((c) => c.body.refs).find((r) => r.kind === 'server' && r.id === 'views-test');
    assert.deepStrictEqual(cleared, { kind: 'server', id: 'views-test', owner: null }, 'cleared owner is forwarded as null to revoke attribution');

    // The startup backfill is keyset-paged and has a bounded overall ceiling (no unbounded all-rows array).
    resetOwnershipCache();
    calls.length = 0;
    const capped = await backfillOwnership({ fetchImpl, authHeaders: async () => ({ Authorization: 'Bearer chat-service-token' }), mediaUrl: 'http://media.test/', maxRefs: 2, pageSize: 1 });
    assert.strictEqual(capped.refs, 2, 'maxRefs bounds the whole backfill');
    assert.strictEqual(capped.capped, true, 'hitting the ceiling is reported');
    assert.ok(capped.batches >= 1 && calls.flatMap((c) => c.body.refs).length === 2, 'only the bounded refs were sent');
});

t('backfillOwnership persists a resumable cursor across capped startups instead of repeating the first refs', async () => {
    const { backfillOwnership, resetOwnershipCache } = require('../server/web/server-views');
    const db = require('../server/db/database');
    resetOwnershipCache();
    const sent = [];
    const fetchImpl = async (url, init = {}) => {
        sent.push(...JSON.parse(init.body || '{}').refs || []);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };
    const opts = { fetchImpl, authHeaders: async () => ({ Authorization: 'Bearer chat-service-token' }), mediaUrl: 'http://media.test/' };
    const first = await backfillOwnership({ ...opts, resetCursor: true, maxRefs: 1, pageSize: 1 });
    assert.strictEqual(first.capped, true);
    assert.strictEqual(sent.length, 1);
    const firstRef = sent[0];
    const savedRaw = await db.getMeta('views.chat_ownership.backfill_cursor');
    const saved = JSON.parse(savedRaw);
    assert.ok(saved && saved.phase === 'servers' && saved.currentServerId != null, 'the cursor after the first confirmed batch is persisted in chat_meta');
    sent.length = 0;
    const second = await backfillOwnership({ ...opts, maxRefs: 1, pageSize: 1 });
    assert.strictEqual(second.capped, true);
    assert.strictEqual(sent.length, 1);
    assert.notDeepStrictEqual(sent[0], firstRef, 'the next startup resumes at the tail instead of repeating the first ref');
    assert.notStrictEqual(sent[0].kind + ':' + sent[0].id, firstRef.kind + ':' + firstRef.id);
    // Finish the remaining refs so the cursor resets for the next full cycle.
    let out = second;
    for (let guard = 0; out.capped && guard < 20; guard++) {
        sent.length = 0;
        out = await backfillOwnership({ ...opts, maxRefs: 1000, pageSize: 1000 });
    }
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.capped, false);
    assert.strictEqual(out.activated, true, 'the uncapped full pass activates the staged switch');
    assert.deepStrictEqual(JSON.parse(await db.getMeta('views.chat_ownership.backfill_cursor')), {
        phase: 'servers', nextServerId: 0, currentServerId: null, currentRoomId: -1, pendingChannel: false, standaloneAfterId: -1,
    }, 'a full pass resets the cursor for the next startup cycle');
});

t('cleanup', async () => {
    if (media) await new Promise((r) => media.close(r));
});
