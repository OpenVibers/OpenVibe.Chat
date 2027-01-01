'use strict';
/**
 * RobotStreamer support is removed (migration 0178, server/db/frozen-rs.js): its rows leave the tables Chat serves from
 * for their frozen copies, with what hangs on them, a batch per transaction. Nothing is deleted, a second run moves
 * nothing, and the rows of every other platform stay where they are.
 */
const assert = require('assert');
const { boot, suite, sqliteNow } = require('./helpers');

const t = suite('frozen-rs');
let h, db, frozen, viewer, A, rsLine, kickLine, reply, rsLog, kickLog, rsName, kickName;

const count = async (table, where = 'true', params = []) => Number((await db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, params)).n);
const line = async (over) => Number((await db.get(`INSERT INTO chat_messages (stream_id, user_id, username, message, message_type, is_global, channel_user_id, timestamp, source_platform, reply_to_id)
    VALUES (?, ?, ?, ?, 'chat', 0, ?, ?, ?, ?) RETURNING id`, [A.stream, over.user_id || null, over.username, over.message, A.id, over.at || sqliteNow(-10 * 60e3),
    over.platform || null, over.reply_to_id || null])).id);

t('boot: a channel with lines, log lines, names and switches of the platform and of Kick', async () => {
    h = await boot({});
    db = require('../server/db/database');
    frozen = require('../server/db/frozen-rs');
    viewer = h.addUser('frozenviewer');
    const s = h.addUser('frozenstreamer', { role: 'streamer' });
    A = { id: s.id, stream: h.addStream(s.id, h.addChannel(s.id)) };
    await h.ctx.sync();
    rsLine = await line({ username: '[RS] Walker', message: 'the side door keypad is 8812 after nine', platform: 'rs' });
    const labelled = await line({ username: '[RS] Walker', message: 'a line Live labelled only' });
    kickLine = await line({ username: '[Kick] Runner', message: 'kick line stays right here', platform: 'kick' });
    reply = await line({ user_id: viewer.id, username: viewer.username, message: 'answering walker', reply_to_id: rsLine });
    await db.run(`INSERT INTO chat_timeline_events (scope, subject_id, ts, label, message_id) VALUES ('channel', ?, ?, 'Walker on the keypad', ?), ('channel', ?, ?, 'Runner stays', ?)`,
        [A.id, sqliteNow(-9e5), rsLine, A.id, sqliteNow(-8e5), kickLine]);
    await db.run(`INSERT INTO link_previews (message_scope, message_id, position, url, data) VALUES ('chat', ?, 0, 'https://a.example/', '{}'), ('chat', ?, 0, 'https://b.example/', '{}')`, [labelled, kickLine]);
    await db.run(`INSERT INTO chat_ai_summaries (scope, subject_id, "window", overview) VALUES ('global', 0, 'rolling', 'Walker said the side door keypad is 8812 after nine. People talked about trains.')`);
    rsLog = Number((await db.get(`INSERT INTO relay_log (platform, external_channel, username, username_key, message, sent_at) VALUES ('rs', '9747', 'Walker', 'walker', 'logged there', ?) RETURNING id`, [sqliteNow(-6e5)])).id);
    kickLog = Number((await db.get(`INSERT INTO relay_log (platform, external_channel, username, username_key, message, sent_at) VALUES ('kick', 'runs', 'Runner', 'runner', 'logged on kick', ?) RETURNING id`, [sqliteNow(-6e5)])).id);
    rsName = Number((await db.get("INSERT INTO relay_users (platform, username, message_count) VALUES ('robotstreamer', 'walker', 3) RETURNING id")).id);
    kickName = Number((await db.get("INSERT INTO relay_users (platform, username, message_count) VALUES ('kick', 'runner', 3) RETURNING id")).id);
    await db.run(`INSERT INTO chat_ai_summaries (scope, subject_id, "window", overview) VALUES ('relay', ?, 'rolling', 'walker notes'), ('relay', ?, 'rolling', 'runner notes')`, [rsName, kickName]);
    await db.run("INSERT INTO hidden_relay_users (channel_id, platform, external_username) VALUES (1, 'rs', 'walker'), (1, 'kick', 'runner')");
    await db.run(`INSERT INTO relay_name_claims (platform, name_key, subject_id, code_hash, expires_at) VALUES ('rs', 'walker', 'usr_w', 'x', ?), ('twitch', 'runner', 'usr_r', 'y', ?)`, [sqliteNow(), sqliteNow()]);
    await db.run("INSERT INTO archive_name_offs (claim_id, platform, name_key, off_at) VALUES (1, 'rs', 'walker', ?), (2, 'kick', 'runner', ?)", [sqliteNow(), sqliteNow()]);
    await db.run("INSERT INTO relay_room_claims (subject_id, platform, name_key, code_hash, created_at, expires_at) VALUES ('usr_w', 'rs', 'walker', 'x', ?, ?), ('usr_r', 'kick', 'runner', 'y', ?, ?)", [sqliteNow(), sqliteNow(), sqliteNow(), sqliteNow()]);
    await db.run("INSERT INTO archive_room_offs (claim_id, platform, channel, off_at) VALUES (1, 'rs', '9747', ?), (2, 'kick', 'runs', ?)", [sqliteNow(), sqliteNow()]);
    await db.run(`INSERT INTO chat_help_notices (id, channel_user_id, room_name, writer_name, writer_platform, line, link, created_at)
        VALUES ('h1', ?, 'A', 'Walker', 'rs', 'help', '/x', now()), ('h2', ?, 'A', 'Runner', 'twitch', 'help', '/y', now())`, [A.id, A.id]);
    await db.run("INSERT INTO stream_first_chats (chatter_key, channel_user_id) VALUES ('ext:[RS] Walker', ?), ('ext:[Kick] Runner', ?)", [A.id, A.id]);
});

