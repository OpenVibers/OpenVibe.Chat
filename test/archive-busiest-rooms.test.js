'use strict';
/** /logs lists the public rooms and server channels with their lines today and this week, newest first. */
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

t('/logs lists the public rooms and channels only, newest first', async () => {
    const r = await req('/logs');
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('id="ov-logs-rooms"'), 'rooms section');
    assert.ok(r.text.includes(`/logs/rooms/room-public/${DAY}`), 'standalone public room link');
    assert.ok(r.text.includes(`/logs/rooms/server-one/general/${DAY}`), 'server channel link uses channel slug');
    assert.ok(r.text.includes('2 today · 2 this week'), 'public room count');
    assert.ok(r.text.includes('1 today · 1 this week'), 'server room count');
    assert.ok(!r.text.includes('room-private'), 'private room never listed');
    assert.ok(!r.text.includes('room-old'), 'old room outside the window never listed');
    assert.ok(r.text.indexOf('/logs/rooms/room-public/') < r.text.indexOf('/logs/rooms/server-one/'), 'newest room first');
});

t('private directory labels stay out while eligible day pages and permalinks still work', async () => {
    const db = require('../server/db/database');
    const entries = [
        { row: 9301, item: 9301, href: `/logs/rooms/room-public/${DAY}`, label: 'Members Garden Room', text: 'public one', update: "UPDATE rooms SET name = ?, visibility = ? WHERE id = 9301" },
        { row: 9302, item: 9303, href: `/logs/rooms/server-one/general/${DAY}`, label: 'Members Garden Server', text: 'server one', update: "UPDATE chat_servers SET name = ?, visibility = ? WHERE id = 410" },
        { row: 9302, item: 9303, href: `/logs/rooms/server-one/general/${DAY}`, label: 'Members Garden Channel', text: 'server one', update: "UPDATE rooms SET name = ?, visibility = ? WHERE id = 9302" },
    ];
    for (const entry of entries) {
        const prior = entry.update.includes('chat_servers') ? 'Server One' : entry.row === 9301 ? 'Public Room' : 'Server Room';
        await db.run(entry.update, [entry.label, 'private']);
        const index = await req('/logs');
        assert.strictEqual(index.status, 200);
        assert.ok(!index.text.includes(entry.label) && !index.text.includes(entry.href), 'the index does not advertise a members-only place');
        for (const route of [entry.href, `/logs/m/r${entry.item}`]) {
            const publicPage = await req(route);
            assert.strictEqual(publicPage.status, 200, route);
            assert.ok(publicPage.text.includes(entry.text) && !publicPage.text.includes(entry.label), 'the independent historical readers keep eligible text, not the current label');
        }
        await db.run(entry.update, [prior, 'public']);
        assert.ok((await req('/logs')).text.includes(entry.href), 'reopening restores the directory entry');
    }
});

t.run(async () => { if (h) await h.close(); });
