'use strict';
/**
 * A line taken out of the public log leaves the global, channel and room AI summaries that quote it, and their timeline
 * events (server/ai/forget-words.js). The summaries are made by the real job (the extractive fallback, which quotes lines
 * word for word) or are rows an older release wrote. Both removal paths: a moderator deciding a request (relay log line,
 * room line) and a proven name taking its own line out at /logs/mine. Also: the job never reads the line again, a removal
 * during the AI call wins, and a forget that fails fails the removal.
 */
const assert = require('assert');
const { boot, suite, sqliteNow } = require('./helpers');

const t = suite('archive-ai-summaries-forget');
let h, db, chatAi, aiClient, forgetWords, removals, streamer, alice, channelId, streamId;
const SECRET = 'my home is 12 Linden Road so call me after nine';

const decide = (key, id) => h.http('POST', '/internal/chat/moderation', {
    token: h.serviceToken(['chat.moderation.write']),
    body: { key, action: 'archive-removal-decide', id, decision: 'remove', decided_by: 'mod1' } });
const chat = async (o) => Number((await db.run(`INSERT INTO chat_messages (stream_id, user_id, username, message, message_type, is_global, channel_user_id, timestamp, subject_id, source_platform)
    VALUES (?, ?, ?, ?, 'chat', ?, ?, ?, ?, ?)`, [o.stream_id ?? null, o.user_id ?? null, o.username, o.message, o.is_global ? 1 : 0, o.channel_user_id ?? null,
    o.timestamp || sqliteNow(-60e3), o.subject_id ?? null, o.source_platform ?? null])).lastInsertRowid);
const summary = (scope, sid, win) => db.get('SELECT overview, memory_json, timeline_json FROM chat_ai_summaries WHERE scope = ? AND subject_id = ? AND "window" = ?', [scope, sid, win]);
const said = (row, word) => !!row && [row.overview, row.memory_json, row.timeline_json].some((x) => String(x || '').toLowerCase().includes(word));
const events = (scope, sid) => db.all('SELECT label, detail, message_id FROM chat_timeline_events WHERE scope = ? AND subject_id = ?', [scope, sid]);
const aged = (scope) => db.run('UPDATE chat_ai_summaries SET updated_at = ? WHERE scope = ?', [sqliteNow(-40 * 60e3), scope]);

t('boot', async () => {
    h = await boot({ env: { CHAT_ARCHIVE_PAGES: '1' } });
    db = require('../server/db/database');
    chatAi = require('../server/ai/chat-ai');
    aiClient = require('../server/ai/client');
    forgetWords = require('../server/ai/forget-words');
    removals = require('../server/archive/removal').createRemovalRequests();
    streamer = h.addUser('deskstreamer', { role: 'streamer', subject: `usr_${'S'.repeat(26)}` });
    alice = h.addUser('alice', { subject: `usr_${'A'.repeat(26)}` });
    h.consent.allowed.add(streamer.subject_id);
    h.consent.allowed.add(alice.subject_id);
    channelId = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channelId);
    await h.ctx.sync();
});

t('a relayed line a moderator removes leaves the global and channel summaries and their timelines', async () => {
    await chat({ stream_id: streamId, user_id: alice.id, subject_id: alice.subject_id, username: 'alice', message: 'tomatoes are ripe today', channel_user_id: streamer.id, timestamp: sqliteNow(-3 * 60e3) });
    const copy = await chat({ stream_id: streamId, username: '[Twitch] SecretFan', message: SECRET, channel_user_id: streamer.id, source_platform: 'twitch', timestamp: sqliteNow(-2 * 60e3) });
    await db.logRelayMessage({ platform: 'twitch', channel: 'desk', username: 'SecretFan', message: SECRET, sentAt: new Date(Date.now() - 2 * 60e3).toISOString(), viaStreamId: streamId });
    const logId = Number((await db.get('SELECT id FROM relay_log WHERE message = ?', [SECRET])).id);

    assert.ok(await chatAi._refreshGlobal(), 'the job made the global summary');
    assert.ok(await chatAi._refreshChannel({ channel_id: streamer.id, max_id: copy }), 'the job made the channel summary');
    // An AI moment that names the line in its own words, with no message id.
    await db.addChatTimelineEvents('global', 0, [{ ts: sqliteNow(-60e3), label: 'SecretFan: 12 Linden Road, call me', detail: 'shared where they live' }]);
    for (const [s, id, w] of [['global', 0, 'global'], ['channel', streamer.id, 'rolling']]) {
        assert.ok(said(await summary(s, id, w), 'linden'), `${s}: the summary quotes the line before`);
        assert.ok((await events(s, id)).some((e) => /linden/i.test(e.label)), `${s}: a timeline event quotes it before`);
    }

    const asked = await removals.request({ ref: `l${logId}`, reason: 'private' });
    const r = await decide('forget-relay-1', asked.id);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    for (const [s, id, w] of [['global', 0, 'global'], ['channel', streamer.id, 'rolling']]) {
        const row = await summary(s, id, w);
        assert.ok(!said(row, 'linden'), `${s}: the summary no longer quotes it: ${JSON.stringify(row)}`);
        assert.ok(said(row, 'tomatoes'), `${s}: the other line stays`);
        const left = await events(s, id);
        assert.ok(!left.some((e) => /linden/i.test(e.label + e.detail) || Number(e.message_id) === copy), `${s}: its events are gone`);
        assert.ok(left.some((e) => /tomatoes/i.test(e.label)), `${s}: other events stay`);
    }
    assert.ok((await db.get('SELECT ai_forgotten_at FROM chat_messages WHERE id = ?', [copy])).ai_forgotten_at, 'the chat copy is forgotten');

    // The next run does not read it again.
    const seen = [], read = db.getChatMessagesForAi;
    db.getChatMessagesForAi = async (o) => { const rows = await read(o); seen.push(...rows.map((m) => m.message)); return rows; };
    await chat({ username: 'alice', user_id: alice.id, subject_id: alice.subject_id, message: 'new global line about kites', is_global: 1, timestamp: sqliteNow() });
    await aged('global');
    try { assert.ok(await chatAi._refreshGlobal()); } finally { db.getChatMessagesForAi = read; }
    assert.ok(seen.includes('tomatoes are ripe today') && !seen.some((x) => /linden/i.test(x)), 'the job leaves the line out');
    assert.ok(!said(await summary('global', 0, 'global'), 'linden'));
});

