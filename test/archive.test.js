'use strict';
// Plan-public-chat piece 1: every archive page/search/message/person surface reads this one module, and only public
// chat as it was shown can come back. Removed, filtered, expired, opted-out and private rows stay out in SQL.
const assert = require('assert');
const { boot, suite } = require('./helpers');
const archive = require('../server/archive');
const t = suite('chat archive');
let h, alice, bob, channelId, streamId, serverPub, serverPrivate, roomPublic, roomPrivate, roomSystem, roomStandalone;
const ids = {};
const base = Date.parse('2026-12-17T10:00:00Z');
const ts = (sec) => new Date(base + sec * 1000).toISOString().slice(0, 19).replace('T', ' ');

t('boot', async () => {
    h = await boot();
    alice = h.addUser('archive-alice', { role: 'streamer' });
    bob = h.addUser('archive-bob');
    channelId = h.addChannel(alice.id);
    streamId = h.addStream(alice.id, channelId);
    await h.ctx.sync();
    await h.db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (?,?,?,?) ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username, display_name = EXCLUDED.display_name, subject_id = EXCLUDED.subject_id', [alice.id, alice.username, 'Alice', 'usr_ALICE']);
    await h.db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (?,?,?,?) ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username, display_name = EXCLUDED.display_name, subject_id = EXCLUDED.subject_id', [bob.id, bob.username, 'Bob', 'usr_BOB']);

    const add = async (key, cols) => {
        const c = { message_type: 'chat', is_deleted: 0, is_filtered: 0, timestamp: ts(0), ...cols };
        const keys = Object.keys(c);
        const r = await h.db.run(`INSERT INTO chat_messages (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, keys.map((k) => c[k]));
        ids[key] = Number(r.lastInsertRowid);
    };
    // Global public chat
    await add('global-visible', { is_global: 1, user_id: alice.id, username: alice.username, subject_id: 'usr_ALICE', message: 'global visible zebra', timestamp: ts(10) });
    await add('global-deleted', { is_global: 1, user_id: alice.id, username: alice.username, message: 'global deleted secret', is_deleted: 1, timestamp: ts(11) });
    await add('global-filtered', { is_global: 1, user_id: alice.id, username: alice.username, message: 'global filtered secret', is_filtered: 1, timestamp: ts(11) });
    await add('global-expired', { is_global: 1, user_id: alice.id, username: alice.username, message: 'global expired secret', auto_delete_at: ts(-60), timestamp: ts(11) });
    await add('global-optout', { is_global: 1, user_id: bob.id, username: bob.username, subject_id: 'usr_OPT', message: 'optout secret message', timestamp: ts(12) });
    await add('global-guest', { is_global: 1, user_id: null, anon_id: 'anon12345', username: 'anon12345', message: 'guest hello', timestamp: ts(13) });
    await add('global-relay', { is_global: 1, user_id: null, username: '[Twitch] Keep', source_platform: 'twitch', message: 'relay hello', timestamp: ts(14) });
    await add('global-deleted-account', { is_global: 1, user_id: 999999, username: 'oldname', message: 'deleted account hello', timestamp: ts(15) });

    // Channel public chat
    const ch = { channel_user_id: alice.id, stream_id: streamId };
    await add('channel-visible', { ...ch, user_id: alice.id, username: alice.username, message: 'channel visible alpha', timestamp: ts(20) });
    await add('channel-deleted', { ...ch, user_id: alice.id, username: alice.username, message: 'channel deleted secret', is_deleted: 1, timestamp: ts(21) });
    await add('channel-filtered', { ...ch, user_id: alice.id, username: alice.username, message: 'channel filtered secret', is_filtered: 1, timestamp: ts(21) });
    await add('channel-expired', { ...ch, user_id: alice.id, username: alice.username, message: 'channel expired secret', auto_delete_at: ts(-60), timestamp: ts(21) });
    await add('channel-optout', { ...ch, user_id: bob.id, username: bob.username, subject_id: 'usr_OPT', message: 'channel optout secret', timestamp: ts(22) });
    await add('channel-hidden', { ...ch, user_id: null, username: '[Twitch] Ghost', source_platform: 'twitch', message: 'channel hidden relay', timestamp: ts(23) });
    await h.db.run("INSERT INTO hidden_relay_users (channel_id, platform, external_username, action, created_by) VALUES (?, 'twitch', 'Ghost', 'hide', ?)", [channelId, alice.id]);

    // Public rooms and public servers
    const s1 = await h.db.run("INSERT INTO chat_servers (slug, name, visibility, owner_id) VALUES ('archive-pub', 'Archive Pub', 'public', ?) RETURNING id", [alice.id]);
    serverPub = Number(s1.lastInsertRowid);
    const s2 = await h.db.run("INSERT INTO chat_servers (slug, name, visibility, owner_id) VALUES ('archive-private', 'Archive Private', 'private', ?) RETURNING id", [alice.id]);
    serverPrivate = Number(s2.lastInsertRowid);
    const mkRoom = async (slug, name, kind, visibility, serverId, channelSlug) => {
        const r = await h.db.run('INSERT INTO rooms (slug, name, kind, visibility, owner_id, server_id, channel_slug) VALUES (?,?,?,?,?,?,?) RETURNING id',
            [slug, name, kind, visibility, alice.id, serverId, channelSlug]);
        return Number(r.lastInsertRowid);
    };
    roomPublic = await mkRoom('archive-lobby', 'Lobby', 'community', 'public', serverPub, 'general');
    roomPrivate = await mkRoom('archive-secret-room', 'Secret room', 'community', 'private', serverPub, null);
    roomSystem = await mkRoom('archive-system', 'System notifications', 'system', 'public', serverPub, null);
    roomStandalone = await mkRoom('archive-townsquare', 'Town square', 'community', 'public', null, null);

    const roomMsg = async (key, room, user, text, extra = {}) => {
        const c = { room_id: room, user_id: user.id, message: text, created_at: ts(0), is_deleted: 0, ...extra };
        const keys = Object.keys(c);
        const r = await h.db.run(`INSERT INTO room_messages (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, keys.map((k) => c[k]));
        ids[key] = Number(r.lastInsertRowid);
    };
    await roomMsg('room-public', roomPublic, alice, 'room public bravo', { created_at: ts(30) });
    await roomMsg('room-deleted', roomPublic, alice, 'room deleted secret', { created_at: ts(31), is_deleted: 1 });
    await roomMsg('room-optout', roomPublic, bob, 'room optout secret', { created_at: ts(32), subject_id: 'usr_OPT' });
    const privRoom = await mkRoom('archive-staff', 'Staff room', 'community', 'public', serverPrivate, 'staff');
    await roomMsg('room-private-server', privRoom, alice, 'private server secret', { created_at: ts(33) });
    await roomMsg('room-private', roomPrivate, alice, 'private room secret', { created_at: ts(34) });
    await roomMsg('room-system', roomSystem, alice, 'system room secret', { created_at: ts(35) });
    await roomMsg('room-standalone', roomStandalone, alice, 'standalone room charlie', { created_at: ts(36) });
});

t('global chat excludes deleted, filtered, expired and hidden-but-not-yet-opted-out rows', async () => {
    const out = await archive.messages({ scope: 'global', limit: 100 });
    const texts = out.messages.map((m) => m.message);
    assert.deepStrictEqual(new Set(texts), new Set(['global visible zebra', 'optout secret message', 'guest hello', 'relay hello', 'deleted account hello']));
    for (const gone of ['global deleted secret', 'global filtered secret', 'global expired secret']) assert.ok(!texts.includes(gone), gone);
    assert.ok(!JSON.stringify(out).includes('anon12345'), 'guest anon id never leaves');
    assert.ok(!JSON.stringify(out).includes('"user_id"') && !JSON.stringify(out).includes('"anon_id"'), 'no internal user/anon ids in payload');
    const byText = Object.fromEntries(out.messages.map((m) => [m.message, m]));
    assert.deepStrictEqual(byText['guest hello'].author, { name: 'anon', username: null, subject: null, guest: true, relayed: false, platform: null });
    assert.strictEqual(byText['relay hello'].author.name, 'Keep');
    assert.strictEqual(byText['relay hello'].author.platform, 'twitch');
    assert.strictEqual(byText['relay hello'].author.relayed, true);
    assert.strictEqual(byText['deleted account hello'].author.name, 'deleted account');
    assert.strictEqual(byText['global visible zebra'].author.name, 'Alice');
    assert.strictEqual(byText['global visible zebra'].author.subject, 'usr_ALICE');
    assert.strictEqual(byText['global visible zebra'].scope, 'global');
});

t('channel chat is public but drops removed rows, hidden relays and private/room stores', async () => {
    for (const channel of ['archive-alice', alice.id]) {
        const out = await archive.messages({ scope: 'channel', channel, limit: 100 });
        const texts = out.messages.map((m) => m.message);
        assert.deepStrictEqual(new Set(texts), new Set(['channel visible alpha', 'channel optout secret']));
        for (const gone of ['channel deleted secret', 'channel filtered secret', 'channel expired secret', 'channel hidden relay', 'room public bravo', 'global visible zebra']) assert.ok(!texts.includes(gone), gone);
        assert.strictEqual(out.messages.find((m) => m.message === 'channel visible alpha').channel.username, 'archive-alice');
    }
});

t('public rooms and channels of public servers are visible; private rooms, private servers and system rooms are not', async () => {
    const lobby = await archive.messages({ scope: 'room', channel: 'archive-pub/general', limit: 100 });
    assert.deepStrictEqual(new Set(lobby.messages.map((m) => m.message)), new Set(['room public bravo', 'room optout secret']));
    assert.strictEqual(lobby.messages.find((m) => m.message === 'room public bravo').room.slug, 'archive-lobby');
    assert.strictEqual(lobby.messages.find((m) => m.message === 'room public bravo').room.server, 'archive-pub');
    assert.strictEqual(lobby.messages.find((m) => m.message === 'room public bravo').room.channel, 'general');
    const bySlug = await archive.messages({ scope: 'room', room: 'archive-townsquare', limit: 100 });
    assert.deepStrictEqual(bySlug.messages.map((m) => m.message), ['standalone room charlie']);
    for (const gone of ['room deleted secret', 'room-private-server', 'room-private', 'room-system']) {
        const all = await archive.messages({ scope: 'room', room: 'archive-lobby', limit: 100 });
        assert.ok(!all.messages.some((m) => m.message === gone));
    }
    const all = await archive.messages({ scope: 'all', limit: 200 });
    const texts = all.messages.map((m) => m.message);
    for (const visible of ['global visible zebra', 'guest hello', 'channel visible alpha', 'room public bravo', 'standalone room charlie']) assert.ok(texts.includes(visible), visible);
    for (const hidden of ['global deleted secret', 'channel deleted secret', 'room deleted secret', 'private server secret', 'private room secret', 'system room secret']) assert.ok(!texts.includes(hidden), hidden);
});

t('full-text search, platform/person filters, time bounds and keyset pagination use the same public rules', async () => {
    const zebra = await archive.search({ q: 'zebra', scope: 'all', limit: 100 });
    assert.deepStrictEqual(zebra.messages.map((m) => m.message), ['global visible zebra']);
    const bravo = await archive.search({ q: 'bravo', scope: 'room', channel: 'archive-pub/general', limit: 100 });
    assert.deepStrictEqual(bravo.messages.map((m) => m.message), ['room public bravo']);
    for (const gone of ['global deleted', 'global filtered', 'channel deleted', 'channel filtered', 'private server', 'private room', 'system room']) {
        const r = await archive.search({ q: gone, scope: 'all', limit: 100 });
        assert.deepStrictEqual(r.messages, [], `${gone} is absent from search`);
    }
    const twitch = await archive.messages({ scope: 'all', platform: 'twitch', limit: 100 });
    assert.deepStrictEqual(twitch.messages.map((m) => m.message), ['relay hello'], 'hidden channel relay is removed; visible Twitch relay remains');
    const keep = await archive.messages({ scope: 'all', person: 'Keep', limit: 100 });
    assert.deepStrictEqual(keep.messages.map((m) => m.message), ['relay hello']);
    const window = await archive.messages({ scope: 'global', after: ts(12), before: ts(15), limit: 100 });
    assert.deepStrictEqual(new Set(window.messages.map((m) => m.message)), new Set(['guest hello', 'relay hello']));
    const first = await archive.messages({ scope: 'global', limit: 2 });
    assert.strictEqual(first.messages.length, 2);
    assert.strictEqual(first.has_more, true);
    assert.ok(first.next_cursor);
    const second = await archive.messages({ scope: 'global', limit: 2, cursor: first.next_cursor });
    assert.strictEqual(second.messages.length, 2);
    assert.deepStrictEqual(new Set([...first.messages, ...second.messages].map((m) => m.id)).size, 4, 'cursor pages never repeat');
});

t('message context, person lookup and message() hide non-public rows', async () => {
    const out = await archive.message('chat:' + ids['global-visible'], { context: 10 });
    assert.strictEqual(out.message.message, 'global visible zebra');
    assert.ok(out.before.length + out.after.length >= 3);
    assert.ok(!JSON.stringify(out).includes('global deleted secret'));
    assert.ok(!JSON.stringify(out).includes('global filtered secret'));
    const room = await archive.message(`room:${ids['room-public']}`, { context: 5 });
    assert.strictEqual(room.message.scope, 'room');
    assert.strictEqual(await archive.message('chat:' + ids['global-deleted']), null);
    assert.strictEqual(await archive.message(`room:${ids['room-deleted']}`), null);
    const alicePerson = await archive.person('Alice');
    assert.strictEqual(alicePerson.name, 'Alice');
    assert.strictEqual(alicePerson.guest, false);
    assert.strictEqual(alicePerson.relayed, false);
    assert.ok(alicePerson.count >= 3);
    const keep = await archive.person('Keep');
    assert.strictEqual(keep.platform, 'twitch');
    assert.strictEqual(keep.relayed, true);
    const guest = await archive.person('anon');
    assert.strictEqual(guest.guest, true);
    assert.strictEqual(await archive.person('nobody-here'), null);
});

t('opt-out hides every surface and can be lifted; deleted rows disappear at once', async () => {
    await archive.setOptOut('usr_OPT', true);
    assert.ok(!(await archive.messages({ scope: 'global', limit: 100 })).messages.some((m) => m.message.includes('optout')));
    assert.ok(!(await archive.messages({ scope: 'channel', channel: alice.username, limit: 100 })).messages.some((m) => m.message.includes('optout')));
    assert.ok(!(await archive.messages({ scope: 'room', room: 'archive-lobby', limit: 100 })).messages.some((m) => m.message.includes('optout')));
    assert.deepStrictEqual((await archive.search({ q: 'optout', scope: 'all', limit: 100 })).messages, []);
    assert.strictEqual(await archive.message('chat:' + ids['global-optout']), null);
    assert.strictEqual(await archive.person('Bob'), null);
    await archive.setOptOut('usr_OPT', false);
    assert.ok((await archive.messages({ scope: 'global', limit: 100 })).messages.some((m) => m.message === 'optout secret message'));

    await h.db.run('UPDATE chat_messages SET is_deleted = 1 WHERE id = ?', [ids['global-visible']]);
    assert.strictEqual(await archive.message('chat:' + ids['global-visible']), null);
    assert.ok(!(await archive.search({ q: 'zebra', scope: 'all', limit: 100 })).messages.length);
    await h.db.run('UPDATE chat_messages SET is_deleted = 0 WHERE id = ?', [ids['global-visible']]);
    await h.db.run('UPDATE room_messages SET is_deleted = 1 WHERE id = ?', [ids['room-public']]);
    assert.ok(!(await archive.messages({ scope: 'room', room: 'archive-lobby', limit: 100 })).messages.some((m) => m.id === 'room:' + ids['room-public']));
    await h.db.run('UPDATE room_messages SET is_deleted = 0 WHERE id = ?', [ids['room-public']]);
});

t('bad arguments are rejected without touching data', async () => {
    await assert.rejects(() => archive.messages({ scope: 'dm' }), TypeError);
    await assert.rejects(() => archive.messages({ scope: 'global', limit: 0 }), TypeError);
    await assert.rejects(() => archive.messages({ scope: 'global', cursor: 'not-a-cursor' }), TypeError);
    await assert.rejects(() => archive.search({ q: '' }), TypeError);
    await assert.rejects(() => archive.message('chat:0'), TypeError);
    await assert.rejects(() => archive.message('chat:' + ids['global-visible'], { context: 51 }), TypeError);
});
