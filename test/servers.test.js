'use strict';
/**
 * Servers (migration 0013, server/rooms/servers.js): a server starts with #general and a voice Lounge; a public one is
 * read by anyone and joined by signed-in people, a private one is a 404 to outsiders and is joined through an invite
 * (uses, expiry, revoke). One membership and one set of roles for every channel: the owner appoints admins, admins
 * appoint moderators and manage channels and invites, moderators remove and ban members, nobody acts on their own rank
 * or above; it is all logged. A channel is a room: messages over REST and the socket, unread counts, the voice
 * channel's call roles; the rooms API refuses room-level joins and roles there, and rooms lists leave channels out.
 * The site: the directory, a server's page, settings by rank, an invite page, /r/<channel> going to its server.
 * Deleting an account removes its memberships; a server it owned stays without an owner while anyone is in it.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const contracts = require('openvibe-contracts');
const { ids } = contracts;
const { boot, suite } = require('./helpers');

const t = suite('servers');
let h, ann, bob, cat, dee, eve, staff;
const api = (method, path, u, body) => h.http(method, `/api/chat/servers${path}`, { token: u && u.token, body });
const roomApi = (method, path, u, body) => h.http(method, `/api/chat/rooms${path}`, { token: u && u.token, body });
const page = async (path, u, { method = 'GET', form = null } = {}) => {
    const headers = { ...(u ? { cookie: `ov_token=${u.token}` } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) };
    const r = await fetch(`${h.base}${path}`, { method, headers, body: form ? new URLSearchParams(form).toString() : undefined, redirect: 'manual' });
    return { status: r.status, text: await r.text(), location: r.headers.get('location') };
};
const ev = (type, payload) => ({ event_id: ids.newId('event'), event_type: type, version: 1, source: 'network', actor: { type: 'user', id: payload.subject },
    timestamp: new Date().toISOString(), visibility: 'internal', subject: { type: 'user', id: payload.subject }, payload });
let general, lounge;
const MIGRATIONS = path.join(__dirname, '..', 'migrations');
const quiet = { log() {}, info() {}, warn() {}, error: (...a) => console.error(...a) };
const THREAD_ID = /^thr_[0-9A-HJKMNP-TV-Z]{26}$/;
// common.thread-reference@1 is OpenVibe.Contracts#545. Chat publishes a channel's reference only once
// the pinned openvibe-contracts carries it; until then the tests stand in for it with the same rules
// (#545's schema: id/kind/owner required, owner an entity-ref, views from the four known skins, no other keys).
const THREAD_PINNED = (() => { try { contracts.resolve('common.thread-reference@1'); return true; } catch { return false; } })();
const threadStandIn = (v) => {
    const keys = ['id', 'kind', 'owner', 'url', 'title', 'links', 'views', 'preferred_view'];
    return !!v && Object.keys(v).every((k) => keys.includes(k)) && THREAD_ID.test(v.id) && /^[a-z][a-z0-9-]{1,39}$/.test(v.kind)
        && !!v.owner && Object.keys(v.owner).every((k) => ['service', 'type', 'id', 'revision', 'label'].includes(k))
        && /^[a-z][a-z0-9-]{1,39}$/.test(v.owner.service) && /^[a-z][a-z0-9_]{1,39}$/.test(v.owner.type)
        && typeof v.owner.id === 'string' && v.owner.id.length >= 1 && v.owner.id.length <= 128
        && (v.views === undefined || (Array.isArray(v.views) && v.views.every((x) => ['channel', 'forum', 'media-grid', 'feed'].includes(x))));
};

t('boot', async () => {
    h = await boot();
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    cat = h.addUser('cat', { subject: ids.newId('user') });
    dee = h.addUser('dee', { subject: ids.newId('user') });
    eve = h.addUser('eve', { subject: ids.newId('user') });
    staff = h.addUser('staffer', { subject: ids.newId('user'), role: 'global_mod' });
    for (const u of [ann, bob, cat, dee, eve, staff]) await h.ctx.upsertUser(h.live.users.get(u.id));
});

// Put the database where main leaves it -- every migration numbered below this one, and none added after it -- and
// upgrade it. Only the files below ours are copied: a migration anyone adds later is not part of main's database.
t('migration-upgrade-thread-id: a database at main\'s last migration takes the thread id migration on upgrade', async () => {
    const os = require('os');
    const { createDb } = require('openvibe-sdk/db');
    const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
    const idOf = (f) => f.slice(0, f.indexOf('_'));
    const numbers = files.map(idOf);
    assert.deepStrictEqual(numbers.filter((n, i) => numbers.indexOf(n) !== i), [], 'no two migrations share a number (two stop the boot)');
    const mine = files.filter((f) => /^\d{4,}_room_thread_id\.sql$/.test(f));
    assert.strictEqual(mine.length, 1, 'one room_thread_id migration');
    const id = idOf(mine[0]);
    const below = files.filter((f) => idOf(f) < id);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-channel-thread-id-'));
    const dirOf = (name, list) => {
        const dir = path.join(tmp, name);
        fs.mkdirSync(dir);
        for (const f of list) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(dir, f));
        return dir;
    };
    const mainDir = dirOf('main', below);
    const upgradeDir = dirOf('upgrade', [...below, mine[0]]);
    const d = createDb({ pglite: path.join(tmp, 'db'), service: 'chat-channel-thread-id-upgrade', log: quiet });
    try {
        await d.migrate({ dir: mainDir, windowDays: 0, log: quiet });
        const out = await d.migrate({ dir: upgradeDir, windowDays: 0, log: quiet });
        assert.deepStrictEqual(out.applied.map((m) => `${m.id}_${m.name}`), [`${id}_room_thread_id`], 'the upgrade applies exactly the thread id migration');
        const col = await d.many("SELECT collation_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'rooms' AND column_name = 'thread_id'");
        assert.deepStrictEqual(col.map((c) => c.collation_name), ['C'], 'rooms.thread_id is there, byte-ordered');
        const idx = await d.many("SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'idx_rooms_thread_id'");
        assert.strictEqual(idx.length, 1);
        assert.match(idx[0].indexdef, /UNIQUE INDEX .* \(thread_id\) WHERE \(thread_id IS NOT NULL\)/);
        assert.deepStrictEqual((await d.migrate({ dir: upgradeDir, windowDays: 0, log: quiet })).applied, [], 'a second boot applies nothing');
    } finally {
        await d.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

t('create: #general and a voice Lounge, the owner, and the rules on names', async () => {
    const r = await api('POST', '/', ann, { name: 'Saturday Raiders', description: 'Raids on Saturdays' });
    assert.strictEqual(r.status, 201, r.text);
    assert.deepStrictEqual([r.body.server.slug, r.body.server.role, r.body.server.members], ['saturday-raiders', 'owner', 1]);
    assert.strictEqual((await api('POST', '/', bob, { name: 'Saturday Raiders' })).status, 409);
    assert.strictEqual((await api('POST', '/', bob, { name: 'x' })).status, 422);
    assert.strictEqual((await api('POST', '/', bob, { name: 'Settings', slug: 'settings' })).status, 422, 'reserved');
    assert.strictEqual((await api('POST', '/', null, { name: 'Anon' })).status, 401);
    const s = (await api('GET', '/saturday-raiders', ann)).body;
    assert.deepStrictEqual(s.channels.map((c) => [c.slug, c.kind]), [['general', 'text'], ['lounge', 'voice']]);
    general = s.channels[0].room; lounge = s.channels[1].room;
    assert.match(general, /^ch[a-z2-9]{12}$/);
    assert.deepStrictEqual(s.can, { read: true, member: true, moderate: true, manage: true, owner: true });
    assert.ok(!(await roomApi('GET', '/', ann)).body.public.some((x) => x.slug === general), 'channels are not in the rooms list');
});

t('a public server: anyone reads, signed-in people join and write; unread counts; the rooms API defers to the server', async () => {
    assert.strictEqual((await api('GET', '/saturday-raiders', null)).status, 200);
    assert.strictEqual((await roomApi('GET', `/${general}/messages`, null)).status, 200, 'its channels read signed out');
    let r = await roomApi('POST', `/${general}/messages`, bob, { message: 'hi' });
    assert.deepStrictEqual([r.status, r.body.code], [403, 'rooms.join_first']);
    assert.deepStrictEqual([(await roomApi('POST', `/${general}/join`, bob)).status, (await roomApi('POST', `/${general}/join`, bob)).body.code], [409, 'rooms.server_channel']);
    assert.strictEqual((await api('POST', '/saturday-raiders/join', bob)).body.role, 'member');
    assert.strictEqual((await roomApi('POST', `/${general}/messages`, bob, { message: 'hello raiders' })).status, 201);
    assert.strictEqual((await roomApi('POST', `/${general}/messages`, bob, { message: 'anyone on tonight?' })).status, 201);
    let mine = (await api('GET', '/', ann)).body.mine;
    assert.strictEqual(mine.find((x) => x.slug === 'saturday-raiders').unread, 2);
    assert.strictEqual((await api('GET', '/saturday-raiders', ann)).body.channels[0].unread, 2);
    await roomApi('POST', `/${general}/read`, ann, {});
    mine = (await api('GET', '/', ann)).body.mine;
    assert.strictEqual(mine.find((x) => x.slug === 'saturday-raiders').unread, 0);
    assert.strictEqual((await api('GET', '/', null)).body.public.find((x) => x.slug === 'saturday-raiders').members, 2);
    r = await roomApi('GET', `/${general}/members`, ann);
    assert.deepStrictEqual(r.body.members.map((m) => [m.username, m.role]), [['ann', 'owner'], ['bob', 'member']], 'a channel\'s people are the server\'s');
    assert.strictEqual((await roomApi('POST', `/${general}/members`, ann, { username: 'cat', role: 'member' })).body.code, 'rooms.server_channel');
});

t('the socket: a member joins a channel like a room and gets its messages live', async () => {
    const annWs = await h.ws({ token: ann.token }); annWs.sendJson({ type: 'join_room', room: general });
    assert.strictEqual((await annWs.next((m) => m.type === 'room_joined')).role, 'owner');
    const bobWs = await h.ws({ token: bob.token }); bobWs.sendJson({ type: 'join_room', room: general });
    assert.strictEqual((await bobWs.next((m) => m.type === 'room_joined')).role, 'member');
    bobWs.sendJson({ type: 'room_message', message: 'live in #general' });
    const got = await annWs.next((m) => m.type === 'room_message' && m.message.message === 'live in #general');
    assert.strictEqual(got.room, general);
    annWs.close(); bobWs.close();
});

t('roles: the owner appoints admins, admins appoint mods, mods remove and ban members, never upward; logged', async () => {
    for (const u of [cat, dee, eve]) await api('POST', '/saturday-raiders/join', u);
    assert.strictEqual((await api('POST', '/saturday-raiders/members', bob, { username: 'cat', role: 'mod' })).status, 403, 'a member manages nobody');
    assert.strictEqual((await api('POST', '/saturday-raiders/members', ann, { username: 'bob', role: 'admin' })).body.role, 'admin');
    assert.strictEqual((await api('POST', '/saturday-raiders/members', bob, { username: 'cat', role: 'admin' })).status, 403, 'only the owner appoints admins');
    assert.strictEqual((await api('POST', '/saturday-raiders/members', bob, { username: 'cat', role: 'mod' })).body.role, 'mod');
    assert.strictEqual((await api('POST', '/saturday-raiders/members', cat, { username: 'dee', role: 'mod' })).status, 403, 'mods do not appoint mods');
    assert.strictEqual((await api('POST', '/saturday-raiders/members', cat, { username: 'bob', role: 'none' })).status, 403, 'a mod cannot remove an admin');
    assert.strictEqual((await api('POST', '/saturday-raiders/members', bob, { username: 'ann', role: 'member' })).status, 403, 'nobody changes the owner');
    assert.strictEqual((await api('POST', '/saturday-raiders/members', cat, { username: 'dee', role: 'none' })).body.role, null, 'a mod removes a member');
    assert.strictEqual((await api('POST', '/saturday-raiders/members', cat, { username: 'eve', role: 'blocked' })).body.role, 'blocked');
    assert.deepStrictEqual([(await api('POST', '/saturday-raiders/join', eve)).status, (await api('POST', '/saturday-raiders/join', eve)).body.code], [403, 'servers.blocked']);
    assert.strictEqual((await roomApi('GET', `/${general}/messages`, eve)).status, 404, 'banned: not even reading');
    const lounges = (await roomApi('GET', `/${lounge}`, cat)).body.can;
    assert.ok(lounges.talk && lounges.moderate, 'a mod talks and moderates in voice');
    assert.ok((await roomApi('GET', `/${lounge}`, bob)).body.can.manage, 'an admin manages the channels');
    const log = await require('../server/db/database').all("SELECT action_type FROM moderation_actions WHERE scope_type = 'server' ORDER BY id");
    assert.deepStrictEqual(log.map((x) => x.action_type), ['server_role_admin', 'server_role_mod', 'server_kick', 'server_ban']);
    assert.strictEqual((await api('GET', '/saturday-raiders/members', bob)).body.members.some((m) => m.role === 'blocked'), true, 'moderators see bans');
    assert.strictEqual((await api('GET', '/saturday-raiders/members', null)).body.members.some((m) => m.role === 'blocked'), false);
});

t('channels: admins add, rename, move and delete them; a server keeps one text channel; voice follows the join role', async () => {
    assert.strictEqual((await api('POST', '/saturday-raiders/channels', cat, { name: 'mods only' })).status, 403, 'mods do not add channels');
    const settings = require('../server/settings');
    const previous = settings.current();
    settings.activate({ value: (key, _env, fallback) => ['forum_channels_enabled', 'stage_channels_enabled'].includes(key) ? false : fallback });
    try {
        assert.strictEqual((await api('POST', '/saturday-raiders/channels', bob, { name: 'Ideas', kind: 'forum', community_space: 'ideas' })).body.code, 'servers.forum_disabled', 'the owner can turn forum channels off');
        assert.strictEqual((await api('POST', '/saturday-raiders/channels', bob, { name: 'Town hall', kind: 'stage' })).body.code, 'servers.stage_disabled', 'the owner can turn stage channels off');
    } finally { settings.activate(previous); }
    const servers = require('../server/rooms/servers');
    const d = require('../server/db/database');
    let r = await api('POST', '/saturday-raiders/channels', bob, { name: 'Announcements', topic: 'News' });
    // The id is minted and kept at creation whatever the pin...
    assert.match((await d.get('SELECT thread_id FROM rooms WHERE slug = ?', [r.body.channel.room])).thread_id, THREAD_ID, 'a text channel is minted its shared thread id');
    // ...but the reference is published only under a pinned common.thread-reference@1 (Contracts#545), and only valid.
    if (THREAD_PINNED) assert.ok(contracts.validate('common.thread-reference@1', r.body.channel.thread).valid, 'under the pinned contract the reference validates');
    else assert.strictEqual(r.body.channel.thread, null, 'before Contracts#545 is released and pinned, no channel publishes a thread reference');
    servers._setThreadContract(() => false);
    assert.strictEqual((await api('GET', '/saturday-raiders', ann)).body.channels.find((c) => c.slug === 'announcements').thread, null, 'a reference the contract refuses is never published');
    servers._setThreadContract(THREAD_PINNED ? undefined : threadStandIn);
    try {
        r = { status: r.status, body: { channel: (await api('GET', '/saturday-raiders', ann)).body.channels.find((c) => c.slug === 'announcements') } };
        assert.match(r.body.channel.thread.id, THREAD_ID, 'a text channel names its shared thread (common.thread-reference@1)');
        assert.deepStrictEqual(r.body.channel.thread.owner, { service: 'chat', type: 'channel', id: r.body.channel.room }, 'the owner id is the immutable room slug, not the per-server channel slug');
        assert.deepStrictEqual(r.body.channel.thread.views, ['channel']);
        const annThread = r.body.channel.thread.id, annOwner = r.body.channel.thread.owner.id;
        // Two servers both have a 'general': their thread owners must not collide.
        const satGeneral = (await api('GET', '/saturday-raiders', ann)).body.channels.find((c) => c.slug === 'general');
        await api('POST', '/', ann, { name: 'Sunday Racers', visibility: 'private' });
        const sunGeneral = (await api('GET', '/sunday-racers', ann)).body.channels.find((c) => c.slug === 'general');
        assert.strictEqual(sunGeneral.thread.owner.id, sunGeneral.room);
        assert.notStrictEqual(sunGeneral.thread.owner.id, satGeneral.thread.owner.id, "two servers' general channels never share an owner id");
        assert.notStrictEqual(sunGeneral.thread.id, satGeneral.thread.id);
        // A forum channel's linked Community space holds independent topics: never claim a forum view.
        const forumRef = require('../server/rooms/servers').publicChannel({ channel_slug: 'ideas', slug: 'chzzzzzzzzzzzz', name: 'Ideas', kind: 'text', thread_id: 'thr_0123456789ABCDEFGHJKMNPQRS', forum_space: 'ideas', position: 0, message_count: 0 });
        assert.deepStrictEqual(forumRef.thread.views, ['channel'], 'a linked space with its own topics is never a view of this conversation');
        assert.strictEqual(forumRef.thread.owner.id, 'chzzzzzzzzzzzz');
        assert.deepStrictEqual([r.status, r.body.channel.slug, r.body.channel.kind], [201, 'announcements', 'text']);
        r = await api('POST', '/saturday-raiders/channels', bob, { name: 'Settings', kind: 'voice' });
        assert.strictEqual(r.body.channel.thread, null, 'a voice channel carries no thread');
        assert.strictEqual(r.body.channel.slug, 'settings-voice', 'a channel never takes a page\'s address');
        await api('PATCH', '/saturday-raiders/channels/announcements', bob, { move: 'up' });
        assert.deepStrictEqual((await api('GET', '/saturday-raiders', bob)).body.channels.filter((c) => c.kind === 'text').map((c) => c.slug), ['announcements', 'general']);
        r = await api('PATCH', '/saturday-raiders/channels/lounge', bob, { join_role: 'participant' });
        assert.strictEqual(r.body.channel.join_role, 'participant');
        assert.strictEqual((await roomApi('GET', `/${lounge}`, cat)).body.can.talk, true, 'mods still talk');
        const dee2 = (await api('POST', '/saturday-raiders/join', dee)).body.role;
        assert.strictEqual(dee2, 'member');
        assert.strictEqual((await roomApi('GET', `/${lounge}`, dee)).body.can.talk, false, 'members listen in a participant channel');
        assert.strictEqual((await api('DELETE', '/saturday-raiders/channels/announcements', bob)).status, 204);
        r = await api('POST', '/saturday-raiders/channels', bob, { name: 'Announcements', topic: 'News again' });
        assert.strictEqual(r.body.channel.slug, 'announcements', 'the recreated channel reuses the archived slug');
        assert.notStrictEqual(r.body.channel.thread.id, annThread, 'but carries a fresh thread id');
        assert.notStrictEqual(r.body.channel.thread.owner.id, annOwner, 'and a fresh owner id -- the archived channel keeps its own identity');
        assert.strictEqual((await api('DELETE', '/saturday-raiders/channels/announcements', bob)).status, 204, 'cleanup: the recreated channel goes too, so general is the last text channel again');
    } finally { servers._setThreadContract(undefined); }
    assert.deepStrictEqual([(await api('DELETE', '/saturday-raiders/channels/general', bob)).status, (await api('DELETE', '/saturday-raiders/channels/general', bob)).body.code], [409, 'servers.last_channel']);
    assert.strictEqual((await roomApi('PATCH', `/${general}`, ann, { visibility: 'private' })).body.code, 'rooms.server_channel', 'a channel is as public as its server');
});

t('stage channels reuse call rooms, hands and moderator invitations change who can talk', async () => {
    const settings = require('../server/settings');
    const previous = settings.current();
    settings.activate({ value: (key, _env, fallback) => key === 'stage_channels_enabled' ? true : fallback });
    try {
        const made = await api('POST', '/saturday-raiders/channels', bob, { name: 'Town hall', kind: 'stage', topic: 'Updates' });
        assert.deepStrictEqual([made.status, made.body.channel.kind], [201, 'stage']);
        const path = `/saturday-raiders/${made.body.channel.slug}/stage`;
        assert.strictEqual((await api('POST', `${path}/start`, bob, { topic: 'Weekly news' })).body.stage.topic, 'Weekly news');
        assert.strictEqual((await roomApi('GET', `/${made.body.channel.room}`, dee)).body.can.talk, false, 'audience starts muted');
        const hand = await api('POST', `${path}/hand`, dee);
        assert.strictEqual(hand.body.stage?.raised_hands?.[0]?.user_id, dee.id, `${hand.status} ${hand.text}`);
        assert.strictEqual((await api('POST', `${path}/invite`, bob, { user_id: dee.id })).body.stage.speakers[0].user_id, dee.id);
        assert.strictEqual((await roomApi('GET', `/${made.body.channel.room}`, dee)).body.can.talk, true, 'invited speaker can talk');
        assert.strictEqual((await api('POST', `${path}/move-back`, bob, { user_id: dee.id })).status, 200);
        assert.strictEqual((await roomApi('GET', `/${made.body.channel.room}`, dee)).body.can.talk, false, 'moving a speaker back mutes them');
        assert.strictEqual((await api('POST', `${path}/end`, bob)).body.stage.ended_at != null, true);
    } finally { settings.activate(previous); }
});

t('private servers: invisible to outsiders, joined through an invite with uses and expiry, revocable', async () => {
    const r = await api('POST', '/', ann, { name: 'Ann and Bob', visibility: 'private' });
    assert.strictEqual(r.status, 201);
    const room = (await api('GET', '/ann-and-bob', ann)).body.channels[0].room;
    assert.strictEqual((await api('GET', '/ann-and-bob', bob)).status, 404);
    assert.strictEqual((await api('POST', '/ann-and-bob/join', bob)).status, 404, 'as missing as a server that does not exist');
    assert.strictEqual((await roomApi('GET', `/${room}/messages`, bob)).status, 404);
    assert.ok(!(await api('GET', '/', bob)).body.public.some((x) => x.slug === 'ann-and-bob'), 'not listed');
    const inv = await api('POST', '/ann-and-bob/invites', ann, { max_uses: 1, expires_hours: 24 });
    assert.strictEqual(inv.status, 201, inv.text);
    assert.match(inv.body.url, /\/join\/[a-z2-9]{10}$/);
    const code = inv.body.invite.code;
    assert.strictEqual((await api('GET', `/invites/${code}`, null)).body.server.name, 'Ann and Bob', 'the code shows what it opens');
    assert.strictEqual((await api('POST', '/ann-and-bob/join', bob, { invite: code })).body.role, 'member');
    assert.strictEqual((await roomApi('POST', `/${room}/messages`, bob, { message: 'thanks for the invite' })).status, 201);
    const used = await api('POST', '/ann-and-bob/join', cat, { invite: code });
    assert.deepStrictEqual([used.status, used.body.code], [410, 'servers.invite_invalid'], 'used up (the code already told cat the server exists)');
    assert.strictEqual((await api('GET', `/invites/${code}`, null)).status, 404);
    const again = (await api('POST', '/ann-and-bob/invites', ann, {})).body.invite.code;
    assert.strictEqual((await api('POST', '/ann-and-bob/invites', bob, {})).status, 403, 'members do not invite to a private server');
    assert.strictEqual((await api('DELETE', `/ann-and-bob/invites/${again}`, ann)).status, 204);
    assert.strictEqual((await api('POST', '/ann-and-bob/join', cat, { invite: again })).status, 410, 'revoked');
    assert.strictEqual((await api('GET', '/ann-and-bob', cat)).status, 404, 'still not there for cat');
    assert.strictEqual((await api('GET', '/ann-and-bob', staff)).status, 200, 'chat staff can look in');
});

t('going private: the channels follow and outsiders lose them; deleting the server takes everything', async () => {
    assert.strictEqual((await api('PATCH', '/saturday-raiders', bob, { visibility: 'private' })).body.server.visibility, 'private');
    assert.strictEqual((await require('../server/db/database').get('SELECT visibility FROM rooms WHERE slug = ?', [general])).visibility, 'private');
    assert.strictEqual((await roomApi('GET', `/${general}/messages`, null)).status, 404);
    assert.strictEqual((await roomApi('GET', `/${general}/messages`, dee)).status, 200, 'members still read');
    await api('PATCH', '/saturday-raiders', bob, { visibility: 'public' });
    const tmp = (await api('POST', '/', bob, { name: 'Short Lived' })).body.server;
    assert.strictEqual((await api('DELETE', `/${tmp.slug}`, ann)).status, 403, 'only its owner deletes a server');
    assert.strictEqual((await api('DELETE', `/${tmp.slug}`, bob)).status, 204);
    assert.strictEqual((await api('GET', `/${tmp.slug}`, bob)).status, 404);
});

t('the site: directory, a server page, settings by rank, an invite page, /r/<channel> goes to its server', async () => {
    let r = await page('/servers', null);
    assert.strictEqual(r.status, 200);
    assert.match(r.text, /Saturday Raiders/);
    assert.doesNotMatch(r.text, /Ann and Bob/, 'private servers are not listed');
    // 12-08 walk: a guest on a member's private server got "No such server" and no way in. The words cover both cases
    // (never confirming a private server exists) and a guest is offered the sign-in.
    const hidden = await page('/s/ann-and-bob', null);
    const missing = await page('/s/no-server-here', null);
    assert.strictEqual(hidden.status, 404);
    assert.match(hidden.text, /It is private, or it does not exist\. <a href="\/auth\/login\?next=%2Fs%2Fann-and-bob">Sign in<\/a> if you are a member\./);
    const said = (r) => (/<h1>Server not found<\/h1>[\s\S]*?All servers<\/a><\/p>/.exec(r.text) || [''])[0];
    assert.ok(said(hidden));
    assert.strictEqual(said(hidden).replace(/ann-and-bob/g, 'X'), said(missing).replace(/no-server-here/g, 'X'), 'private and missing read the same');
    assert.doesNotMatch((await page('/s/ann-and-bob', dee)).text.replace(/<footer\b[\s\S]*<\/footer>/, ''), /Sign in/, 'a signed-in outsider is not offered a sign-in (the footer\'s own line is its script\'s)');
    assert.doesNotMatch((await page('/s/ann-and-bob?q=echo-me-not', null)).text, /echo-me-not/, 'the query never comes back in the page');
    r = await page('/s/saturday-raiders', dee);
    assert.strictEqual(r.status, 200);
    assert.match(r.text, /class="oc-app"/, 'the app shell');
    assert.match(r.text, /aria-label="Chat destinations"/);
    assert.match(r.text, /<span class="oc-rail-label">Home<\/span>/);
    assert.match(r.text, /<span class="oc-rail-label">Vibe<\/span>/);
    assert.match(r.text, /class="oc-col oc-col-members"/, 'the members column');
    assert.match(r.text, /aria-current="page"[^>]*>.*general/s);
    assert.match(r.text, /Voice channels/);
    assert.match(r.text, /<h3 class="oc-side-group">Owner/);
    assert.match(r.text, /class="oc-you"/, 'the you-bar');
    assert.match(r.text, /id="oc-compose"/, 'a member writes');
    assert.doesNotMatch(r.text, /Server settings/, 'a member sees no settings');
    r = await page('/s/saturday-raiders/lounge', null);
    assert.match(r.text, /<section class="oc-call"/, 'a voice channel shows its call (here: calls are off in tests)');
    assert.match(r.text, /Sign in with OpenVibe/);
    r = await page(`/r/${general}`, dee);
    assert.deepStrictEqual([r.status, r.location], [302, '/s/saturday-raiders/general']);
    r = await page('/s/saturday-raiders/settings', ann);
    assert.match(r.text, /<h2>Channels<\/h2>/);
    assert.match(r.text, /id="oc-invites"/);
    assert.match(r.text, /Delete the server/);
    r = await page('/s/saturday-raiders/settings', cat);
    assert.doesNotMatch(r.text, /<h2>Channels<\/h2>/, 'a mod sees members and invites, not channels');
    assert.match(r.text, /<h2>Members/);
    assert.strictEqual((await page('/s/saturday-raiders/settings', dee)).status, 303, 'a member is sent back');
    r = await page('/s/saturday-raiders/general', dee, { method: 'POST', form: { message: 'from the form' } });
    assert.strictEqual(r.status, 303);
    assert.match((await page('/s/saturday-raiders/general', dee)).text, /from the form/);
    r = await page('/servers/new', cat, { method: 'POST', form: { name: 'Book Club', private: '1' } });
    assert.strictEqual(r.status, 303);
    assert.match(r.location, /^\/s\/book-club\?invite=[a-z0-9]+$/, 'a new server ends with its invite link');
    const newCode = new URL(r.location, 'http://x').searchParams.get('invite');
    assert.match((await page(`/s/book-club?invite=${newCode}`, cat)).text, /Your invite link/);
    const code = (await api('POST', '/book-club/invites', cat, {})).body.invite.code;
    r = await page(`/join/${code}`, dee);
    assert.match(r.text, /You are invited to/);
    assert.match(r.text, /Book Club/);
    r = await page(`/join/${code}`, dee, { method: 'POST', form: {} });
    assert.deepStrictEqual([r.status, r.location], [303, '/s/book-club']);
    assert.strictEqual((await page('/join/nosuchcode', dee)).status, 404);
    assert.match((await page('/sitemap.xml', null)).text, /\/s\/saturday-raiders/);
    assert.doesNotMatch((await page('/sitemap.xml', null)).text, /book-club/);
});

t('account deletion: memberships go; an owned server stays without an owner while people are in it', async () => {
    const accountData = require('../server/chat/account-data');
    const d = require('../server/db/database');
    const sent = [];
    const send = async (p, body) => { sent.push({ path: p, body }); return { ok: true, status: 200 }; };
    const solo = (await api('POST', '/', ann, { name: 'Just Ann' })).body.server;
    const del = ev('network.account.deleted', { deletion_id: `del_${ids.ulid()}`, subject: ann.subject_id, aliases: [], requested_at: new Date().toISOString(), deleted_at: new Date().toISOString() });
    assert.strictEqual(await accountData.apply(del, { send }), 'erased');
    const raiders = await d.get("SELECT owner_subject, archived_at FROM chat_servers WHERE slug = 'saturday-raiders'");
    assert.deepStrictEqual([raiders.owner_subject, raiders.archived_at], [null, null], 'the server stays for its people');
    assert.strictEqual(await d.get('SELECT 1 FROM chat_servers WHERE id = ?', [solo.id]), undefined, 'a server with nobody else goes');
    assert.strictEqual((await d.all('SELECT * FROM chat_server_members WHERE user_id = ?', [ann.id])).length, 0);
    assert.ok(sent[0].body.erased.servers >= 1 && sent[0].body.retained.servers_without_owner >= 1, JSON.stringify(sent[0].body));
});

t('the official server: only chat staff take /s/openvibe; it is marked official and listed first', async () => {
    assert.strictEqual((await api('POST', '/', bob, { name: 'OpenVibe', slug: 'openvibe' })).status, 422, 'a member cannot take the official address');
    const r = await api('POST', '/', staff, { name: 'OpenVibe', slug: 'openvibe', description: 'OpenVibe\'s own server: help, feedback and what is new' });
    assert.strictEqual(r.status, 201, r.text);
    assert.strictEqual(r.body.server.official, true);
    const list = (await api('GET', '/', null)).body.public;
    assert.strictEqual(list[0].slug, 'openvibe', 'listed first, whatever its size');
    assert.ok(list.slice(1).every((x) => x.official === false), 'no other server is official');
    assert.strictEqual((await api('POST', '/', staff, { name: 'Explore', slug: 'explore' })).status, 422, 'the other reserved words stay reserved, even for staff');
    const explore = (await page('/servers', null)).text;
    assert.match(explore, /<h3>OpenVibe <span class="oc-badge oc-badge-official">official<\/span>/, 'Explore shows the official server as a card');
    assert.match(explore, /class="oc-chips"/, 'the categories');
    assert.match(explore, /Gaming/, 'a category chip');
    assert.match(explore, /Start a server/, 'the card that starts one');
    assert.doesNotMatch(explore, /No other public server yet\./, 'that line is never shown');
    const official = (await page('/s/openvibe', null)).text;
    assert.match(official, /oc-side-name">OpenVibe<\/h1><span class="oc-badge oc-badge-official">official<\/span>/);
    const canonical = (/<link rel="canonical" href="([^"]*)"/.exec(official) || [])[1] || '';
    assert.match(canonical, /\/s\/openvibe$/, 'canonical is the URL served and listed in the sitemap, not the default channel');
    assert.ok(!canonical.includes('/s/openvibe/general'), 'no canonical to the channel the server happens to default to');
});

t.run(async () => { if (h && h.close) await h.close(); });
