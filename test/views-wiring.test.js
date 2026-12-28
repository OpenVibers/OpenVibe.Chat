'use strict';
/**
 * Views wiring (12-16, Task 8/20; chatters added 12-17; server ref 12-19; data-ov-view-open 12-26): a public room's page
 * says it is open with <main data-ov-view-open="chat:room:<room id>" data-ov-view-site="chat"> (openvibe-shared's
 * ov-views.js opens it; no script of Chat's calls OpenVibeViews.open) and, on a public server's channel page (text,
 * voice or forum) with the switch on, a hidden marker for chat:server:<server slug>; when they post in a room,
 * OpenVibeViews.chat(ref) is guarded - the poster is a chatter, an open-only visit a lurker; DMs, private rooms and
 * private servers never get a ref, a render binds the owner in Media in the background (never waiting for it), and
 * a server owner's settings page asks Media for the server's and rooms' real counts with Chat's service principal.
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
// holdOwnership: Media takes the ownership POSTs and does not answer them until the test does (an outage).
let holdOwnership = false;
const held = [];
const heldWaiters = [];
/** Resolves once Media holds n ownership POSTs that pass `which` (an event, not a timer). */
/** Chat's question whether Media keeps versions (server-views.js versionedMedia): not a send of refs. */
const isProbe = (init = {}) => JSON.parse(init.body || '{}').probe === true;
const versionedAnswer = { ok: true, status: 200, json: async () => ({ ok: true, versioned: true }) };
const heldCount = (n, which = () => true) => (held.filter(which).length >= n ? Promise.resolve()
    : new Promise((r) => heldWaiters.push(() => heldCount(n, which).then(r))));