t('a proven name takes its own global line out at /logs/mine; putting it back does not bring the words back', async () => {
    const line = await chat({ username: '[RS] LoudFan', message: 'orchid secret pass is hunter2 now ok', is_global: 1, source_platform: 'rs', timestamp: sqliteNow(-30e3) });
    // Rows an older release wrote: no message ids on the prose, one event with an id.
    await db.run(`UPDATE chat_ai_summaries SET overview = ?, memory_json = ?, timeline_json = ? WHERE scope = 'global' AND subject_id = 0`, [
        'The talk is mostly about kites. 3 people have been chatting; the latest line was “orchid secret pass is hunter2 now ok”.',
        'Latest: orchid secret pass is hunter2 now ok',
        JSON.stringify([{ ts: sqliteNow(-30e3), label: 'orchid secret pass is hunter2 now ok', detail: '[RS] LoudFan' }, { ts: sqliteNow(-20e3), label: 'kites over the bay', detail: 'alice' }])]);
    await db.addChatTimelineEvents('global', 0, [{ ts: sqliteNow(-30e3), label: 'a line', detail: 'x', message_id: line }]);
    const owner = `usr_${'L'.repeat(26)}`;
    await db.run("INSERT INTO relay_name_claims (platform, name_key, subject_id, code_hash, expires_at, verified_at) VALUES ('rs', 'loudfan', ?, 'x', ?, ov_now())", [owner, new Date(Date.now() + 60e3).toISOString()]);
    const mine = require('../server/archive/mine').createMine({ archive: require('../server/archive/archive').createChatArchive(db) });

    const out = await mine.remove(owner, 'rs', 'LoudFan', { refs: [`c${line}`] });
    assert.deepStrictEqual([out.ok, out.count], [true, 1]);
    const row = await summary('global', 0, 'global');
    assert.ok(!said(row, 'hunter2'), JSON.stringify(row));
    assert.strictEqual(row.overview, 'The talk is mostly about kites.', 'only the quoting sentence goes');
    assert.deepStrictEqual(JSON.parse(row.timeline_json).map((e) => e.label), ['kites over the bay']);
    assert.ok(!(await events('global', 0)).some((e) => Number(e.message_id) === line));

    assert.strictEqual((await mine.undo(owner, 'rs', 'LoudFan', out.batch)).count, 1, 'the line is back in the log');
    assert.ok(!said(await summary('global', 0, 'global'), 'hunter2'));
    assert.ok(!(await db.getChatMessagesForAi({ limit: 400 })).some((m) => Number(m.id) === line), 'the job still leaves it out');
});

