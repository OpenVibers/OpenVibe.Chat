'use strict';
// Every public message sent on an outside platform is logged where it was sent and readable in the public chat log
// (the owner, 12-19: "log them even if the relay user is banned or blocked globally or in a stream, we still should have
// their chats logged anywhere they sent them publicly"). relay_log is the archive's third source (refs 'l<id>').
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../server/db/database');
const { createChatArchive } = require('../server/archive/archive');

let archive;
const at = (min) => `2026-12-18 05:${String(min).padStart(2, '0')}:00`;

test.before(async () => {
    await db.initDb();
    archive = createChatArchive(db);
    // a relay user hidden everywhere (channel_id NULL) and one banned in one channel: both still logged
    await db.run("INSERT INTO hidden_relay_users (channel_id, platform, external_username, action) VALUES (NULL, 'twitch', 'LoudViewer', 'ban'), (77, 'twitch', 'QuietViewer', 'hide')");
    const log = (o) => db.logRelayMessage(o);
    await log({ platform: 'twitch', channel: '9747', channelName: 'Desktop', username: '[Twitch] LoudViewer', message: 'first public line', sentAt: '2026-12-18T05:45:07Z', viaStreamId: 3441, hidden: true });
    // the same message seen by a second listener 2 s later is one message
    await log({ platform: 'twitch', channel: '9747', channelName: 'Desktop', username: 'LoudViewer', message: 'first public line', sentAt: '2026-12-18T05:45:09Z' });
    await log({ platform: 'twitch', channel: '9747', channelName: 'Desktop', username: 'LoudViewer', message: 'second public line', sentAt: '2026-12-18T05:46:00Z', hidden: true });
    await log({ platform: 'twitch', channel: '1200', channelName: 'Other robot', username: 'QuietViewer', message: 'a line on another robot', sentAt: '2026-12-18T05:47:00Z' });
    await log({ platform: 'twitch', channel: 'somechannel', username: 'TwitchPerson', message: 'hello from twitch', sentAt: '2026-12-18T05:48:00Z' });
    // refused: a platform word that is no id (an id a newer Live sends is kept: test/relay-platforms.test.js), empty text, no name
    await log({ platform: 'my space!', username: 'x', message: 'nope' });
    await log({ platform: 'twitch', username: 'x', message: '   ' });
    await log({ platform: 'twitch', username: '[Twitch] ', message: 'no name' });
});

test('a hidden or banned relay sender is still logged; a second listener does not double it', async () => {
    const rows = await db.all("SELECT username, message, hidden_on_openvibe FROM relay_log WHERE username_key = 'loudviewer' ORDER BY id");
    assert.deepEqual(rows.map((r) => r.message), ['first public line', 'second public line']);
    assert.equal(rows[0].username, 'LoudViewer', 'the platform tag is not part of the name');
    assert.equal(rows[0].hidden_on_openvibe, true);
    assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM relay_log')).n), 4, 'malformed platforms, empty text and nameless rows are refused');
});

test('the person page reads the log, banned or not, by platform', async () => {
    const page = await archive.messages({ person: 'LoudViewer', platform: 'twitch', order: 'asc' });
    assert.deepEqual(page.messages.map((m) => m.text), ['first public line', 'second public line']);
    const m = page.messages[0];
    assert.match(m.ref, /^l\d+$/);
    assert.equal(m.scope, 'relay');
    assert.deepEqual(m.author, { kind: 'relay', name: 'LoudViewer', platform: 'twitch' });
    assert.deepEqual(m.relayChannel, { platform: 'twitch', id: '9747', name: 'Desktop' });
    const who = await archive.person('LoudViewer', { platform: 'twitch' });
    assert.equal(who.kind, 'relay');
    assert.equal(who.counts.relay, 2);
    assert.equal(who.counts.total, 2);
});