t('boot', async () => {
    h = await boot();
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    for (const u of [ann, bob]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
    media = http.createServer((req, res) => {
        asked.push({ url: req.url, auth: req.headers.authorization || '' });
        if (holdOwnership && req.url.startsWith('/internal/views/chat-ownership')) {
            let raw = '';
            req.on('data', (c) => { raw += c; });
            req.on('end', () => {
                let body = {};
                try { body = JSON.parse(raw); } catch { /* not JSON */ }
                // Media's answer to Chat's question whether it keeps versions (server-views.js versionedMedia) is not held.
                if (body.probe === true) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true,"versioned":true}'); return; }
                const refs = body.refs || [];
                held.push({ res, refs });
                for (const w of heldWaiters.splice(0)) w();
            });
            return;
        }
        const url = new URL(req.url, 'http://media.test');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (url.pathname.startsWith('/internal/views/chat-ownership')) { res.end('{"ok":true,"versioned":true}'); return; }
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


t('static wiring: the page opens by data-ov-view-open, refs in page JSON, no service token for the owner call', async () => {
    const layout = read('server/web/layout.js');
    assert.ok(layout.includes("ovServe.url('ov-views.js')") && layout.includes("require.resolve('openvibe-shared/package.json')"), 'layout loads the shared ov-views.js once the pin has it');
    assert.ok(layout.indexOf('VIEWS_SCRIPT') < layout.indexOf("ovServe.url('navbar.js')"), 'the views script loads before the navbar');
    const chat = read('public/web/chat.js');
    assert.ok(!/OpenVibeViews\.open\(/.test(chat), 'no script of Chat\'s calls OpenVibeViews.open: the page\'s data-ov-view-open does');
    assert.ok(!chat.includes('cfg.serverRef'), 'the whole-server open is a page marker, not a script');
    assert.ok(layout.includes("'data-ov-view-open'") && layout.includes('viewOpens'), 'layout writes the page\'s opens on its <main>');
    // A room's, channel's or forum's page: its markers wait for the socket's confirmed public join (review of #942, 12-28).
    assert.ok(layout.includes("o.viewOpensAfterJoin ? 'data-oc-view-wait'"), 'a socket page\'s opens wait for its join');
    assert.ok(chat.includes("setAttribute('data-ov-view-open', waiting[i].getAttribute('data-oc-view-wait'))"), 'chat.js opens them on a confirmed join');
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
    assert.ok(serverPages.includes('const publicServer = !hidden;'), 'only a public channel of a public server sends Media audience beacons');
    assert.ok(!serverPages.includes('ownerCreator') && !serverPages.includes('creator:'), 'Chat never asserts a client-side creator; ownership is derived server-side');
    assert.ok(serverPages.includes('can.owner && actor && actor.token') && serverPages.includes('countsForServer(server)'), 'the owner settings call runs after the server-side owner check');
    assert.ok(serverPages.includes("if (server.visibility === 'public')") && !serverPages.includes('countsForServer(server, actor.token)'), 'private servers keep counts in Chat and make no Media call');
    const helper = read('server/web/server-views.js');
    assert.ok(helper.includes('service-auth') && helper.includes("headers('openvibe.media'"), 'public owner counts use Chat\'s service principal after the owner check');
    assert.ok(helper.includes('/api/v1/views/counts') && helper.includes("set('real', '1')") && helper.includes("set('service', 'chat')") && helper.includes("set('kind', 'server')"));
    assert.ok(helper.includes('/internal/views/chat-ownership') && helper.includes('syncOwnership'), 'Chat binds trusted chat view ownership through Media\'s service-only route');
    assert.ok(helper.includes('activateOwnership') && helper.includes('activate: true'), 'Chat activates Media\'s staged reader switch after the complete backfill');
    assert.ok(serverPages.includes('bindOwnershipSoon') && !serverPages.includes('creator:'), 'server pages send trusted ownership to Media, never a browser creator');
    const servers = read('server/rooms/servers.js');
    assert.ok(servers.includes('queueOwnership') && servers.includes('ownershipRefsForServer') && servers.includes('flushOwnershipOutbox'), 'server visibility changes, channel archives and server deletion queue Media ownership with the change and send it');
    assert.ok(!servers.includes('syncOwnership'), 'no lifecycle change sends from memory: the queue sends the owner read under the lock');
    const rooms = read('server/rooms/rooms.js');
    assert.ok(rooms.includes('queueOwnership') && rooms.includes('room.visibility !== next.visibility'), 'a room\'s publication/withdrawal queues Media ownership with the update');
    const accountData = read('server/chat/account-data.js');
    assert.ok(accountData.includes('clearOwners') && accountData.includes('queueOwnership'), 'account erasure queues the revocation of Media ownership bindings for deleted/ownerless servers and rooms in its transaction');
    assert.ok(read('server/registry/resource-control.js').includes('queueOwnership'), 'Services\' archive of a room queues its revocation too');
    assert.ok(/current:\s*\(\)\s*=>\s*currentOwners\(batchRefs\)/.test(helper), 'the startup backfill reads each batch\'s owners again under the lock');
});

t('syncOwnership binds trusted chat refs through Chat\'s service principal and caches them', async () => {
    const { syncOwnership, resetOwnershipCache } = require('../server/web/server-views');
    resetOwnershipCache();
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        if (isProbe(init)) return versionedAnswer;
        calls.push({ url: String(url), method: init.method, headers: init.headers || {}, body: JSON.parse(init.body || '{}') });
        return { ok: true, status: 200, json: async () => ({ ok: true, updated: 2, versioned: true }) };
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
    assert.ok(Number.isSafeInteger(calls[0].body.version) && calls[0].body.version > 0, `the send carries its version: ${calls[0].body.version}`);
    assert.strictEqual(await syncOwnership([{ kind: 'room', id: '42', owner }], { fetchImpl, authHeaders: async () => ({ Authorization: 'Bearer x' }), mediaUrl: 'http://media.test/' }), true, 'fresh cached owner is reused');
    assert.strictEqual(calls.length, 1, 'no repeat call inside the cache window');
    const otherOwner = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
    assert.strictEqual(await syncOwnership([{ kind: 'room', id: '42', owner: otherOwner }], { fetchImpl, authHeaders: async () => ({ Authorization: 'Bearer x' }), mediaUrl: 'http://media.test/' }), true, 'owner transfer is sent to Media');
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[1].body.refs[0].owner, otherOwner);
    assert.strictEqual(await syncOwnership([{ kind: 'room', id: '42', owner }], { fetchImpl, authHeaders: async () => ({ Authorization: 'Bearer x' }), mediaUrl: 'http://media.test/' }), true, 'owner transfer back inside the TTL is sent again');
    assert.strictEqual(calls.length, 3);
    assert.strictEqual(calls[2].body.refs[0].owner, owner, 'Media receives the final owner after A→B→A');
    assert.ok(calls[0].body.version < calls[1].body.version && calls[1].body.version < calls[2].body.version, 'each later send carries a higher version');
    // The clock moved back (or the database came back from an older copy with a clock ahead of now): still higher.
    const ahead = calls[2].body.version + 3_600_000_000;   // an hour ahead of the last send
    await h.db.run('UPDATE views_ownership_clock SET version = ? WHERE id = 1', [ahead]);
    assert.strictEqual(await syncOwnership([{ kind: 'room', id: '42', owner: otherOwner }], { fetchImpl, authHeaders: async () => ({ Authorization: 'Bearer x' }), mediaUrl: 'http://media.test/' }), true);
    assert.strictEqual(calls[3].body.version, ahead + 1, 'a version never goes below the last one plus one');
    calls.length = 3;
    // A 2xx that does not say Media keeps the newest version of each ref is no acceptance (today's Media).
    const plain = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, updated: 1 }) });
    assert.strictEqual(await syncOwnership([{ kind: 'room', id: '45', owner }], { fetchImpl: plain, authHeaders: async () => ({ Authorization: 'Bearer x' }), mediaUrl: 'http://media.test/' }), false, 'a plain ok acknowledges nothing');
    assert.strictEqual(await syncOwnership([{ kind: 'room', id: '45', owner }], { fetchImpl: plain, authHeaders: async () => ({ Authorization: 'Bearer x' }), mediaUrl: 'http://media.test/' }), false, 'and is not cached: it is sent again');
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
        if (isProbe(init)) return Promise.resolve(versionedAnswer);
        const refs = JSON.parse(init.body || '{}').refs || [];
        calls.push(refs);
        if (calls.length === 1) {
            return new Promise((resolve) => {
                releaseFirst = () => resolve({ ok: true, status: 200, json: async () => ({ ok: true, versioned: true }) });
            });
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, versioned: true }) });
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
    assert.ok(home.text.includes('"openRef":{"service":"chat","kind":"room","id":"global","site":"chat"}'), 'global room ref in the page (its posts)');
    assert.match(home.text, /<main id="main"[^>]* data-ov-view-open="chat:room:global" data-ov-view-site="chat">/, 'Global\'s <main> says it is open');
    assert.ok(!home.text.includes('chat:server:'), 'Global has no server ref');

    // A server with its default #general channel, created over the API as ann.
    const created = await h.http('POST', '/api/chat/servers', { token: ann.token, body: { name: 'Views Test' } });
    assert.strictEqual(created.status, 201, created.text);

    const channelRoom = await h.db.get("SELECT r.id FROM rooms r JOIN chat_servers s ON s.id = r.server_id WHERE s.slug = 'views-test' AND r.channel_slug = 'general'");
    const expectedRef = `"openRef":{"service":"chat","kind":"room","id":"${channelRoom.id}","site":"chat"}`;
    // A channel's markers wait for its room socket's confirmed public join (public/web/chat.js startViewOpens).
    const expectedServerRef = '<span hidden data-oc-view-wait="chat:server:views-test" data-ov-view-site="chat"></span>';
    const expectedMain = new RegExp(`<main id="main"[^>]* data-oc-view-wait="chat:room:${channelRoom.id}" data-ov-view-site="chat">`);
    // The whole-server open is off by default: an older Media would add it to site totals and milestones beside the
    // room open on the same page. Only the room ref goes out until config.media.serverOpens is turned on.
    const config = require('../server/config');
    assert.strictEqual(config.media.serverOpens, false, 'the server-open switch is off by default');
    const offPage = await getPage('/s/views-test/general', null);
    assert.strictEqual(offPage.status, 200);
    assert.ok(offPage.text.includes(expectedRef), 'the room ref still goes out with the switch off');
    assert.match(offPage.text, expectedMain, 'the channel page\'s <main> opens its room');
    assert.ok(!offPage.text.includes('chat:server:'), 'no whole-server open while the switch is off');
    // Main's roomOwner (#963: the owner can't be the target of a room command) comes from the server's own owner,
    // never from the ref: the ref carries no creator.
    assert.ok(offPage.text.includes(`"roomOwner":"${ann.subject_id}"`), 'the channel page names the server\'s owner as the room owner');
    config.media.serverOpens = true;
    const serverPage = await getPage('/s/views-test', null);
    assert.strictEqual(serverPage.status, 200);
    assert.ok(serverPage.text.includes(expectedRef), 'server page ref is its channel room');
    assert.match(serverPage.text, expectedMain, 'the server page\'s <main> opens its channel room');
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
        assert.ok(forumPage.text.includes(`"openRef":{"service":"chat","kind":"room","id":"${room.id}","site":"chat"}`), 'forum page carries its room');
        assert.match(forumPage.text, new RegExp(`<main id="main"[^>]* data-oc-view-wait="chat:room:${room.id}" data-ov-view-site="chat">`), 'forum page opens its room');
        assert.ok(forumPage.text.includes(expectedServerRef), 'forum page opens the whole server');
    } finally { forum.list = keepForum; }
    config.media.serverOpens = false;

    // The owner's settings page asks Media with the owner's token and puts the answer in the page data.
    asked = [];
    const settings = await getPage('/s/views-test/settings', ann);
    assert.strictEqual(settings.status, 200);
    assert.ok(settings.text.includes('"views":{"server":{"ref":{"service":"chat","kind":"server","id":"views-test"},"counts":{"views":77'), 'the owner gets the server counts');
    assert.ok(settings.text.includes('"real":{"people":12,"watched":11,"engaged":5,"completed":3}'), 'with the real numbers');
    // The pages above bind their owner in the background, so a late ownership POST may land here: count the reads.
    const reads = () => asked.filter((x) => x.url.startsWith('/api/v1/views/counts'));
    assert.strictEqual(reads().length, 2, 'one Media call for the server counts and one for its rooms');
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
    assert.strictEqual(reads().length, 0);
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
            assert.ok(!/data-o[cv]-view-(open|wait)/.test(p.text), `the private ${what} page opens nothing in Media`);
            if (what !== 'forum') assert.ok(p.text.includes(`"roomOwner":"${ann.subject_id}"`), `the private ${what} page still names its owner for room commands`);
        }
        assert.deepStrictEqual(asked, [], 'rendering private pages binds no ownership in Media');
        const settings = await getPage(`/s/${srv.slug}/settings`, ann);
        assert.strictEqual(settings.status, 200);
        assert.ok(settings.text.includes('id="oc-audience"'), 'the owner still gets the audience panel, from Chat\'s own rollup');
        assert.deepStrictEqual(asked, [], 'the private server\'s owner page makes no Media call');
    } finally { forum.list = keepForum; config.media.serverOpens = false; }
});