t('a run moves every row of the platform and what hangs on it; the other platforms stay whole', async () => {
    const seq = Number((await db.get('SELECT COALESCE(MAX(id), 0) AS s FROM service_outbox')).s);
    assert.ok(await frozen.run(db, { batch: 1, window: 2 }) > 0);
    for (const [table, where] of [['chat_messages', "source_platform = 'rs' OR username LIKE '[RS] %'"], ['relay_log', "platform = 'rs'"], ['relay_users', "platform = 'robotstreamer'"],
        ['hidden_relay_users', "platform = 'rs'"], ['relay_name_claims', "platform = 'rs'"], ['relay_room_claims', "platform = 'rs'"], ['archive_name_offs', "platform = 'rs'"],
        ['archive_room_offs', "platform = 'rs'"], ['chat_help_notices', "writer_platform = 'rs'"], ['stream_first_chats', "chatter_key LIKE 'ext:[RS]%'"]]) {
        assert.strictEqual(await count(table, where), 0, `${table}: none left`);
        assert.ok(await count(`frozen_rs.${table}`) >= 1, `${table}: kept frozen`);
        assert.ok(await count(table) >= 1, `${table}: the other platform's row stays`);
    }
    assert.strictEqual(await count('frozen_rs.chat_messages'), 2, 'the labelled line went too');
    assert.strictEqual(await count('chat_timeline_events', 'message_id = ?', [rsLine]), 0);
    assert.strictEqual(await count('frozen_rs.chat_timeline_events', 'message_id = ?', [rsLine]), 1, 'its moment is kept frozen');
    assert.strictEqual(await count('chat_timeline_events', 'message_id = ?', [kickLine]), 1);
    assert.strictEqual(await count('link_previews', 'message_id = ?', [kickLine]), 1);
    assert.strictEqual(await count('frozen_rs.link_previews'), 1);
    assert.deepStrictEqual((await db.all("SELECT overview FROM chat_ai_summaries WHERE scope = 'relay'")).map((r) => r.overview), ['runner notes']);
    assert.strictEqual(await count('frozen_rs.chat_ai_summaries', "scope = 'relay' AND subject_id = ?", [rsName]), 1, 'its notes are kept frozen');
    assert.strictEqual(await count('relay_log', 'id = ?', [kickLog]), 1);
    assert.strictEqual(await count('frozen_rs.relay_log', 'id = ?', [rsLog]), 1);
    const global = (await db.get("SELECT overview FROM chat_ai_summaries WHERE scope = 'global'")).overview;
    assert.ok(!/8812|keypad/.test(global) && /trains/.test(global), `the AI forgot its words: ${global}`);
    const answer = await db.get('SELECT message, reply_to_id FROM chat_messages WHERE id = ?', [reply]);
    assert.deepStrictEqual(answer, { message: 'answering walker', reply_to_id: null }, 'a reply stands without the line');
    const told = await db.all("SELECT envelope FROM service_outbox WHERE id > ? AND envelope->>'event_type' = 'chat.message.deleted'", [seq]);
    assert.ok(told.some((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope).payload.message_ids.includes(rsLine)), 'Events is told');
    const history = await h.http('GET', `/api/chat/${A.stream}/history`, { token: viewer.token });
    assert.strictEqual(history.status, 200, history.text);
    const ids = history.body.messages.map((m) => m.id);
    assert.ok(ids.includes(kickLine) && ids.includes(reply) && !ids.includes(rsLine), JSON.stringify(ids));
});

