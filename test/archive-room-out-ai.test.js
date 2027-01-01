'use strict';
/**
 * A channel taken out of the public log (/logs/mine/room/…) leaves what the AI already learned from it
 * (server/ai/forget-room.js): off the request, a batch of its lines per transaction, going on after a restart. A relayed
 * name's notes are made again from its lines in other channels; a Live channel summary that read the lines is made again
 * from what is still readable, Global's too; another channel's summary and another name's notes stay as they were. The
 * lines are not stamped: put back in, the next run may read them again, and nothing old comes back. The summaries are made
 * by the real job (its fallback quotes lines word for word).
 */
const assert = require('assert');
const { boot, suite, sqliteNow } = require('./helpers');

const t = suite('archive-room-out-ai');
const SITE = 'https://openvibe.chat';
let h, db, chatAi, aiClient, owner, alice, A, B, n = 0;
const ids = {};

const go = async (method, p, { form = null, jar = null } = {}) => {
    const r = await fetch(`${h.base}${p}`, { method, redirect: 'manual', body: form ? new URLSearchParams(form).toString() : undefined,
        headers: { accept: 'text/html', ...(method === 'POST' ? { origin: SITE, 'content-type': 'application/x-www-form-urlencoded' } : {}), ...(jar ? { cookie: jar } : {}) } });
    return { status: r.status, loc: r.headers.get('location') || '', text: await r.text() };
};
const sw = (log) => go('POST', '/logs/mine/room/kick/9747/log', { jar: owner, form: { log } });
// A line said in Kick room `room`: its relay log row, and the bridge's copy in a Live channel (or in Global).
async function said(room, who, text, { live = null, ago = 20 } = {}) {
    const at = sqliteNow(-ago * 60e3);
    const l = await db.run(`INSERT INTO relay_log (platform, external_channel, external_channel_name, username, username_key, message, sent_at, logged_at, via_stream_id)
        VALUES ('kick', ?, ?, ?, ?, ?, ?, ?, ?)`, [room, `Room ${room}`, who, who.toLowerCase(), text, at, at, live ? live.stream : null]);
    const c = await db.run(`INSERT INTO chat_messages (stream_id, user_id, username, message, message_type, is_global, channel_user_id, timestamp, source_platform)
        VALUES (?, NULL, ?, ?, 'chat', ?, ?, ?, 'kick')`, [live ? live.stream : null, `[Kick] ${who}`, text, live ? 0 : 1, live ? live.id : null, at]);
    return { log: Number(l.lastInsertRowid), copy: Number(c.lastInsertRowid) };
}
const summary = (scope, sid) => db.get('SELECT overview, memory_json, timeline_json, last_message_id FROM chat_ai_summaries WHERE scope = ? AND subject_id = ?', [scope, sid]);
const events = (scope, sid) => db.all('SELECT label, detail, message_id FROM chat_timeline_events WHERE scope = ? AND subject_id = ? ORDER BY id', [scope, sid]);
const text = async (scope, sid) => JSON.stringify([await summary(scope, sid), await events(scope, sid)]).toLowerCase();
const relayUser = async (name) => {
    const r = await db.run(`INSERT INTO relay_users (platform, username, display_name, first_seen, last_seen, message_count) VALUES ('kick', ?, ?, ?, ?, 9)`,
        [name.toLowerCase(), name, sqliteNow(-3600e3), sqliteNow(-60e3)]);
    return { id: Number(r.lastInsertRowid), platform: 'kick', username: name.toLowerCase(), display_name: name, message_count: 9 };
};
const reads = async () => JSON.stringify([await db.getChatMessagesForAi({}), await db.getChatMessagesForAi({ publicGlobal: true }),
    await db.getChannelMessagesForAi({ channelUserId: A.id, limit: 120 }), await db.getRelayChatMessagesForAi({ platform: 'kick', rawUsername: 'Viewer' })]);
const owed = () => db.all('SELECT id, on_at, ai_after, ai_done_at FROM archive_room_offs ORDER BY id');