t('a private standalone room carries no ref and binds nothing in Media; a public one says it is open', async () => {
    const { resetOwnershipCache } = require('../server/web/server-views');
    resetOwnershipCache();
    const priv = await h.http('POST', '/api/chat/rooms', { token: ann.token, body: { name: 'Hidden Standalone', visibility: 'private' } });
    assert.strictEqual(priv.status, 201, priv.text);
    const room = priv.body.room;
    assert.strictEqual(room.visibility, 'private');
    asked = [];
    const p = await getPage(`/r/${room.slug}`, ann);
    assert.strictEqual(p.status, 200, 'its owner reads it');
    assert.ok(!p.text.includes('"openRef"'), 'a private room\'s page carries no ref: no open and no chat view goes to Media');
    assert.ok(!/data-o[cv]-view-(open|wait)/.test(p.text), 'and its <main> opens nothing');
    assert.ok(p.text.includes(`"roomOwner":"${ann.subject_id}"`), 'it still names its owner for room commands');
    assert.ok(!asked.some((x) => x.url.startsWith('/internal/views/chat-ownership')), 'no ownership is bound for it');
    const opens = await h.db.get('SELECT COUNT(*) AS n FROM room_audience_opens WHERE room_key = ?', [String(room.id)]);
    assert.strictEqual(Number(opens.n), 1, 'Chat\'s own rollup still has the open for its owner\'s audience');

    const pub = await h.http('POST', '/api/chat/rooms', { token: ann.token, body: { name: 'Open Standalone' } });
    assert.strictEqual(pub.status, 201, pub.text);
    const open = await getPage(`/r/${pub.body.room.slug}`, null);
    assert.strictEqual(open.status, 200);
    assert.match(open.text, new RegExp(`<main id="main"[^>]* data-oc-view-wait="chat:room:${pub.body.room.id}" data-ov-view-site="chat">`), 'a public room\'s <main> says it is open once its socket joins');
    assert.ok(open.text.includes(`"openRef":{"service":"chat","kind":"room","id":"${pub.body.room.id}","site":"chat"}`), 'and its posts are counted under the same ref');
});

