'use strict';
/**
 * How far a delete's forgetting reaches (server/ai/forget-words.js, server/db/database.js _forgetDeleted):
 * - a purge of more lines than a call takes arguments still forgets them;
 * - lines a release before this one deleted are forgotten once at boot (catchUpDeleted), a held or expired line is not;
 * - the writer's own AI notes go with the line (an account's, a relayed name's, an anon's), and an anon's notes the AI is
 *   writing while one of the lines it read is deleted are not kept;
 * - a room line taken back because Media would not keep its file leaves the room summary an AI pass made meanwhile;
 * - a line edited and then deleted leaves the summaries that quoted it before the edit, also while the AI is answering;
 * - the boot catch-up of lines an older release deleted takes their writers' AI notes too.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite, sqliteNow } = require('./helpers');

const t = suite('delete-forgets-words-reach');
let h, db, chatAi, aiClient, forgetWords, rooms, edits, admin, alice, streamer, channelId, streamId;

const chat = async (o) => Number((await db.run(`INSERT INTO chat_messages (stream_id, user_id, username, message, message_type, is_global, channel_user_id, timestamp, subject_id, source_platform, anon_id)
    VALUES (?, ?, ?, ?, 'chat', ?, ?, ?, ?, ?, ?)`, [o.stream_id ?? null, o.user_id ?? null, o.username, o.message, o.is_global ? 1 : 0, o.channel_user_id ?? null,
    o.timestamp || sqliteNow(-60e3), o.subject_id ?? null, o.source_platform ?? null, o.anon_id ?? null])).lastInsertRowid);
const summary = (scope, sid, win = 'rolling') => db.get('SELECT overview, memory_json, timeline_json FROM chat_ai_summaries WHERE scope = ? AND subject_id = ? AND "window" = ?', [scope, sid, win]);
const said = (row, word) => !!row && [row.overview, row.memory_json, row.timeline_json].some((x) => String(x || '').toLowerCase().includes(word));
const ingress = (key, body) => h.http('POST', '/internal/chat/moderation', { token: h.serviceToken(['chat.moderation.write']), body: { key, deleted_by: admin.id, ...body } });
const profile = (scope, sid, text) => db.upsertChatAiSummary({ scope, subject_id: sid, window: 'rolling',
    overview: JSON.stringify({ today: `Said “${text}”.`, alltime: 'Chats about kites.', has_24h: true }), memory_json: `Latest: ${text}`, timeline_json: '[]' });

t('boot', async () => {
    h = await boot({});
    db = require('../server/db/database');
    chatAi = require('../server/ai/chat-ai');
    aiClient = require('../server/ai/client');
    forgetWords = require('../server/ai/forget-words');
    rooms = require('../server/rooms/rooms');
    edits = require('../server/chat/message-edits');
    admin = h.addUser('reachadmin', { role: 'admin' });
    streamer = h.addUser('reachstreamer', { role: 'streamer', subject: `usr_${'R'.repeat(26)}` });
    alice = h.addUser('reachalice', { subject: `usr_${'S'.repeat(26)}` });
    h.consent.allowed.add(streamer.subject_id);
    h.consent.allowed.add(alice.subject_id);
    channelId = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channelId);
    await h.ctx.sync();
});

t('lines a release before this one deleted are forgotten once at boot; a held line and an expired one are not', async () => {
    const old = await chat({ stream_id: streamId, username: '[Twitch] OldFan', message: 'my address is 9 Birch Close come by', channel_user_id: streamer.id, source_platform: 'twitch' });
    const held = await chat({ stream_id: streamId, username: '[Twitch] HeldFan', message: 'held words about the copper kettle 61', channel_user_id: streamer.id, source_platform: 'twitch' });
    const expired = await chat({ stream_id: streamId, username: '[Twitch] GoneFan', message: '', channel_user_id: streamer.id, source_platform: 'twitch' });
    await db.upsertChatAiSummary({ scope: 'channel', subject_id: streamer.id, window: 'rolling', overview: 'People talk about kites. Someone said “my address is 9 Birch Close come by”. HeldFan said “held words about the copper kettle 61”.',
        memory_json: 'Latest: my address is 9 Birch Close come by', timeline_json: '[]' });
    // As an older release left them: deleted (or held back) without a word to the summaries.
    await db.run('UPDATE chat_messages SET is_deleted = 1, deleted_at = ov_now() WHERE id = ANY(?)', [[old, expired]]);
    await db.run("UPDATE chat_messages SET is_deleted = 1, held = 'spam' WHERE id = ?", [held]);
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id) VALUES (9510, 'reach-9510', 'reach-9510', 'community', 'public', ?)", [alice.id]);
    await db.run("INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (9510, 9510, ?, ?, 'the door code is 7718 at the back', ?, 1)",
        [alice.id, alice.subject_id, sqliteNow(-60e3)]);
    await db.upsertChatAiSummary({ scope: 'room', subject_id: 9510, window: 'rolling', overview: 'Talk about hedges. Someone said “the door code is 7718 at the back”.', memory_json: '', timeline_json: '[]' });
    await db.run("INSERT INTO room_memory (room_id, text) VALUES (9510, 'the door code is 7718 at the back')");

    assert.strictEqual(await forgetWords.catchUpDeleted(db), 2, 'the deleted chat line and the deleted room line');
    const ch = await summary('channel', streamer.id);
    assert.ok(!said(ch, 'birch'), JSON.stringify(ch));
    assert.ok(said(ch, 'kites') && said(ch, 'copper kettle'), 'the rest, and the held line, stay');
    assert.ok(!said(await summary('room', 9510), '7718'));
    assert.ok(!(await db.all('SELECT text FROM room_memory WHERE room_id = 9510 AND removed_at IS NULL')).some((m) => /7718/.test(m.text)), 'nor the room memory');
    const stamped = await db.all('SELECT id, ai_forgotten_at FROM chat_messages WHERE id = ANY(?) ORDER BY id', [[old, held, expired]]);
    assert.deepStrictEqual(stamped.map((r) => !!r.ai_forgotten_at), [true, false, false]);
    assert.strictEqual(await forgetWords.catchUpDeleted(db), 0, 'once');
});

t("a moderator's delete takes the writer's AI notes with the line: an account's, a relayed name's, an anon's", async () => {
    const mine = await chat({ stream_id: streamId, user_id: alice.id, subject_id: alice.subject_id, username: 'reachalice', message: 'my phone is 0412 555 019 call me', channel_user_id: streamer.id });
    await profile('user', alice.id, 'my phone is 0412 555 019 call me');
    const ru = Number((await db.get("INSERT INTO relay_users (platform, username, display_name, message_count) VALUES ('twitch', 'notesfan', 'NotesFan', 9) RETURNING id")).id);
    const relayed = await chat({ stream_id: streamId, username: '[Twitch] NotesFan', message: 'my locker is 88 at the north pool', channel_user_id: streamer.id, source_platform: 'twitch' });
    await profile('relay', ru, 'my locker is 88 at the north pool');
    const anon = await chat({ stream_id: streamId, username: 'anon4411', anon_id: 'anon4411', message: 'my bike lock is 3141 behind the shed', channel_user_id: streamer.id });
    await profile('anon', 4411, 'my bike lock is 3141 behind the shed');
    for (const [k, id] of [['reach-n1', mine], ['reach-n2', relayed], ['reach-n3', anon]]) {
        const r = await ingress(k, { action: 'delete-message', id });
        assert.strictEqual(r.status, 200, r.text);
    }
    assert.strictEqual(await summary('user', alice.id), undefined, "the account's notes go");
    assert.strictEqual(await summary('relay', ru), undefined, "the relayed name's notes go");
    assert.strictEqual(await summary('anon', 4411), undefined, "the anon's notes go");
    assert.ok((await db.get('SELECT ai_notes_from FROM relay_users WHERE id = ?', [ru])).ai_notes_from, 'the name makes notes only from lines after');
});

t("an anon's line deleted while the AI writes its notes keeps the notes from being written", async () => {
    for (let i = 0; i < 3; i++) await chat({ stream_id: streamId, username: 'anon4422', anon_id: 'anon4422', message: `kite talk number ${i} today`, channel_user_id: streamer.id, timestamp: sqliteNow(-(5 - i) * 60e3) });
    const secret = await chat({ stream_id: streamId, username: 'anon4422', anon_id: 'anon4422', message: 'the safe code is 2207 in the hall', channel_user_id: streamer.id, timestamp: sqliteNow(-60e3) });
    const structured = aiClient.structured;
    aiClient.structured = async () => {
        assert.strictEqual((await ingress('reach-anon-late', { action: 'delete-message', id: secret })).status, 200);   // read, not yet answered
        return { overview_24h: 'Said “the safe code is 2207 in the hall”.', overview_alltime: 'Kites.', memory: 'safe code is 2207 in the hall', timeline: [] };
    };
    try { await chatAi._refreshAnon('anon4422'); } finally { aiClient.structured = structured; }
    assert.ok(!said(await summary('anon', 4422), '2207'), JSON.stringify(await summary('anon', 4422)));
});

t('a room line taken back because Media would not keep its file leaves the summary an AI pass made meanwhile', async () => {
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id) VALUES (9520, 'reach-9520', 'reach-9520', 'community', 'public', ?)", [alice.id]);
    await db.run("INSERT INTO room_members (room_id, user_id, role) VALUES (9520, ?, 'owner') ON CONFLICT DO NOTHING", [alice.id]);
    await db.upsertChatAiSummary({ scope: 'room', subject_id: 9520, window: 'rolling', overview: 'Talk about hedges.', memory_json: '', timeline_json: '[]' });
    const att = `att_${ids.ulid()}`;
    const text = 'the garage code is 4096 for tonight';
    require('../server/media/attachments')._setFetch(async (url, opts) => {
        const answer = (status, body) => ({ ok: status < 400, status, json: async () => body });
        if (opts.method === 'POST' && /\/keep$/.test(new URL(url).pathname)) {
            // The line is stored and readable: an AI pass quotes it before Media answers.
            await db.upsertChatAiSummary({ scope: 'room', subject_id: 9520, window: 'rolling', overview: `Talk about hedges. Someone said “${text}”.`, memory_json: `Latest: ${text}`, timeline_json: '[]' });
            return answer(500, { detail: 'down' });
        }
        if (opts.method === 'DELETE') return answer(204, {});
        return answer(200, { id: att, kind: 'image', name: 'p.png', size: 3, mime: 'image/png', url: `https://openvibe.media/a/${att}/p.png` });
    });
    const room = await rooms.byId(9520);
    await assert.rejects(rooms.post(room, alice, text, { attachments: [{ media_attachment_id: att }] }), (e) => e.code === 'rooms.attachment_keep_failed');
    const row = await summary('room', 9520);
    assert.ok(!said(row, '4096'), JSON.stringify(row));
    assert.ok(said(row, 'hedges'));
});

t('a purge of more lines than a call takes arguments still forgets them (no RangeError, so the delete is not rolled back)', async () => {
    // A purge of a big range or of a prolific writer hands lines() every purged line of a scope; 150 000 is past what
    // Math.min(...lines) takes. The purge itself runs lines() in its transaction, so a throw here would undo the delete.
    const text = 'my flat is 3B at 70 Quay Street';
    await db.upsertChatAiSummary({ scope: 'channel', subject_id: 9530, window: 'rolling', overview: `People talk about kites. Someone said “${text}”.`, memory_json: '', timeline_json: '[]' });
    const many = Array.from({ length: 150000 }, (_, i) => ({ id: 5_000_000 + i, text: `flood ${i}`, ts: sqliteNow(-45 * 60e3) }));
    many.push({ id: 6_000_000, text, ts: sqliteNow(-44 * 60e3) });
    await db.transaction(() => forgetWords.scrub(db, 'channel', 9530, many));
    const row = await summary('channel', 9530);
    assert.ok(!said(row, 'quay'), JSON.stringify(row));
    assert.ok(said(row, 'kites'));
});

t('a line edited and then deleted leaves the channel summary that quoted it before the edit', async () => {
    await chat({ stream_id: streamId, user_id: streamer.id, subject_id: streamer.subject_id, username: 'reachstreamer', message: 'tomatoes are ripe today', channel_user_id: streamer.id, timestamp: sqliteNow(-3 * 60e3) });
    const line = await chat({ stream_id: streamId, user_id: alice.id, subject_id: alice.subject_id, username: 'reachalice', message: 'my home is 12 Linden Road so call me after nine', channel_user_id: streamer.id, timestamp: sqliteNow(-2 * 60e3) });
    assert.ok(await chatAi._refreshChannel({ channel_id: streamer.id, max_id: line }), 'the job made the channel summary');
    assert.ok(said(await summary('channel', streamer.id), 'linden'), 'the job quoted the line');
    await edits.edit(line, alice, 'never mind');
    const r = await ingress('reach-edited', { action: 'delete-message', id: line });
    assert.strictEqual(r.status, 200, r.text);
    const row = await summary('channel', streamer.id);
    assert.ok(!said(row, 'linden'), JSON.stringify(row));
    assert.ok(!said(await summary('global', 0), 'linden'), 'nor Global');
});

t('a line the AI read, then edited and deleted while it answers, is not written back', async () => {
    const line = await chat({ stream_id: streamId, user_id: alice.id, subject_id: alice.subject_id, username: 'reachalice', message: 'the gate code is 5523 for everyone', channel_user_id: streamer.id, timestamp: sqliteNow(-10e3) });
    let removed = null;
    const structured = aiClient.structured;
    aiClient.structured = async () => {
        await edits.edit(line, alice, 'oops not here');   // read as it was; edited and deleted before the AI answers
        removed = await ingress('reach-edited-late', { action: 'delete-message', id: line });
        return { recent_overview: 'Chat is calm. Alice said “the gate code is 5523 for everyone”.', memory: 'gate code is 5523 for everyone', timeline: [{ label: 'calm evening', detail: '', mins_ago: 0 }] };
    };
    try { assert.ok(await chatAi._refreshChannel({ channel_id: streamer.id, max_id: line })); } finally { aiClient.structured = structured; }
    assert.strictEqual(removed && removed.status, 200, removed && removed.text);
    const row = await summary('channel', streamer.id);
    assert.ok(!said(row, '5523'), JSON.stringify(row));
});

t('a room line edited and then deleted leaves the room summary and memory that quoted it before the edit', async () => {
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id) VALUES (9540, 'reach-9540', 'reach-9540', 'community', 'public', ?)", [alice.id]);
    await db.run("INSERT INTO room_members (room_id, user_id, role) VALUES (9540, ?, 'owner') ON CONFLICT DO NOTHING", [alice.id]);
    const room = await rooms.byId(9540);
    const text = 'the shed code is 6620 near the pond';
    const posted = await rooms.post(room, alice, text);
    const id = Number(posted.id || (posted.message && posted.message.id));
    await db.upsertChatAiSummary({ scope: 'room', subject_id: 9540, window: 'rolling', overview: `Talk about hedges. Someone said “${text}”.`, memory_json: '', timeline_json: '[]' });
    await db.run('INSERT INTO room_memory (room_id, text) VALUES (9540, ?)', [text]);
    await rooms.editMessage(room, alice, id, 'wrong room sorry');
    await rooms.deleteMessage(room, alice, id);
    const row = await summary('room', 9540);
    assert.ok(!said(row, '6620'), JSON.stringify(row));
    assert.ok(said(row, 'hedges'));
    assert.ok(!(await db.all('SELECT text FROM room_memory WHERE room_id = 9540 AND removed_at IS NULL')).some((m) => /6620/.test(m.text)), 'nor the room memory');
});

t("the boot catch-up of lines an older release deleted takes their writers' AI notes too", async () => {
    const bob = h.addUser('reachbob', { subject: `usr_${'T'.repeat(26)}` });
    h.consent.allowed.add(bob.subject_id);
    await h.ctx.sync();
    const mine = await chat({ stream_id: streamId, user_id: bob.id, subject_id: bob.subject_id, username: 'reachbob', message: 'my locker code is 5521 at the gym', channel_user_id: streamer.id });
    await profile('user', bob.id, 'my locker code is 5521 at the gym');
    const ru = Number((await db.get("INSERT INTO relay_users (platform, username, display_name, message_count) VALUES ('kick', 'oldnotes', 'OldNotes', 9) RETURNING id")).id);
    const relayed = await chat({ stream_id: streamId, username: '[Kick] OldNotes', message: 'my van is parked at 14 Elm Row tonight', channel_user_id: streamer.id, source_platform: 'kick' });
    await profile('relay', ru, 'my van is parked at 14 Elm Row tonight');
    const anon = await chat({ stream_id: streamId, username: 'anon4433', anon_id: 'anon4433', message: 'my spare key is under pot 27', channel_user_id: streamer.id });
    await profile('anon', 4433, 'my spare key is under pot 27');
    // As an older release left them: deleted without a word to any AI note.
    await db.run('UPDATE chat_messages SET is_deleted = 1, deleted_at = ov_now() WHERE id = ANY(?)', [[mine, relayed, anon]]);
    assert.strictEqual(await forgetWords.catchUpDeleted(db), 3);
    assert.strictEqual(await summary('user', bob.id), undefined, "the account's notes go");
    assert.strictEqual(await summary('relay', ru), undefined, "the relayed name's notes go");
    assert.strictEqual(await summary('anon', 4433), undefined, "the anon's notes go");
});
