'use strict';
/**
 * Visibility at send time (plan-relay-log-1219 launch blocker 3, migration 0104): a room made
 * public later must not expose its private past, and a room made private later keeps what was
 * said while public. The trigger snapshots was_public at insert (room public and unarchived,
 * server likewise when present); the archive predicate reads the snapshot, never today's room
 * visibility. Pre-existing rows default was_public=0 (over-hide, the safe direction).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../server/db/database');
const { createChatArchive } = require('../server/archive/archive');

const SA = 'usr_' + 'A'.repeat(26);
let archive;
const texts = async () => (await archive.messages({ scope: 'room' })).messages.map((m) => m.text);
const wasPublic = async (text) => Number((await db.get('SELECT was_public FROM room_messages WHERE message = ?', [text])).was_public);

test.before(async () => {
    await db.initDb();
    archive = createChatArchive(db);
    await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (9101, ?, ?, ?)', ['eraalice', 'Era Alice', SA]);
    await db.run("INSERT INTO chat_servers (id, slug, name, visibility, owner_id) VALUES (2302, 'era-closed', 'Era Closed', 'private', 9101)");
    // 2101 flips private->public below; 2102 public->private; 2103 public room under a private server.
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id) VALUES (2101, 'era-flip', 'era-flip', 'community', 'private', 9101, NULL), (2102, 'era-open', 'era-open', 'community', 'public', 9101, NULL), (2103, 'era-srv', 'era-srv', 'community', 'public', 9101, 2302)");
    const rm = async (roomId, message) => db.run('INSERT INTO room_messages (room_id, user_id, subject_id, message) VALUES (?, 9101, ?, ?)', [roomId, SA, message]);
    await rm(2101, 'era private past line');
    await db.run("UPDATE rooms SET visibility = 'public' WHERE id = 2101");
    await rm(2101, 'era after flip line');
    await rm(2102, 'era while public line');
    await db.run("UPDATE rooms SET visibility = 'private' WHERE id = 2102");
    await rm(2103, 'era under private server line');
});

test.after(async () => {
    await db.run("DELETE FROM room_messages WHERE room_id IN (2101, 2102, 2103)");
    await db.run('DELETE FROM rooms WHERE id IN (2101, 2102, 2103)');
    await db.run('DELETE FROM chat_servers WHERE id = 2302');
    await db.run('DELETE FROM ctx_users WHERE id = 9101');
    await db.close();
    await globalThis.__ovChatTestDbClose?.();
});

test('the trigger snapshots send-time visibility per message', async () => {
    assert.equal(await wasPublic('era private past line'), 0);
    assert.equal(await wasPublic('era after flip line'), 1);
    assert.equal(await wasPublic('era while public line'), 1);
    assert.equal(await wasPublic('era under private server line'), 0, 'a private server keeps its rooms out even when the room is public');
});

test('the archive reads the snapshot, not today\'s room visibility', async () => {
    const listed = await texts();
    assert.ok(!listed.includes('era private past line'), 'made public later: the private past stays out');
    assert.ok(listed.includes('era after flip line'));
    assert.ok(listed.includes('era while public line'), 'made private later: what was said while public stays');
    assert.ok(!listed.includes('era under private server line'));
    const page = await archive.messages({ scope: 'room', roomId: 2101 });
    assert.deepStrictEqual(page.messages.map((m) => m.text), ['era after flip line']);
});

test('permalinks follow the same snapshot', async () => {
    const room = await archive.messages({ scope: 'room' });
    const refOf = (text) => room.messages.find((m) => m.text === text)?.ref;
    assert.ok(refOf('era while public line'), 'public-era message has a ref');
    assert.equal((await archive.message(refOf('era while public line'))).message.text, 'era while public line', 'permalink resolves');
    assert.equal(refOf('era private past line'), undefined, 'private-era message has no listing ref');
});