t('a render never waits for Media to bind ownership, and same-ref renders do not queue behind it', async () => {
    const { resetOwnershipCache } = require('../server/web/server-views');
    resetOwnershipCache();
    holdOwnership = true;
    held.length = 0;
    asked = [];
    try {
        // Media takes the ownership POST and does not answer (an outage). Two people open the same channel at once.
        const pages = await Promise.all([getPage('/s/views-test/general', null), getPage('/s/views-test/general', null)]);
        for (const p of pages) assert.strictEqual(p.status, 200);
        // (Only this server's: an earlier page's background binding may still land here.)
        const mine = (x) => x.refs.some((r) => r.kind === 'server' && r.id === 'views-test');
        await heldCount(1, mine);
        assert.strictEqual(held.filter(mine).length, 1, 'one binding for the ref: the second render neither waited for it nor sent its own');
        assert.strictEqual(held.find(mine).res.writableEnded, false, 'both pages came back while Media still had not answered');
    } finally {
        holdOwnership = false;
        const refs = held.flatMap((x) => x.refs);
        for (const { res } of held.splice(0)) { if (!res.writableEnded) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true,"versioned":true}'); } }
        // Wait for those background bindings to finish: a call for the same refs queues behind them on the lock.
        if (refs.length) {
            await require('../server/web/server-views').syncOwnership(refs.map((r) => ({ ...r, owner: null })), {
                fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ versioned: true }) }), authHeaders: async () => ({ Authorization: 'Bearer x' }), mediaUrl: 'http://media.test/',
            });
        }
        resetOwnershipCache();
    }
});

