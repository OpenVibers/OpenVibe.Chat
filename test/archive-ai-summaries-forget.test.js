'use strict';
/**
 * A line taken out of the public log leaves the global, channel and room AI summaries that quote it, and their timeline
 * events (server/ai/forget-words.js). The summaries are made by the real job (the extractive fallback, which quotes lines
 * word for word) or are rows an older release wrote. Both removal paths: a moderator deciding a request (relay log line,
 * room line) and a proven name taking its own line out at /logs/mine. Also: the job never reads the line again (nor a
 * relayed line's chat copy that lands after the removal or the put-back), a removal during the AI call wins, a forget that
 * fails fails the removal, the extractive "Latest:" memory and the room's memory entries lose the line, and lines taken out
 * before this release are forgotten once by the boot catch-up.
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
    // Global reads public Global lines only (server/chat/global-timeline.js): the same talk, and the line's Global copy, there.
    await chat({ user_id: alice.id, subject_id: alice.subject_id, username: 'alice', message: 'tomatoes are ripe today', is_global: 1, timestamp: sqliteNow(-3 * 60e3) });
    const globalCopy = await chat({ stream_id: streamId, username: '[Twitch] SecretFan', message: SECRET, is_global: 1, source_platform: 'twitch', timestamp: sqliteNow(-2 * 60e3) });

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
        assert.ok(!left.some((e) => /linden/i.test(e.label + e.detail) || [copy, globalCopy].includes(Number(e.message_id))), `${s}: its events are gone`);
        assert.ok(left.some((e) => /tomatoes/i.test(e.label)), `${s}: other events stay`);
    }
    for (const id of [copy, globalCopy]) assert.ok((await db.get('SELECT ai_forgotten_at FROM chat_messages WHERE id = ?', [id])).ai_forgotten_at, 'the chat copies are forgotten');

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
    const line = await chat({ username: '[Twitch] LoudFan', message: 'orchid secret pass is hunter2 now ok', is_global: 1, source_platform: 'twitch', timestamp: sqliteNow(-30e3) });
    // Rows an older release wrote: no message ids on the prose, one event with an id.
    await db.run(`UPDATE chat_ai_summaries SET overview = ?, memory_json = ?, timeline_json = ? WHERE scope = 'global' AND subject_id = 0`, [
        'The talk is mostly about kites. 3 people have been chatting; the latest line was “orchid secret pass is hunter2 now ok”.',
        'Latest: orchid secret pass is hunter2 now ok',
        JSON.stringify([{ ts: sqliteNow(-30e3), label: 'orchid secret pass is hunter2 now ok', detail: '[Twitch] LoudFan' }, { ts: sqliteNow(-20e3), label: 'kites over the bay', detail: 'alice' }])]);
    await db.addChatTimelineEvents('global', 0, [{ ts: sqliteNow(-30e3), label: 'a line', detail: 'x', message_id: line }]);
    const owner = `usr_${'L'.repeat(26)}`;
    await db.run("INSERT INTO relay_name_claims (platform, name_key, subject_id, code_hash, expires_at, verified_at) VALUES ('twitch', 'loudfan', ?, 'x', ?, ov_now())", [owner, new Date(Date.now() + 60e3).toISOString()]);
    const mine = require('../server/archive/mine').createMine({ archive: require('../server/archive/archive').createChatArchive(db) });

    const out = await mine.remove(owner, 'twitch', 'LoudFan', { refs: [`c${line}`] });
    assert.deepStrictEqual([out.ok, out.count], [true, 1]);
    const row = await summary('global', 0, 'global');
    assert.ok(!said(row, 'hunter2'), JSON.stringify(row));
    assert.strictEqual(row.overview, 'The talk is mostly about kites.', 'only the quoting sentence goes');
    assert.deepStrictEqual(JSON.parse(row.timeline_json).map((e) => e.label), ['kites over the bay']);
    assert.ok(!(await events('global', 0)).some((e) => Number(e.message_id) === line));

    assert.strictEqual((await mine.undo(owner, 'twitch', 'LoudFan', out.batch)).count, 1, 'the line is back in the log');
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
    await db.logRelayMessage({ platform: 'twitch', channel: '9747', username: 'StuckFan', message: 'stuck line about the moon base', sentAt: new Date().toISOString() });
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

t('a chat copy of a removed relay line that lands after the removal is never read by the job', async () => {
    const TEXT = 'my locker combo is 31 07 22 do not share';
    await db.logRelayMessage({ platform: 'kick', channel: 'desk', username: 'LateCopy', message: TEXT, sentAt: new Date(Date.now() - 20e3).toISOString(), viaStreamId: streamId });
    const logId = Number((await db.get("SELECT id FROM relay_log WHERE username_key = 'latecopy'")).id);
    const asked = await removals.request({ ref: `l${logId}`, reason: 'private' });
    assert.strictEqual((await decide('forget-latecopy-1', asked.id)).status, 200);
    // Live's relay retries: the line's chat copy in Global lands only now, after the line left the log.
    const copy = await chat({ username: '[Kick] LateCopy', message: TEXT, is_global: 1, source_platform: 'kick', timestamp: sqliteNow() });
    assert.ok(!(await db.getChatMessagesForAi({ limit: 2000 })).some((m) => Number(m.id) === copy), 'the job does not read the late copy');
    await chat({ username: 'alice', user_id: alice.id, subject_id: alice.subject_id, message: 'kites again after lunch', is_global: 1, timestamp: sqliteNow() });
    await aged('global');
    assert.ok(await chatAi._refreshGlobal());
    assert.ok(!said(await summary('global', 0, 'global'), 'locker'), 'the global summary does not quote it');
    assert.ok(!(await events('global', 0)).some((e) => /locker/i.test(e.label + e.detail)), 'nor its timeline');
});

t('a relay line a proven name takes out and puts back stays forgotten, also for a chat copy that lands after', async () => {
    const TEXT = 'the spare key sits under the 3rd blue pot';
    await db.logRelayMessage({ platform: 'twitch', channel: '9747', username: 'LoudFan', message: TEXT, sentAt: new Date(Date.now() - 15e3).toISOString() });
    const logId = Number((await db.get('SELECT id FROM relay_log WHERE message = ?', [TEXT])).id);
    const owner = `usr_${'L'.repeat(26)}`;
    const mine = require('../server/archive/mine').createMine({ archive: require('../server/archive/archive').createChatArchive(db) });
    const out = await mine.remove(owner, 'twitch', 'LoudFan', { refs: [`l${logId}`] });
    assert.deepStrictEqual([out.ok, out.count], [true, 1]);
    assert.strictEqual((await mine.undo(owner, 'twitch', 'LoudFan', out.batch)).count, 1, 'the line is back in the log');
    const copy = await chat({ username: '[Twitch] LoudFan', message: TEXT, is_global: 1, source_platform: 'twitch', timestamp: sqliteNow() });
    assert.ok(!(await db.getChatMessagesForAi({ limit: 2000 })).some((m) => Number(m.id) === copy), 'the job does not read the copy');
    await chat({ username: 'alice', user_id: alice.id, subject_id: alice.subject_id, message: 'kites at dusk are best', is_global: 1, timestamp: sqliteNow() });
    await aged('global');
    assert.ok(await chatAi._refreshGlobal());
    assert.ok(!said(await summary('global', 0, 'global'), 'spare key'));
});

const room = async (id, lines) => {
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id) VALUES (?, ?, ?, 'community', 'public', ?)", [id, `forget-${id}`, `forget-${id}`, alice.id]);
    for (const [i, text] of lines.entries()) {
        await db.run('INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (?, ?, ?, ?, ?, ?, 0)',
            [id + i, id, alice.id, alice.subject_id, text, sqliteNow(-(lines.length - i) * 60e3)]);
    }
    return { id, slug: `forget-${id}` };
};

t('a line with no telling run of words leaves the "Latest:" memory the job wrote from it', async () => {
    const r = await room(9320, ['my bank pin is 8841 lol', 'the garden needs water']);
    assert.ok(await chatAi._refreshRoom(r));
    assert.ok(said(await summary('room', 9320, 'rolling'), '8841'), 'the job quoted it');
    const asked = await removals.request({ ref: 'r9320', reason: 'private' });
    assert.strictEqual((await decide('forget-pin-1', asked.id)).status, 200);
    const row = await summary('room', 9320, 'rolling');
    assert.ok(!said(row, '8841'), JSON.stringify(row));
    assert.ok(said(row, 'garden'), 'the other line stays');
});

t('a removed room line does not come back from the room memory on the next run', async () => {
    const r = await room(9330, [SECRET, 'the hedge wants trimming']);
    assert.ok(await chatAi._refreshRoom(r));
    assert.ok((await db.all('SELECT text FROM room_memory WHERE room_id = 9330 AND removed_at IS NULL')).some((m) => /linden/i.test(m.text)), 'the job remembered it');
    const asked = await removals.request({ ref: 'r9330', reason: 'private' });
    assert.strictEqual((await decide('forget-memory-1', asked.id)).status, 200);
    assert.ok(!said(await summary('room', 9330, 'rolling'), 'linden'));
    // The next run, ten minutes on: the removal is no longer the job's news.
    await db.run("UPDATE room_messages SET archive_removed_at = ?, ai_forgotten_at = ? WHERE id = 9330", [sqliteNow(-10 * 60e3), sqliteNow(-10 * 60e3)]);
    await db.run("INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (9332, 9330, ?, ?, 'the roses are out', ?, 0)", [alice.id, alice.subject_id, sqliteNow()]);
    assert.ok(await chatAi._refreshRoom(r));
    const row = await summary('room', 9330, 'rolling');
    assert.ok(!said(row, 'linden'), JSON.stringify(row));
    assert.ok(!(await db.all('SELECT text FROM room_memory WHERE room_id = 9330 AND removed_at IS NULL')).some((m) => /linden/i.test(m.text)), 'nor is it kept in the room memory');
});

const activeMemory = (roomId) => db.all('SELECT text FROM room_memory WHERE room_id = ? AND removed_at IS NULL ORDER BY id', [roomId]);

t('a line with a full stop of its own leaves the "Latest:" memory, the room memory and the next run', async () => {
    const PIN = 'haha lol. my pin is 8841';
    const r = await room(9340, [PIN, 'the garden needs water']);
    assert.ok(await chatAi._refreshRoom(r));
    assert.ok(said(await summary('room', 9340, 'rolling'), '8841'), 'the job quoted it');
    assert.ok((await activeMemory(9340)).some((m) => /8841/.test(m.text)), 'the room memory kept it (as one entry per sentence)');
    const asked = await removals.request({ ref: 'r9340', reason: 'private' });
    assert.strictEqual((await decide('forget-dot-1', asked.id)).status, 200);
    const row = await summary('room', 9340, 'rolling');
    assert.ok(!said(row, '8841') && !said(row, 'haha lol'), JSON.stringify(row));
    assert.ok(said(row, 'garden'), 'the other line stays');
    assert.ok(!(await activeMemory(9340)).some((m) => /8841|haha lol/i.test(m.text)), JSON.stringify(await activeMemory(9340)));
    // The next run, ten minutes on: nothing it carries over brings the pin back.
    await db.run('UPDATE room_messages SET archive_removed_at = ?, ai_forgotten_at = ? WHERE id = 9340', [sqliteNow(-10 * 60e3), sqliteNow(-10 * 60e3)]);
    await db.run("INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (9342, 9340, ?, ?, 'the tulips are early', ?, 0)", [alice.id, alice.subject_id, sqliteNow()]);
    assert.ok(await chatAi._refreshRoom(r));
    assert.ok(!said(await summary('room', 9340, 'rolling'), '8841'));
    assert.ok(!(await activeMemory(9340)).some((m) => /8841/.test(m.text)));
});

t('a line with a full stop of its own, removed while the AI is answering, is not written', async () => {
    const r = await room(9350, ['haha lol. my pin is 5530', 'the fern wants shade']);
    const asked = await removals.request({ ref: 'r9350', reason: 'private' });
    let removed = null;
    const structured = aiClient.structured;
    aiClient.structured = async () => {
        removed = await decide('forget-dot-late-1', asked.id);   // the job has read the line; the AI has not answered yet
        return { recent_overview: 'Plants are the talk. The latest line was haha lol. My pin is 5530.', memory: 'Ferns like shade. Latest: haha lol. my pin is 5530',
            timeline: [{ label: 'fern care', detail: '', mins_ago: 0 }] };
    };
    try { assert.ok(await chatAi._refreshRoom(r)); } finally { aiClient.structured = structured; }
    assert.strictEqual(removed && removed.status, 200);
    const row = await summary('room', 9350, 'rolling');
    assert.strictEqual(row.overview, 'Plants are the talk.');
    assert.strictEqual(row.memory_json, 'Ferns like shade.');
    assert.deepStrictEqual((await activeMemory(9350)).map((m) => m.text), ['Ferns like shade.']);
});

t('a line with a full stop of its own is found across sentences, clipped, and in the memory as the job reads it back', () => {
    const m = forgetWords.matcher([{ id: 1, text: 'haha lol. my pin is 8841' }]);
    assert.strictEqual(m.text('Latest: haha lol. my pin is 8841'), '');
    assert.strictEqual(m.text('Kites are up. Latest: haha lol. my pin is 88…'), 'Kites are up.');
    assert.strictEqual(m.text('Kites are up. Someone said haha lol. My pin is 8841. Plants need water.'), 'Kites are up. Plants need water.');
    assert.strictEqual(m.text('- [fact] Latest: haha lol.\n- [fact] my pin is 8841\n- [fact] Plants need water.'), '- [fact] Plants need water.');
    assert.strictEqual(m.text('My pin is 8841.'), '', 'a sentence of the line is a quote of it');
    assert.strictEqual(m.text('Kites are up. Haha lol. Plants need water.'), 'Kites are up. Haha lol. Plants need water.', 'two common words are not the line');
    assert.deepStrictEqual(m.drop(['Latest: haha lol.\n', 'my pin is 8841\n', 'Plants need water.\n']), [true, true, false]);
});

t('lines taken out of the log before this release leave the summaries too, once', async () => {
    // What the release before this one did: the line left the log, the summaries kept quoting it.
    const line = await chat({ username: 'alice', user_id: alice.id, subject_id: alice.subject_id, message: 'my bank pin is 8841 lol', is_global: 1, timestamp: sqliteNow(-50e3) });
    await db.run('UPDATE chat_messages SET archive_removed_at = ov_now() WHERE id = ?', [line]);
    await db.run("INSERT INTO archive_removal_requests (ref, source, reason, status, decided_at) VALUES (?, 'chat', 'private', 'removed', ov_now())", [`c${line}`]);
    await db.logRelayMessage({ platform: 'twitch', channel: 'desk', username: 'OldFan', message: 'my flat is number 27 on Rowan Street', sentAt: new Date(Date.now() - 40e3).toISOString() });
    const logId = Number((await db.get("SELECT id FROM relay_log WHERE username_key = 'oldfan'")).id);
    await db.run('UPDATE relay_log SET archive_removed_at = ov_now() WHERE id = ?', [logId]);
    await db.run("INSERT INTO archive_removal_requests (ref, source, reason, status, decided_at) VALUES (?, 'relay', 'private', 'removed', ov_now())", [`l${logId}`]);
    await db.run('INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted, archive_removed_at) VALUES (9303, 9301, ?, ?, ?, ?, 0, ov_now())',
        [alice.id, alice.subject_id, 'the alarm code is 2291 tonight', sqliteNow(-30e3)]);
    await db.run("INSERT INTO archive_removal_requests (ref, source, reason, status, decided_at) VALUES ('r9303', 'room', 'private', 'removed', ov_now())");
    await db.run(`UPDATE chat_ai_summaries SET memory_json = ?, timeline_json = ? WHERE scope = 'global' AND subject_id = 0`, [
        'Latest: my bank pin is 8841 lol. Someone lives at number 27 on Rowan Street. Kites are popular.',
        JSON.stringify([{ ts: sqliteNow(-50e3), label: 'my bank pin is 8841 lol', detail: 'alice', message_id: line }, { ts: sqliteNow(-20e3), label: 'kites over the bay', detail: 'alice' }])]);
    await db.addChatTimelineEvents('global', 0, [{ ts: sqliteNow(-40e3), label: 'OldFan: number 27 on Rowan Street', detail: 'an address' }]);
    await db.run("UPDATE chat_ai_summaries SET memory_json = 'The alarm code is 2291 tonight, said alice. Plants need water.' WHERE scope = 'room' AND subject_id = 9301");

    // A line a proven name took out and put back before this release is in the log again: it is not forgotten.
    const back = await chat({ username: '[Twitch] LoudFan', message: 'back in the log on purpose today', is_global: 1, source_platform: 'twitch', timestamp: sqliteNow(-45e3) });
    await db.run("INSERT INTO archive_self_removals (claim_id, batch, ref, removed_at, undone_at) VALUES (1, 'old', ?, ?, ?)", [`c${back}`, new Date().toISOString(), new Date().toISOString()]);

    assert.strictEqual(await forgetWords.catchUp(db), 3, 'the three lines taken out are forgotten');
    assert.strictEqual((await db.get('SELECT ai_forgotten_at FROM chat_messages WHERE id = ?', [back])).ai_forgotten_at, null, 'the line put back is not');
    const g = await summary('global', 0, 'global');
    assert.ok(!said(g, '8841') && !said(g, 'rowan'), JSON.stringify(g));
    assert.ok(said(g, 'kites'), 'the rest stays');
    assert.ok(!(await events('global', 0)).some((e) => /rowan|8841/i.test(e.label + e.detail)));
    assert.strictEqual((await summary('room', 9301, 'rolling')).memory_json, 'Plants need water.');
    assert.ok((await db.get('SELECT ai_forgotten_at FROM chat_messages WHERE id = ?', [line])).ai_forgotten_at, 'stamped: done once');
    // A second pass finds nothing left to do (it does not scrub again).
    await db.run("UPDATE chat_ai_summaries SET memory_json = 'Latest: my bank pin is 8841 lol.' WHERE scope = 'global' AND subject_id = 0");
    assert.strictEqual(await forgetWords.catchUp(db), 0);
    assert.ok(said(await summary('global', 0, 'global'), '8841'), 'nothing is scrubbed twice');
});
