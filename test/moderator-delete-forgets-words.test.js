'use strict';
/**
 * A line a moderator deletes, or purges (by time, or every line of a person or a relayed name), leaves the global, channel
 * and room AI summaries that quote it and their timeline events, in the delete's own transaction, as a line taken out of
 * the public log does (server/ai/forget-words.js; server/db/database.js _forgetDeleted; server/rooms/rooms.js
 * deleteMessage). The summaries are made by the real job (its extractive fallback quotes lines word for word) or are rows
 * an older release wrote. Also: a delete that lands while the AI is answering wins over the answer (channel and room), and
 * a forget that fails fails the delete, so the line is not shown gone while a summary still quotes it.
 */
const assert = require('assert');
const { boot, suite, sqliteNow } = require('./helpers');

const t = suite('moderator-delete-forgets-words');
let h, db, chatAi, aiClient, forgetWords, rooms, admin, alice, streamer, channelId, streamId;

const chat = async (o) => Number((await db.run(`INSERT INTO chat_messages (stream_id, user_id, username, message, message_type, is_global, channel_user_id, timestamp, subject_id, source_platform)
    VALUES (?, ?, ?, ?, 'chat', ?, ?, ?, ?, ?)`, [o.stream_id ?? null, o.user_id ?? null, o.username, o.message, o.is_global ? 1 : 0, o.channel_user_id ?? null,
    o.timestamp || sqliteNow(-60e3), o.subject_id ?? null, o.source_platform ?? null])).lastInsertRowid);
const summary = (scope, sid, win) => db.get('SELECT overview, memory_json, timeline_json FROM chat_ai_summaries WHERE scope = ? AND subject_id = ? AND "window" = ?', [scope, sid, win]);
const said = (row, word) => !!row && [row.overview, row.memory_json, row.timeline_json].some((x) => String(x || '').toLowerCase().includes(word));
const events = (scope, sid) => db.all('SELECT label, detail, message_id FROM chat_timeline_events WHERE scope = ? AND subject_id = ?', [scope, sid]);
const ingress = (key, body) => h.http('POST', '/internal/chat/moderation', { token: h.serviceToken(['chat.moderation.write']), body: { key, deleted_by: admin.id, ...body } });
const deleted = async (id) => Number((await db.get('SELECT is_deleted FROM chat_messages WHERE id = ?', [id])).is_deleted);
// A summary as an older release wrote it: the line quoted in the overview, the memory and a timeline entry, and one event.
async function quoted(scope, sid, win, text, other) {
    await db.upsertChatAiSummary({ scope, subject_id: sid, window: win, overview: `People talk about ${other}. Someone said “${text}”.`,
        memory_json: `Latest: ${text}`, timeline_json: JSON.stringify([{ ts: sqliteNow(-60e3), label: text, detail: 'a fan' }, { ts: sqliteNow(-50e3), label: other, detail: 'alice' }]) });
    await db.addChatTimelineEvents(scope, sid, [{ ts: sqliteNow(-60e3), label: text, detail: 'a fan' }, { ts: sqliteNow(-50e3), label: other, detail: 'alice' }]);
}
async function gone(scope, sid, win, word, other) {
    const row = await summary(scope, sid, win);
    assert.ok(!said(row, word), `${scope}: the summary no longer quotes it: ${JSON.stringify(row)}`);
    assert.ok(said(row, other), `${scope}: the rest stays: ${JSON.stringify(row)}`);
    const left = await events(scope, sid);
    assert.ok(!left.some((e) => String(e.label + e.detail).toLowerCase().includes(word)), `${scope}: its events are gone`);
    assert.ok(left.some((e) => String(e.label).toLowerCase().includes(other)), `${scope}: other events stay`);
}

t('boot', async () => {
    h = await boot({});
    db = require('../server/db/database');
    chatAi = require('../server/ai/chat-ai');
    aiClient = require('../server/ai/client');
    forgetWords = require('../server/ai/forget-words');
    rooms = require('../server/rooms/rooms');
    admin = h.addUser('deladmin', { role: 'admin' });
    streamer = h.addUser('delstreamer', { role: 'streamer', subject: `usr_${'D'.repeat(26)}` });
    alice = h.addUser('delalice', { subject: `usr_${'E'.repeat(26)}` });
    h.consent.allowed.add(streamer.subject_id);
    h.consent.allowed.add(alice.subject_id);
    channelId = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channelId);
    await h.ctx.sync();
});