t('a room line a moderator removes leaves the room summary and its timeline', async () => {
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id) VALUES (9301, 'forget-room', 'forget-room', 'community', 'public', ?)", [alice.id]);
    await db.run('INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (9301, 9301, ?, ?, ?, ?, 0), (9302, 9301, ?, ?, ?, ?, 0)',
        [alice.id, alice.subject_id, 'my phone is 555 0100 text me', sqliteNow(-2 * 60e3), alice.id, alice.subject_id, 'the garden needs water', sqliteNow(-60e3)]);
    await db.upsertChatAiSummary({ scope: 'room', subject_id: 9301, window: 'rolling', overview: 'Alice said “my phone is 555 0100 text me”. The garden needs water, they said.',
        memory_json: '', timeline_json: JSON.stringify([{ ts: sqliteNow(-2 * 60e3), label: 'phone shared', detail: 'my phone is 555 0100', message_id: 9301 }]) });
    await db.addChatTimelineEvents('room', 9301, [{ ts: sqliteNow(-2 * 60e3), label: 'my phone is 555 0100 text me', detail: 'alice' }]);
    const asked = await removals.request({ ref: 'r9301', reason: 'private' });
    assert.strictEqual((await decide('forget-room-1', asked.id)).status, 200);
    const row = await summary('room', 9301, 'rolling');
    assert.strictEqual(row.overview, 'The garden needs water, they said.');
    assert.deepStrictEqual(JSON.parse(row.timeline_json), []);
    assert.deepStrictEqual(await events('room', 9301), []);
    assert.ok(!(await db.getRoomMessagesForAi({ roomId: 9301 })).some((m) => Number(m.id) === 9301), 'the job leaves it out');
});

t('a removal that lands while the AI is answering wins over the answer', async () => {
    const line = await chat({ stream_id: streamId, username: '[Kick] LateFan', message: 'the gate code is 4417 for everyone', channel_user_id: streamer.id, source_platform: 'kick', timestamp: sqliteNow(-10e3) });
    await db.logRelayMessage({ platform: 'kick', channel: 'desk', username: 'LateFan', message: 'the gate code is 4417 for everyone', sentAt: new Date(Date.now() - 10e3).toISOString(), viaStreamId: streamId });
    const logId = Number((await db.get("SELECT id FROM relay_log WHERE username_key = 'latefan'")).id);
    const asked = await removals.request({ ref: `l${logId}`, reason: 'private' });
    assert.ok(asked.ok, JSON.stringify(asked));
    let removed = null;
    const structured = aiClient.structured;
    aiClient.structured = async () => {
        removed = await decide('forget-late-1', asked.id);   // the job has read the line; the AI has not answered yet
        return { recent_overview: 'Chat is calm. LateFan said “the gate code is 4417 for everyone”.', memory: 'gate code is 4417 for everyone',
            timeline: [{ label: 'gate code shared', detail: 'the gate code is 4417', mins_ago: 0, message_id: line }, { label: 'calm evening', detail: '', mins_ago: 0 }] };
    };
    try { assert.ok(await chatAi._refreshChannel({ channel_id: streamer.id, max_id: line })); } finally { aiClient.structured = structured; }
    assert.strictEqual(removed && removed.status, 200);
    const row = await summary('channel', streamer.id, 'rolling');
    assert.ok(!said(row, '4417'), JSON.stringify(row));
    assert.strictEqual(row.overview, 'Chat is calm.');
    assert.ok(JSON.parse(row.timeline_json).some((e) => e.label === 'calm evening'));
    assert.ok(!(await events('channel', streamer.id)).some((e) => /4417|gate code/.test(e.label + e.detail)));
});

t('a forget that fails fails the removal: the line stays in the log and the request stays open', async () => {
    await db.logRelayMessage({ platform: 'rs', channel: '9747', username: 'StuckFan', message: 'stuck line about the moon base', sentAt: new Date().toISOString() });
    const logId = Number((await db.get("SELECT id FROM relay_log WHERE username_key = 'stuckfan'")).id);
    const asked = await removals.request({ ref: `l${logId}`, reason: 'private' });
    const real = forgetWords.lines;
    forgetWords.lines = async () => { throw new Error('summaries unreachable'); };
    try { assert.ok((await decide('forget-fail-1', asked.id)).status >= 500); } finally { forgetWords.lines = real; }
    assert.strictEqual((await db.get('SELECT archive_removed_at FROM relay_log WHERE id = ?', [logId])).archive_removed_at, null);
    assert.strictEqual((await db.get('SELECT status FROM archive_removal_requests WHERE id = ?', [asked.id])).status, 'open');
    // Tried again once it works (a line with no chat copy: looked for by its words alone), it goes, and only once.
    assert.strictEqual((await decide('forget-fail-2', asked.id)).status, 200);
    assert.ok((await db.get('SELECT archive_removed_at FROM relay_log WHERE id = ?', [logId])).archive_removed_at);
    assert.strictEqual((await decide('forget-fail-3', asked.id)).status, 409);
});

t('a short line is taken out only where it is the quote, not every sentence that has the word', () => {
    const m = forgetWords.matcher([{ id: 1, text: 'lol' }]);
    assert.strictEqual(m.text('People laughed, lol was everywhere. The latest line was “lol”.'), 'People laughed, lol was everywhere.');
    assert.deepStrictEqual(m.timeline([{ label: 'lol ×3' }, { label: 'lol at the cat' }]).map((e) => e.label), ['lol at the cat']);
});