test('search, platform channel days and permalinks include the log; global and room scopes do not', async () => {
    const found = await archive.search({ q: 'public line', platform: 'twitch' });
    assert.equal(found.messages.length, 2);
    const robot = await archive.messages({ scope: 'relay', platform: 'twitch', relayChannel: '1200', after: '2026-12-18T00:00:00Z', before: '2026-12-18T23:59:59Z' });
    assert.deepEqual(robot.messages.map((m) => m.author.name), ['QuietViewer'], 'banned in one OpenVibe channel, still logged where it was sent');
    const glob = await archive.messages({ scope: 'global' });
    assert.ok(glob.messages.every((m) => m.source !== 'log'));
    const room = await archive.messages({ scope: 'room' });
    assert.ok(room.messages.every((m) => m.source !== 'log'));
    const ref = (await archive.messages({ person: 'LoudViewer', platform: 'twitch', order: 'asc' })).messages[1].ref;
    const one = await archive.message(ref, { context: 5 });
    assert.equal(one.message.text, 'second public line');
    assert.deepEqual(one.before.map((m) => m.text), ['first public line'], 'neighbours are the same robot\'s chat');
    assert.deepEqual(one.after, []);
});

test('the backfill copies relayed stream chat once, leaves global relay rows to chat_messages, and keeps outside platforms only', async () => {
    await db.run("INSERT INTO chat_messages (id, stream_id, username, message, message_type, is_global, source_platform, timestamp) VALUES (9001, 3441, '[Twitch] OldViewer', 'old relayed line', 'chat', 0, 'twitch', ?), (9002, NULL, 'KickGlobal', 'a global relay', 'chat', 1, 'kick', ?), (9003, 3441, 'AI viewer', 'an AI viewer line', 'chat', 0, 'ai', ?)", [at(1), at(2), at(3)]);
    const sql = require('node:fs').readFileSync(require('node:path').join(__dirname, '../migrations/0100_relay_log_backfill.sql'), 'utf8');
    await db.run(sql);
    await db.run(sql);
    await db.run(require('node:fs').readFileSync(require('node:path').join(__dirname, '../migrations/0101_relay_log_platforms.sql'), 'utf8'));
    const rows = await db.all("SELECT username, platform, via_stream_id, source_ref FROM relay_log WHERE source_ref IS NOT NULL ORDER BY id");
    assert.deepEqual(rows.map((r) => [r.username, r.platform, Number(r.via_stream_id), r.source_ref]), [['OldViewer', 'twitch', 3441, 'c9001']]);
});

test('0110 drops backfilled copies the archive keeps out (deleted, removed, expiring, not chat) and keeps the public one', async () => {
    const fs = require('node:fs'), path = require('node:path');
    const file = (f) => fs.readFileSync(path.join(__dirname, '../migrations', f), 'utf8');
    await db.run(`INSERT INTO chat_messages (id, stream_id, username, message, message_type, is_global, is_deleted, deleted_at, auto_delete_at, source_platform, timestamp) VALUES
        (9101, 3441, '[Twitch] KeepViewer', 'a public relayed line', 'chat', 0, 0, NULL, NULL, 'twitch', ?),
        (9102, 3441, '[Twitch] GoneViewer', 'a deleted relayed line', 'chat', 0, 1, ?, NULL, 'twitch', ?),
        (9103, 3441, '[Twitch] GoneViewer', 'a removed relayed line', 'chat', 0, 0, NULL, NULL, 'twitch', ?),
        (9104, 3441, '[Twitch] GoneViewer', 'a self-expiring relayed line', 'chat', 0, 0, NULL, '2099-01-01 00:00:00', 'twitch', ?),
        (9105, 3441, '[Twitch] GoneViewer', 'a relayed donation', 'donation', 0, 0, NULL, NULL, 'twitch', ?)`,
    [at(10), at(11), at(11), at(12), at(13), at(14)]);
    await db.run('UPDATE chat_messages SET archive_removed_at = ov_now() WHERE id = 9103');
    await db.run(file('0100_relay_log_backfill.sql'));
    const copied = (await db.all("SELECT source_ref FROM relay_log WHERE source_ref IN ('c9101','c9102','c9103','c9104','c9105') ORDER BY source_ref")).map((r) => r.source_ref);
    assert.deepEqual(copied, ['c9101', 'c9102', 'c9103', 'c9104', 'c9105'], 'the applied 0100, unchanged, copies them all');
    await db.run(file('0110_relay_backfill_cleanup.sql'));
    const left = (await db.all("SELECT source_ref FROM relay_log WHERE source_ref IN ('c9101','c9102','c9103','c9104','c9105') ORDER BY source_ref")).map((r) => r.source_ref);
    assert.deepEqual(left, ['c9101'], 'only the legitimately public external message stays');
    const found = await archive.search({ q: 'relayed' });
    assert.ok(!found.messages.some((m) => /deleted|removed|self-expiring|donation/.test(m.text)), 'none of them is readable through the archive');
});