t("a relayed line the channel's moderator deletes leaves the channel summary the job made, and its events", async () => {
    await chat({ stream_id: streamId, user_id: alice.id, subject_id: alice.subject_id, username: 'delalice', message: 'tomatoes are ripe today', channel_user_id: streamer.id, timestamp: sqliteNow(-3 * 60e3) });
    const line = await chat({ stream_id: streamId, username: '[Twitch] SecretFan', message: 'my home is 12 Linden Road so call me after nine', channel_user_id: streamer.id, source_platform: 'twitch', timestamp: sqliteNow(-2 * 60e3) });
    assert.ok(await chatAi._refreshChannel({ channel_id: streamer.id, max_id: line }), 'the job made the channel summary');
    await db.addChatTimelineEvents('channel', streamer.id, [{ ts: sqliteNow(-60e3), label: 'SecretFan: 12 Linden Road, call me', detail: 'shared where they live' }]);
    assert.ok(said(await summary('channel', streamer.id, 'rolling'), 'linden'), 'the summary quotes the line before');

    const r = await h.http('POST', `/api/chat/channels/${channelId}/moderation/messages/${line}/delete`, { token: streamer.token });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(await deleted(line), 1);
    const row = await summary('channel', streamer.id, 'rolling');
    assert.ok(!said(row, 'linden'), JSON.stringify(row));
    assert.ok(said(row, 'tomatoes'), 'the other line stays');
    assert.ok(!(await events('channel', streamer.id)).some((e) => /linden/i.test(e.label + e.detail) || Number(e.message_id) === line), 'its events are gone');
    assert.ok((await db.get('SELECT ai_forgotten_at FROM chat_messages WHERE id = ?', [line])).ai_forgotten_at, 'the line is stamped forgotten');
});

t("a moderator's delete through Live's moderation ingress takes a Global line's words out of the Global summary", async () => {
    const line = await chat({ username: '[YouTube] PinFan', message: 'the wifi password is orange 4471 kettle', is_global: 1, source_platform: 'youtube' });
    await quoted('global', 0, 'global', 'the wifi password is orange 4471 kettle', 'kites');
    const r = await ingress('del-forget-1', { action: 'delete-message', id: line });
    assert.strictEqual(r.status, 200, r.text);
    await gone('global', 0, 'global', '4471', 'kites');
});

t('a purge of a time range takes the purged lines out of the Global summary', async () => {
    const line = await chat({ username: '[Kick] RangeFan', message: 'locker combo is 31 07 22 at the gym', is_global: 1, source_platform: 'kick', timestamp: sqliteNow(-30e3) });
    await quoted('global', 0, 'global', 'locker combo is 31 07 22 at the gym', 'kites');
    const r = await h.http('DELETE', '/api/chat/admin/purge', { token: admin.token, body: { from: sqliteNow(-45e3), to: sqliteNow(-15e3) } });
    assert.strictEqual(r.status, 200, r.text);
    assert.ok(r.body.deleted >= 1, JSON.stringify(r.body));
    assert.strictEqual(await deleted(line), 1);
    await gone('global', 0, 'global', 'locker', 'kites');
});

t("a purge of a relayed name's lines takes every one of them out of the channel summary", async () => {
    const a = await chat({ stream_id: streamId, username: '[Twitch] PurgedFan', message: 'my plate number is KX 9921 blue van', channel_user_id: streamer.id, source_platform: 'twitch' });
    await chat({ stream_id: streamId, username: '[Twitch] PurgedFan', message: 'parked outside 44 Elm Street tonight', channel_user_id: streamer.id, source_platform: 'twitch' });
    await quoted('channel', streamer.id, 'rolling', 'my plate number is KX 9921 blue van', 'gardens');
    await db.addChatTimelineEvents('channel', streamer.id, [{ ts: sqliteNow(-40e3), label: 'parked outside 44 Elm Street tonight', detail: 'PurgedFan', message_id: a }]);
    const r = await ingress('del-forget-2', { action: 'delete-relay-messages', username: '[Twitch] PurgedFan' });
    assert.strictEqual(r.status, 200, r.text);
    await gone('channel', streamer.id, 'rolling', '9921', 'gardens');
    assert.ok(!(await events('channel', streamer.id)).some((e) => /elm street/i.test(e.label)), 'the second line goes too');
});