t('the page path reads the owner again right before it sends: a server withdrawn while it waited is bound to nobody', async () => {
    const sv = require('../server/web/server-views');
    const servers = require('../server/rooms/servers');
    sv.resetOwnershipCache();
    const srv = await servers.bySlug('views-test');
    const room = await h.db.get("SELECT id, channel_slug FROM rooms WHERE server_id = ? AND channel_slug = 'general'", [srv.id]);
    const sent = [];
    let answerFirst = null;
    let firstSent = null;
    const firstOnItsWay = new Promise((r) => { firstSent = r; });
    const fetchImpl = (url, init = {}) => {
        if (isProbe(init)) return Promise.resolve(versionedAnswer);
        sent.push(JSON.parse(init.body || '{}').refs || []);
        if (sent.length === 1) return new Promise((resolve) => { answerFirst = () => resolve({ ok: true, status: 200, json: async () => ({ ok: true, versioned: true }) }); firstSent(); });
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, versioned: true }) });
    };
    const opts = { fetchImpl, authHeaders: async () => ({ Authorization: 'Bearer chat-service-token' }), mediaUrl: 'http://media.test/' };
    // An earlier update for the same server is still on its way to Media.
    const first = sv.syncOwnership([{ kind: 'server', id: srv.slug, owner: ann.subject_id }], opts);
    await firstOnItsWay;
    // A render that loaded the public server (owner ann) queues its binding behind it...
    const stale = [
        { kind: 'server', id: srv.slug, owner: ann.subject_id },
        { kind: 'room', id: String(room.id), owner: ann.subject_id },
        { kind: 'channel', id: `${srv.slug}/${room.channel_slug}`, owner: ann.subject_id },
    ];
    const late = sv.bindOwnershipSoon(stale, () => sv.currentServerRefs(srv.id, room.id), opts);
    assert.ok(late && typeof late.then === 'function', 'the render started a background binding');
    // ...and the server is made private (its rooms with it) before that binding is sent.
    await h.db.run("UPDATE chat_servers SET visibility = 'private' WHERE id = ?", [srv.id]);
    await h.db.run("UPDATE rooms SET visibility = 'private' WHERE server_id = ?", [srv.id]);
    try {
        answerFirst();
        assert.strictEqual(await first, true);
        assert.strictEqual(await late, true);
        assert.strictEqual(sent.length, 2);
        assert.deepStrictEqual(sent[1].map((r) => r.owner), [null, null, null], 'the late binding names nobody, never the owner the render had read');
    } finally {
        await h.db.run("UPDATE chat_servers SET visibility = 'public' WHERE id = ?", [srv.id]);
        await h.db.run("UPDATE rooms SET visibility = 'public' WHERE server_id = ?", [srv.id]);
        sv.resetOwnershipCache();
    }
});

