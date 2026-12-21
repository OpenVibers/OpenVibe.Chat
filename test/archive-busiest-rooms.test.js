'use strict';
/** /logs index lists the busiest public rooms and server channels (plan-public-chat-1218 piece 2). */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('archive-busiest-rooms');
const DAY = new Date().toISOString().slice(0, 10);
const OLD = '2026-01-01';
let h;
const req = async (path) => {
    const r = await fetch(`${h.base}${path}`, { redirect: 'manual' });
    return { status: r.status, text: await r.text() };
};

t('boot and seed public/private rooms', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat', CHAT_ARCHIVE_PAGES: '1' } });
    const db = require('../server/db/database');
    const SA = 'usr_' + 'E'.repeat(26);
    await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (?, ?, ?, ?)', [9601, 'roomowner', 'Room Owner', SA]);
    await db.run("INSERT INTO chat_servers (id, slug, name, visibility, owner_id) VALUES (410, 'server-one', 'Server One', 'public', 9601)");
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id, channel_slug) VALUES (9301, 'room-public', 'Public Room', 'community', 'public', 9601, NULL, NULL), (9302, 'room-internal', 'Server Room', 'community', 'public', 9601, 410, 'general'), (9303, 'room-private', 'Private Room', 'community', 'private', 9601, NULL, NULL), (9304, 'room-old', 'Old Room', 'community', 'public', 9601, NULL, NULL)");
    const rm = (id, roomId, text, at) => db.run('INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (?, ?, ?, ?, ?, ?, 0)', [id, roomId, 9601, SA, text, at]);
    await rm(9301, 9301, 'public one', `${DAY}T09:00:00.000Z`);
    await rm(9302, 9301, 'public two', `${DAY}T10:00:00.000Z`);
    await rm(9303, 9302, 'server one', `${DAY}T09:30:00.000Z`);
    for (let i = 0; i < 5; i++) await rm(9310 + i, 9303, `private ${i}`, `${DAY}T11:0${i}:00.000Z`);
    await rm(9320, 9304, 'old room message', `${OLD}T10:00:00.000Z`);
});

t('/logs lists the busiest public rooms and channels only', async () => {
    const r = await req('/logs');
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('Busiest public rooms and channels'), 'busiest section');
    assert.ok(r.text.includes(`/logs/rooms/room-public/${DAY}`), 'standalone public room link');
    assert.ok(r.text.includes(`/logs/rooms/server-one/general/${DAY}`), 'server channel link uses channel slug');
    assert.ok(r.text.includes('2 public messages'), 'public room count');
    assert.ok(r.text.includes('1 public message'), 'server room count');
    assert.ok(!r.text.includes('room-private'), 'private room never listed');
    assert.ok(!r.text.includes('room-old'), 'old room outside the window never listed');
    assert.ok(r.text.indexOf('/logs/rooms/room-public/') < r.text.indexOf('/logs/rooms/server-one/'), 'busiest room first');
});

t.run(async () => { if (h) await h.close(); });
