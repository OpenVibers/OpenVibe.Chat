'use strict';
/**
 * A reaction is the author's activity only while the author is still in the room (server/chat/activity.js reaction):
 *
 *   an author who stays gets a new row, and a changed reaction updates that row
 *   an author who left before the reaction gets neither
 *   leave-during-lookup: the author leaves (or is blocked) while the reaction is looking for its existing row, after
 *   the membership check said yes; the write that follows asks again in its own statement and neither inserts a row
 *   nor refreshes the one that is there
 *
 * The lookup is held by wrapping the database's get for that one query; the departure is the room's own leave route
 * (a block is the member row turning 'blocked').
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('activity-reaction-membership-gate');
let h, db, activity, ann, bob, slug, roomId;
const room = (method, path, u, body) => h.http(method, `/api/chat/rooms${path}`, { token: u && u.token, body });

// The reaction's lookup for its existing row: `during` runs once while it is held, before the lookup reads.
const LOOKUP = "SELECT id FROM chat_activity WHERE user_id = ? AND kind = 'reaction'";
let during = null;
let held = 0;

const rows = (messageId) => db.all("SELECT id, reaction, read_at FROM chat_activity WHERE kind = 'reaction' AND user_id = ? AND message_id = ? ORDER BY id",
    [bob.id, messageId]);
// bob's line in the room (stored directly: the room's send limit is not what this is about).
const message = async (text) => {
    const r = await db.run('INSERT INTO room_messages (room_id, user_id, subject_id, message) VALUES (?, ?, ?, ?)', [roomId, bob.id, bob.subject_id, text]);
    return db.get('SELECT id, user_id, message FROM room_messages WHERE id = ?', [Number(r.lastInsertRowid)]);
};
const react = (m, kind) => activity.reaction({ room: { id: roomId }, message: m, actor: ann, reaction: kind });
const leave = async () => assert.strictEqual((await room('POST', `/${slug}/leave`, bob)).status, 200);
const rejoin = async () => assert.strictEqual((await room('POST', `/${slug}/join`, bob)).status, 200);

t('boot, a room, and bob in it', async () => {
    h = await boot();
    require('../server/rooms/routes');
    db = require('../server/db/database');
    activity = require('../server/chat/activity');
    const get = db.get;
    db.get = async (sql, params) => {
        if (during && String(sql).startsWith(LOOKUP)) { const f = during; during = null; held++; await f(); }
        return get(sql, params);
    };
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    for (const u of [ann, bob]) await h.ctx.upsertUser(h.live.users.get(u.id));
    const r = await room('POST', '/', ann, { name: 'Gate Lab' });
    assert.strictEqual(r.status, 201, r.text);
    slug = r.body.room.slug;
    roomId = Number(r.body.room.id);
    await rejoin();
});

t('an author who stays: a new row, and a changed reaction updates it', async () => {
    const m = await message('stays');
    during = async () => {};   // held and released with nothing changed
    await react(m, 'heart');
    assert.strictEqual(held, 1, 'the lookup was held');
    let got = await rows(m.id);
    assert.deepStrictEqual(got.map((x) => x.reaction), ['heart']);
    await db.run('UPDATE chat_activity SET read_at = ov_now() WHERE id = ?', [got[0].id]);
    during = async () => {};
    await react(m, 'laugh');
    assert.strictEqual(held, 2);
    got = await rows(m.id);
    assert.deepStrictEqual(got.map((x) => [x.reaction, x.read_at]), [['laugh', null]], 'the same row, changed and unread again');
});

t('an author who left before: neither a row nor an update', async () => {
    const fresh = await message('left before, no row');
    const kept = await message('left before, a row');
    await react(kept, 'heart');
    assert.strictEqual((await rows(kept.id)).length, 1);
    await leave();
    await react(fresh, 'heart');
    await react(kept, 'sad');
    assert.deepStrictEqual(await rows(fresh.id), []);
    assert.deepStrictEqual((await rows(kept.id)).map((x) => x.reaction), ['heart'], 'the old row is not refreshed');
    await rejoin();
});

t('leave-during-lookup: no row is inserted after the author left', async () => {
    const m = await message('leave during lookup, no row');
    during = leave;
    const before = held;
    await react(m, 'heart');
    assert.strictEqual(held, before + 1, 'the author left while the lookup was held');
    assert.deepStrictEqual(await rows(m.id), [], 'no reaction activity after the departure');
    await rejoin();
});

t('leave-during-lookup: an existing row is not refreshed after the author left', async () => {
    const m = await message('leave during lookup, a row');
    await react(m, 'heart');
    const [row] = await rows(m.id);
    await db.run('UPDATE chat_activity SET read_at = ov_now() WHERE id = ?', [row.id]);
    const read = (await rows(m.id))[0].read_at;
    during = leave;
    const before = held;
    await react(m, 'surprised');
    assert.strictEqual(held, before + 1);
    assert.deepStrictEqual((await rows(m.id)).map((x) => [x.id, x.reaction, x.read_at]), [[row.id, 'heart', read]],
        'the row keeps its reaction and stays read');
    await rejoin();
});

t('blocked during the lookup: neither a row nor an update', async () => {
    const fresh = await message('blocked during lookup, no row');
    const kept = await message('blocked during lookup, a row');
    await react(kept, 'heart');
    const block = () => db.run("UPDATE room_members SET role = 'blocked' WHERE room_id = ? AND user_id = ?", [roomId, bob.id]);
    during = block;
    await react(fresh, 'heart');
    await db.run("UPDATE room_members SET role = 'member' WHERE room_id = ? AND user_id = ?", [roomId, bob.id]);
    during = block;
    await react(kept, 'thumbsup');
    assert.deepStrictEqual(await rows(fresh.id), []);
    assert.deepStrictEqual((await rows(kept.id)).map((x) => x.reaction), ['heart']);
});

t.run();