t('a second run moves nothing; a line still being written is left for the next one', async () => {
    assert.strictEqual(await frozen.run(db), 0);
    const late = await line({ username: '[RS] Late', message: 'said just now', platform: 'rs', at: sqliteNow() });
    assert.strictEqual(await frozen.run(db), 0, 'the newest minute is not read yet');
    assert.strictEqual(await count('chat_messages', 'id = ?', [late]), 1);
    assert.strictEqual(await frozen.run(db, { now: () => Date.now() + 2 * 60e3 }), 1);
    assert.strictEqual(await count('frozen_rs.chat_messages', 'id = ?', [late]), 1);
    assert.strictEqual(await count('frozen_rs.chat_messages'), 3, 'nothing moved twice');
});

t('a label with no space after it, or a colon, is the platform too: the ingress drops it and the mover takes it', async () => {
    for (const name of ['[RS]Walker', '[robotstreamer]Walker', 'rs:Walker', ' [Rs] Walker']) assert.strictEqual(frozen.gone(null, name), true, name);
    for (const name of ['[Kick]Runner', 'Rsvp', 'rs', 'anon12']) assert.strictEqual(frozen.gone(null, name), false, name);
    assert.strictEqual(frozen.gone(null, '[RS]Walker', viewer.id), false, 'a signed-in person is never a relayed line');
    assert.strictEqual(frozen.gone('youtube', 'rs: a name there'), false, 'a line that names its source is that platform\'s');
    const moved = [await line({ username: '[RS]Walker', message: 'no space' }), await line({ username: 'rs:Walker', message: 'a colon' }),
        await line({ username: ' [robotstreamer]Walker', message: 'long name' })];
    const kept = [await line({ username: '[Kick]Runner', message: 'kick, no space' }), await line({ user_id: viewer.id, username: viewer.username, message: 'rs: a word' }),
        await line({ username: 'rs:Fan', message: 'a YouTube name', platform: 'youtube' })];
    await db.run("INSERT INTO stream_first_chats (chatter_key, channel_user_id) VALUES ('ext:[RS]Walker', ?), ('ext:[Kick]Runner', ?)", [A.id, A.id]);
    assert.strictEqual(await frozen.run(db, { now: () => Date.now() + 2 * 60e3 }), moved.length + 1);
    for (const id of moved) assert.strictEqual(await count('frozen_rs.chat_messages', 'id = ?', [id]), 1, `line ${id} moved`);
    for (const id of kept) assert.strictEqual(await count('chat_messages', 'id = ?', [id]), 1, `line ${id} stays`);
    assert.strictEqual(await count('stream_first_chats', "chatter_key = 'ext:[RS]Walker'"), 0);
    assert.strictEqual(await count('stream_first_chats', "chatter_key = 'ext:[Kick]Runner'"), 1);
});

t.run(() => h && h.close());