t('boot: room 9747 (proven) is relayed into Live channel A and Global, room 8800 into channel B; the AI summarised all', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1', CHAT_LOGS_MINE_ROOMS: '1' } });
    db = require('../server/db/database');
    chatAi = require('../server/ai/chat-ai');
    aiClient = require('../server/ai/client');
    const mine = require('../server/archive/mine'), key = mine.newKey();
    const { code } = await require('../server/archive/room-claims').createRoomClaims(h.db).issue({ subjectId: mine.ownerOfKey(key), platform: 'kick', name: 'DeskOwner' });
    const r = await h.http('POST', '/internal/chat/moderation', { token: h.serviceToken(['chat.moderation.write']),
        body: { key: `log:${++n}`, action: 'relay-log', platform: 'kick', channel: '9747', channel_name: 'Room 9747', username: 'DeskOwner', message: code, owns_channel: true } });
    assert.strictEqual(r.status, 200, r.text);
    owner = `ov_logs_key=${key}`;
    await db.run(`UPDATE relay_log SET sent_at = ?, logged_at = ?`, [sqliteNow(-30 * 60e3), sqliteNow(-30 * 60e3)]);
    alice = h.addUser('roomalice', { subject: `usr_${'R'.repeat(26)}` });
    const sa = h.addUser('roomstreamera', { role: 'streamer' }), sb = h.addUser('roomstreamerb', { role: 'streamer' });
    A = { id: sa.id, stream: h.addStream(sa.id, h.addChannel(sa.id)) };
    B = { id: sb.id, stream: h.addStream(sb.id, h.addChannel(sb.id)) };
    await h.ctx.sync();

    ids.viewerOut = await said('9747', 'Viewer', 'my locker code is 4471 at the north gym', { live: A, ago: 20 });
    ids.fanOut = await said('9747', 'PinFan', 'the wifi password is orange kettle 8812', { ago: 19 });
    ids.viewerB = await said('8800', 'Viewer', 'purple llamas dance every friday night', { live: B, ago: 18 });
    ids.otherB = await said('8800', 'OtherFan', 'green lanterns glow above harbour street', { live: B, ago: 17 });
    const chat = (o) => db.run(`INSERT INTO chat_messages (stream_id, user_id, username, message, message_type, is_global, channel_user_id, timestamp, subject_id)
        VALUES (?, ?, 'roomalice', ?, 'chat', ?, ?, ?, ?)`, [o.stream ?? null, alice.id, o.text, o.global ? 1 : 0, o.channel ?? null, sqliteNow(-o.ago * 60e3), alice.subject_id]);
    await chat({ stream: A.stream, channel: A.id, text: 'tomatoes are ripe in the garden today', ago: 15 });
    await chat({ global: true, text: 'kites are flying high over the pier', ago: 14 });

    assert.ok(await chatAi._refreshChannel({ channel_id: A.id }), 'channel A summarised');
    assert.ok(await chatAi._refreshChannel({ channel_id: B.id }), 'channel B summarised');
    assert.ok(await chatAi._refreshGlobal(), "Global's summary of the day");
    ids.viewer = await relayUser('Viewer');
    ids.other = await relayUser('OtherFan');
    assert.ok(await chatAi._refreshRelayUser(ids.viewer), 'notes about Viewer');
    assert.ok(await chatAi._refreshRelayUser(ids.other), 'notes about OtherFan');
    // An event an older release kept, quoting the line without naming it.
    await db.addChatTimelineEvents('channel', A.id, [{ ts: sqliteNow(-10 * 60e3), label: 'Viewer: my locker code is 4471', detail: 'shared a code' }]);

    const a = await summary('channel', A.id);
    assert.ok(/4471/.test(a.memory_json), `a memory entry quotes the line: ${a.memory_json}`);
    assert.ok(/8812/.test(await text('global', 0)), 'Global quotes the line said in room 9747');
    const viewer = await text('relay', ids.viewer.id);
    assert.ok(/4471/.test(viewer) && /llamas/.test(viewer), 'the notes about Viewer hold both channels');
    ids.before = { b: await text('channel', B.id), other: await text('relay', ids.other.id) };
});

t('out: the page answers at once, says so, and a summary the AI was writing then keeps nothing of the room', async () => {
    const before = await text('channel', A.id);
    const structured = aiClient.structured;
    let press;
    aiClient.structured = async () => {
        press = await sw('off');   // the owner presses while the AI answers
        return { recent_overview: 'Viewer said my locker code is 4471 at the north gym.', memory: 'Latest: my locker code is 4471 at the north gym', timeline: [] };
    };
    try { assert.strictEqual(await chatAi._refreshChannel({ channel_id: A.id }), false, 'nothing written'); } finally { aiClient.structured = structured; }
    assert.match(press.loc, /done=off/);
    assert.strictEqual(await text('channel', A.id), before, 'the summary is as it was');
    assert.strictEqual((await owed()).length, 1);
    assert.strictEqual((await owed())[0].ai_done_at, null, 'the forgetting is left to the worker');
    const page = await go('GET', '/logs/mine/room/kick/9747', { jar: owner });
    assert.ok(page.text.includes('and the AI forgets what it read there'), 'the page says it');
    assert.ok(!/4471|8812/.test(await reads()), 'no line of the room is read');
});

