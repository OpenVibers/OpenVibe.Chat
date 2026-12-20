'use strict';
/**
 * Live-confirmed stream-channel chat in the public archive (plan-public-chat-1218 piece 2): the
 * archive includes non-global chat only for streams Live marked archive_public = 1 on the chat
 * stream projection; unconfirmed streams stay out everywhere, channel day pages filter by the
 * channel username, and the archive API exposes scope=channel.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('archive-channel');
const TS = 'usr_' + 'S'.repeat(26);
const DAY = '2026-10-26';
const T = (min) => `${DAY}T10:${String(min).padStart(2, '0')}:00.000Z`;
let h;
const get = async (path) => {
    const r = await fetch(`${h.base}${path}`, { redirect: 'manual' });
    return { status: r.status, text: await r.text() };
};

t('boot: confirmed and unconfirmed streams plus global chat', async () => {
    h = await boot({ env: { CHAT_ARCHIVE_PAGES: '1', CHAT_WEB_URL: 'https://openvibe.chat' } });
    const db = require('../server/db/database');
    await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (9701, ?, ?, ?)', ['chowner', 'Ch Owner', TS]);
    await db.run('INSERT INTO ctx_streams (id, user_id, channel_id, archive_public) VALUES (9701, 9701, 42, 1), (9702, 9701, 43, 0)');
    const cm = (row) => db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, row);
    await cm([9801, 9701, 9701, null, 'chowner', 'confirmed channel token', 'chat', 0, 0, 0, null, TS, null, T(0), 9701]);
    await cm([9802, 9702, 9701, null, 'chowner', 'unconfirmed channel token', 'chat', 0, 0, 0, null, TS, null, T(1), 9701]);
    await cm([9803, null, 9701, null, 'chowner', 'global channel token', 'chat', 1, 0, 0, null, TS, null, T(2), null]);
});

t('channel day page shows confirmed channel chat only, case-insensitively', async () => {
    const r = await get(`/logs/@CHOWNER/${DAY}`);
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('confirmed channel token'));
    assert.ok(!r.text.includes('unconfirmed channel token'), 'unconfirmed stream chat stays out');
    assert.ok(!r.text.includes('global channel token'), 'global chat stays on global pages');
});

t('global, person and search pages apply the same confirmed-stream rule', async () => {
    const global = await get(`/logs/global/${DAY}`);
    assert.ok(global.text.includes('global channel token'));
    assert.ok(!global.text.includes('confirmed channel token'));
    const person = await get('/logs/u/chowner');
    assert.ok(person.text.includes('confirmed channel token'));
    assert.ok(person.text.includes('global channel token'));
    assert.ok(!person.text.includes('unconfirmed channel token'));
    const strip = (html) => html.replace(/<[^>]+>/g, '');
    const found = await get('/logs/search?q=confirmed');
    assert.ok(strip(found.text).includes('confirmed channel token'));
    const hidden = await get('/logs/search?q=unconfirmed');
    assert.ok(!strip(hidden.text).includes('unconfirmed channel token'));
});

t('archive API scope=channel uses the same rule', async () => {
    const url = `/api/v1/archive/messages?scope=channel&channel=chowner&after=${encodeURIComponent(`${DAY}T00:00:00.000Z`)}&before=${encodeURIComponent(`${DAY}T23:59:59.999Z`)}`;
    const r = await fetch(`${h.base}${url}`);
    const body = await r.json();
    assert.strictEqual(r.status, 200);
    assert.strictEqual(body.ok, true);
    assert.deepStrictEqual(body.messages.map((m) => m.text), ['confirmed channel token']);
    assert.strictEqual(body.messages[0].scope, 'channel');
    const bad = await fetch(`${h.base}/api/v1/archive/messages?scope=channel`);
    assert.strictEqual(bad.status, 400);
});

t('Live chat-context stream projection confirms archive_public in the local stream cache', async () => {
    const user = h.addUser('syncowner');
    const ch = h.addChannel(user.id);
    const sid = h.addStream(user.id, ch);
    const stream = await h.ctx.ensureStream(sid);
    assert.ok(stream, 'projected stream row returned');
    assert.strictEqual(Number(stream.archive_public), 1, 'Live confirms public streams');
});

t('done', async () => { await h.close(); });