t('after Media failed, the page path rests instead of trying on every render; a failed read sends nothing', async () => {
    const sv = require('../server/web/server-views');
    sv.resetOwnershipCache();
    let calls = 0;
    const down = { fetchImpl: async () => { calls++; return { ok: false, status: 503 }; }, authHeaders: async () => ({ Authorization: 'Bearer x' }), mediaUrl: 'http://media.test/' };
    const owner = ann.subject_id;
    const current = async () => [{ kind: 'room', id: '9001', owner }];
    assert.strictEqual(await sv.bindOwnershipSoon([{ kind: 'room', id: '9001', owner }], current, down), false, 'the failure is reported, not thrown');
    assert.strictEqual(calls, 1);
    assert.strictEqual(sv.bindOwnershipSoon([{ kind: 'room', id: '9002', owner }], current, down), null, 'the next render starts nothing while Media rests');
    assert.strictEqual(calls, 1);
    sv.resetOwnershipCache();
    const up = { fetchImpl: async () => { calls++; return { ok: true, status: 200, json: async () => ({}) }; }, authHeaders: async () => ({ Authorization: 'Bearer x' }), mediaUrl: 'http://media.test/' };
    assert.strictEqual(await sv.bindOwnershipSoon([{ kind: 'room', id: '9003', owner }], async () => { throw new Error('db down'); }, up), false, 'a failed owner read is not "no owner"');
    assert.strictEqual(calls, 1, 'and nothing was sent for it');
    sv.resetOwnershipCache();
});

t('backfillOwnership sends existing public servers, rooms, channels and standalone rooms to Media', async () => {
    const { backfillOwnership, resetOwnershipCache } = require('../server/web/server-views');
    resetOwnershipCache();
    await h.db.run("INSERT INTO rooms (slug, name, kind, visibility, owner_id, owner_subject) VALUES ('standalone-public', 'Standalone', 'community', 'public', ?, ?)", [ann.id, ann.subject_id]);
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        calls.push({ url: String(url), body: JSON.parse(init.body || '{}'), headers: init.headers || {} });
        return { ok: true, status: 200, json: async () => ({ ok: true, updated: 0, versioned: true }) };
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
        return { ok: true, status: 200, json: async () => ({ ok: true, versioned: true }) };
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