t('a delete that lands while the AI is answering wins over the answer', async () => {
    const line = await chat({ stream_id: streamId, username: '[Kick] LateFan', message: 'the gate code is 5523 for everyone', channel_user_id: streamer.id, source_platform: 'kick', timestamp: sqliteNow(-10e3) });
    let removed = null;
    const structured = aiClient.structured;
    aiClient.structured = async () => {
        removed = await ingress('del-forget-late', { action: 'delete-message', id: line });   // the job has read the line; the AI has not answered yet
        return { recent_overview: 'Chat is calm. LateFan said “the gate code is 5523 for everyone”.', memory: 'gate code is 5523 for everyone',
            timeline: [{ label: 'gate code shared', detail: 'the gate code is 5523', mins_ago: 0, message_id: line }, { label: 'calm evening', detail: '', mins_ago: 0 }] };
    };
    try { assert.ok(await chatAi._refreshChannel({ channel_id: streamer.id, max_id: line })); } finally { aiClient.structured = structured; }
    assert.strictEqual(removed && removed.status, 200, removed && removed.text);
    const row = await summary('channel', streamer.id, 'rolling');
    assert.ok(!said(row, '5523'), JSON.stringify(row));
    assert.strictEqual(row.overview, 'Chat is calm.');
    assert.ok(!(await events('channel', streamer.id)).some((e) => /5523|gate code/.test(e.label + e.detail)));
});

t('a forget that fails fails the delete: the line stays, and a retry deletes it and forgets it', async () => {
    const line = await chat({ username: '[Twitch] StuckFan', message: 'stuck line about the moon base 77', is_global: 1, source_platform: 'twitch' });
    await quoted('global', 0, 'global', 'stuck line about the moon base 77', 'kites');
    const real = forgetWords.lines;
    forgetWords.lines = async () => { throw new Error('summaries unreachable'); };
    try { assert.ok((await ingress('del-forget-fail-1', { action: 'delete-message', id: line })).status >= 500); } finally { forgetWords.lines = real; }
    assert.strictEqual(await deleted(line), 0, 'the line is not shown gone');
    assert.ok(said(await summary('global', 0, 'global'), 'moon base'));
    assert.strictEqual((await ingress('del-forget-fail-2', { action: 'delete-message', id: line })).status, 200);
    assert.strictEqual(await deleted(line), 1);
    await gone('global', 0, 'global', 'moon base', 'kites');
});

const room = async (id, lines) => {
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id) VALUES (?, ?, ?, 'community', 'public', ?)", [id, `delforget-${id}`, `delforget-${id}`, alice.id]);
    await db.run("INSERT INTO room_members (room_id, user_id, role) VALUES (?, ?, 'owner') ON CONFLICT DO NOTHING", [id, alice.id]);
    for (const [i, text] of lines.entries()) {
        await db.run('INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (?, ?, ?, ?, ?, ?, 0)',
            [id + i, id, streamer.id, streamer.subject_id, text, sqliteNow(-(lines.length - i) * 60e3)]);
    }
    return rooms.byId(id);
};

t("a room line its moderator deletes leaves the room summary, its memory and its events", async () => {
    const r = await room(9410, ['my bank pin is 8841 lol', 'the garden needs water']);
    assert.ok(await chatAi._refreshRoom(r));
    assert.ok(said(await summary('room', 9410, 'rolling'), '8841'), 'the job quoted it');
    await db.addChatTimelineEvents('room', 9410, [{ ts: sqliteNow(-2 * 60e3), label: 'my bank pin is 8841 lol', detail: 'x' }]);
    assert.strictEqual(await rooms.deleteMessage(r, alice, 9410), 9410);
    const row = await summary('room', 9410, 'rolling');
    assert.ok(!said(row, '8841'), JSON.stringify(row));
    assert.ok(said(row, 'garden'), 'the other line stays');
    assert.ok(!(await events('room', 9410)).some((e) => /8841/.test(e.label + e.detail)));
    assert.ok(!(await db.all('SELECT text FROM room_memory WHERE room_id = 9410 AND removed_at IS NULL')).some((m) => /8841/.test(m.text)), 'nor the room memory');
});

t('a room line deleted while the AI is answering stays out of what it writes', async () => {
    const r = await room(9420, ['the alarm code is 3390 downstairs', 'the hedge wants trimming']);
    const structured = aiClient.structured;
    aiClient.structured = async () => {
        await rooms.deleteMessage(r, alice, 9420);
        return { recent_overview: 'Talk is about the hedge. Someone said “the alarm code is 3390 downstairs”.', memory: 'alarm code is 3390 downstairs',
            timeline: [{ label: 'alarm code is 3390 downstairs', detail: '', mins_ago: 1, message_id: 9420 }, { label: 'hedge talk', detail: '', mins_ago: 0 }] };
    };
    try { assert.ok(await chatAi._refreshRoom(r)); } finally { aiClient.structured = structured; }
    const row = await summary('room', 9420, 'rolling');
    assert.ok(!said(row, '3390'), JSON.stringify(row));
    assert.strictEqual(row.overview, 'Talk is about the hedge.');
    assert.ok(!(await events('room', 9420)).some((e) => /3390/.test(e.label + e.detail)));
    assert.ok(!(await db.all('SELECT text FROM room_memory WHERE room_id = 9420 AND removed_at IS NULL')).some((m) => /3390/.test(m.text)));
});