t('restart in the middle: one batch, then a new process goes on from there', async () => {
    const first = await require('../server/ai/forget-room').step(db, { batch: 1 });
    assert.deepStrictEqual({ lines: first.lines, done: first.done }, { lines: 1, done: false });
    const at = Number((await owed())[0].ai_after);
    assert.strictEqual(at, ids.viewerOut.log, 'it kept where it got to (a code line is never logged)');
    for (const k of Object.keys(require.cache)) if (k.endsWith('/server/ai/forget-room.js')) delete require.cache[k];
    assert.strictEqual(await require('../server/ai/forget-room').run(db, { batch: 1 }), 1, 'the line left, not the first again');
    const row = (await owed())[0];
    assert.ok(row.ai_done_at, 'done');
    assert.strictEqual(await require('../server/ai/forget-room').step(db), null, 'nothing more owed');
});

t('what the AI learned in room 9747 is gone; another channel and another name are untouched; nothing is stamped', async () => {
    const a = await text('channel', A.id);
    assert.ok(!/4471|locker/.test(a), `channel A: ${a}`);
    assert.strictEqual(Number((await summary('channel', A.id)).last_message_id), 0, 'channel A is made again');
    const g = await text('global', 0);
    assert.ok(!/8812|kettle/.test(g), `Global: ${g}`);
    assert.ok(/kites/.test(g), "Global keeps Alice's line");
    assert.strictEqual(await summary('relay', ids.viewer.id), undefined, 'the notes about Viewer go');
    assert.strictEqual(await text('channel', B.id), ids.before.b, 'channel B as it was');
    assert.strictEqual(await text('relay', ids.other.id), ids.before.other, 'the notes about OtherFan as they were');
    const stamped = await db.get(`SELECT (SELECT COUNT(*) FROM relay_log WHERE ai_forgotten_at IS NOT NULL) + (SELECT COUNT(*) FROM chat_messages WHERE ai_forgotten_at IS NOT NULL) AS n`);
    assert.strictEqual(Number(stamped.n), 0);
});

t('made again from what is still readable: the notes keep channel B, the summaries keep the rest, no line of 9747 is read', async () => {
    assert.ok(await chatAi._refreshRelayUser(ids.viewer));
    const viewer = await text('relay', ids.viewer.id);
    assert.ok(/llamas/.test(viewer) && !/4471|locker/.test(viewer), `Viewer: ${viewer}`);
    assert.ok(await chatAi._refreshChannel({ channel_id: A.id }));
    const a = await text('channel', A.id);
    assert.ok(/tomatoes/.test(a) && !/4471|locker/.test(a), `channel A: ${a}`);
    await db.run(`UPDATE chat_ai_summaries SET updated_at = ? WHERE scope = 'global'`, [sqliteNow(-3600e3)]);
    assert.ok(await chatAi._refreshGlobal(), 'Global made again');
    const g = await text('global', 0);
    assert.ok(/kites/.test(g) && !/8812|kettle/.test(g), `Global: ${g}`);
    assert.ok(!/4471|8812/.test(await reads()));
});

t('put back in the middle: it stops, the lines may be read again, nothing old comes back; a second press ends cleanly', async () => {
    assert.match((await sw('on')).loc, /done=on/);
    assert.ok(/4471/.test(await reads()) && /8812/.test(await reads()), 'back in: the next run may read them');
    assert.ok(!/4471/.test(await text('channel', A.id)), 'nothing old is restored');
    assert.match((await sw('off')).loc, /done=off/);
    const step = require('../server/ai/forget-room').step;
    assert.strictEqual((await step(db, { batch: 1 })).lines, 1);
    const at = (await owed())[1].ai_after;
    assert.match((await sw('off')).loc, /done=off/);   // pressed again while out: the same row, where it got to
    assert.deepStrictEqual((await owed()).map((r) => [r.on_at == null, String(r.ai_after)]).slice(1), [[true, String(at)]]);
    assert.match((await sw('on')).loc, /done=on/);
    assert.strictEqual(await step(db, { batch: 1 }), null, 'put back: nothing owed');
    const row = (await owed())[1];
    assert.ok(row.on_at && !row.ai_done_at && String(row.ai_after) === String(at), 'it stopped where it was');
    assert.ok(/4471/.test(await reads()));
});

t.run(() => h && h.close());
