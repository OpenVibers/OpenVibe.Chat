'use strict';
/**
 * Plan T3 step 2 — the chat-AI job and its routes, moved into Chat (decision 5):
 *   - the job's selection and write path over Chat's own messages (stub AI client)
 *   - the extractive fallback when AI does not answer
 *   - each of the six routes' shape, visibility and error codes
 *   - the job's switch (off unless CHAT_AI_ENABLED)
 */
const assert = require('assert');
const { boot, suite, sqliteNow } = require('./helpers');

const t = suite('chat-ai');
let h, db, ctx, chatAi, aiClient, streamer, alice, bob, channelId, streamId;

async function msg(o = {}) {
    const subject = o.subject_id !== undefined ? o.subject_id
        : (o.user_id ? ((h.live.users.get(o.user_id) || {}).subject_id || null) : null);
    return (await db.run(
        `INSERT INTO chat_messages (stream_id, user_id, username, message, message_type, is_global, channel_user_id, timestamp, subject_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [o.stream_id === undefined ? streamId : o.stream_id, o.user_id === undefined ? null : o.user_id,
            o.username || null, o.message || 'a message', o.message_type || 'chat', o.is_global === false ? 0 : 1,
            o.channel_user_id === undefined ? streamer.id : o.channel_user_id, o.timestamp || sqliteNow(), subject]
    )).lastInsertRowid;
}

t('boot', async () => {
    h = await boot({ env: { CHAT_AI_ENABLED: '1', CHAT_WEB_URL: 'https://openvibe.chat' } });
    db = require('../server/db/database');
    ctx = require('../server/live-context');
    chatAi = require('../server/ai/chat-ai');
    aiClient = require('../server/ai/client');
    streamer = h.addUser('streamer', { role: 'streamer', subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2A1' });
    alice = h.addUser('alice', { subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2A2' });
    bob = h.addUser('bob', { subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2A3' });
    h.consent.allowed.add(streamer.subject_id);
    h.consent.allowed.add(alice.subject_id);
    h.consent.allowed.add(bob.subject_id);
    channelId = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channelId);
    await h.ctx.sync();
});

t('the job selects Chat messages and writes the summary', async () => {
    const calls = [];
    const source = await msg({ user_id: alice.id, username: 'alice', message: 'hello world', is_global: true });
    const privateId = await msg({ user_id: bob.id, username: 'bob', message: 'private kitchen discussion', is_global: false });
    const vod = await msg({ message: 'OpenVibe.Live saved a broadcast', message_type: 'system' });
    await db.run('UPDATE chat_messages SET metadata = ? WHERE id = ?', [
        JSON.stringify({ kind: 'vod_link', url: 'https://openvibe.video/v/57', title: 'Ordinary broadcast' }), vod,
    ]);
    aiClient._setClient({
        runs: {
            create: async (workflow, input) => {
                calls.push({ workflow, input });
                return { run: { status: 'succeeded', output: {
                    recent_overview: 'the room talked about games',
                    memory: 'memory line',
                    timeline: [
                        { label: 'a moment', detail: 'detail', mins_ago: 3, message_id: Number(source), kind: 'room' },
                        { label: 'missing source', mins_ago: 2 },
                        { label: 'private source', mins_ago: 1, message_id: Number(privateId) },
                        { label: 'imaginary source', mins_ago: 1, message_id: Number(privateId) + 10000 },
                    ],
                } } };
            },
        },
    });
    await chatAi._tick();

    const global = calls.find((c) => c.workflow === chatAi.WORKFLOW_GLOBAL);
    assert.ok(global, 'the global workflow was called');
    assert.strictEqual(global.input.messages.length, 1);
    assert.strictEqual(global.input.messages[0].author, 'alice');
    assert.strictEqual(global.input.messages[0].message_id, Number(source));
    assert.ok(!JSON.stringify(global.input).includes('private kitchen discussion'));

    const row = await db.getChatAiSummary('global', 0, 'global');
    assert.ok(row, 'a global summary row was written');
    assert.strictEqual(row.overview, 'the room talked about games');
    assert.strictEqual(row.memory_json, 'memory line');
    assert.ok(row.global_sources_json);
    const events = await db.getChatTimelineEvents({ scope: 'global', subjectId: 0, limit: 10 });
    assert.ok(events.some(e => e.label === 'a moment' && Number(e.message_id) === Number(source)));
    assert.ok(events.some(e => e.label === 'Ordinary broadcast' && Number(e.message_id) === Number(vod)));
    const saved = await h.http('GET', '/api/chat/ai/timeline?view=browser&kind=save');
    assert.deepStrictEqual(saved.body.events.map(event => event.href), ['https://openvibe.video/v/57']);
    const before = await h.http('GET', '/api/chat/ai/global');
    assert.strictEqual(before.body.insight.overview, 'the room talked about games');
    await db.run('UPDATE chat_messages SET archive_removed_at = ov_now() WHERE id = ?', [source]);
    const after = await h.http('GET', '/api/chat/ai/global');
    assert.strictEqual(after.body.insight.overview, '');
    assert.strictEqual(after.body.insight.memory, '');
    assert.strictEqual(after.body.insight.window_message_count, 0);
    assert.ok(!after.body.insight.timeline.some(event => Number(event.message_id) === Number(source)));
    await db.run('UPDATE chat_messages SET archive_removed_at = NULL WHERE id = ?', [source]);
});

t('a line set to delete itself is read by no summary: a channel\'s, a person\'s, or their count', async () => {
    const kept = await msg({ user_id: alice.id, username: 'alice', message: 'a kept channel line', is_global: false });
    const soon = await msg({ user_id: alice.id, username: 'alice', message: 'a line that deletes itself', is_global: false });
    await db.run('UPDATE chat_messages SET auto_delete_at = ? WHERE id = ?', [new Date(Date.now() + 3600e3).toISOString(), soon]);
    const ids = (rows) => rows.map((r) => Number(r.id));
    assert.ok(ids(await db.getChannelMessagesForAi({ channelUserId: streamer.id, limit: 400 })).includes(Number(kept)));
    assert.ok(!ids(await db.getChannelMessagesForAi({ channelUserId: streamer.id, limit: 400 })).includes(Number(soon)), 'the channel summary');
    assert.ok(!ids(await db.getChatMessagesForAi({ userId: alice.id, afterId: Number(kept) - 1 })).includes(Number(soon)), 'the person\'s summary');
    assert.strictEqual(Number(await db.countChatMessagesSince(Number(kept) - 1, alice.id)), 1, 'only the kept line counts');
    await db.run('DELETE FROM chat_messages WHERE id = ANY(?)', [[kept, soon]]);
});

t('falls back to the extractive summary when AI does not answer', async () => {
    aiClient._setClient({ runs: { create: async () => ({ run: { status: 'failed' } }) } });
    await db.run("UPDATE chat_ai_summaries SET updated_at = ? WHERE scope = 'global'", [sqliteNow(-40 * 60 * 1000)]);
    await msg({ user_id: alice.id, username: 'alice', message: 'the extractive line' });

    await chatAi._tick();

    const row = await db.getChatAiSummary('global', 0, 'global');
    assert.ok(/chatting; the latest line was/.test(row.overview), row.overview);
    assert.ok(row.overview.includes('the extractive line'), row.overview);
    aiClient._reset();
    aiClient._setClient(null);
});

t('a failed run remembers ai.resting for the caller to show; a success clears it', async () => {
    aiClient._setClient({ runs: { create: async () => ({ run: { status: 'failed', error: { code: 'ai.resting', detail: 'AI is resting for a moment' } } }) } });
    assert.strictEqual(await aiClient.structured('chat.insight', {}), null);
    assert.strictEqual(aiClient.lastProblem(), 'ai.resting');
    aiClient._setClient({ runs: { create: async () => ({ run: { status: 'succeeded', output: { ok: 1 } } }) } });
    assert.deepStrictEqual(await aiClient.structured('chat.insight', {}), { ok: 1 });
    assert.strictEqual(aiClient.lastProblem(), null);
});

t('the job is off unless CHAT_AI_ENABLED is set', async () => {
    const cfg = require('../server/config');
    assert.strictEqual(cfg.ai.enabled, true, 'this boot enabled it');
    const before = (await db.getChatAiSummary('global', 0, 'global')).message_count;
    cfg.ai.enabled = false;
    await msg({ user_id: bob.id, username: 'bob', message: 'while the job is off' });
    await chatAi._tick();
    assert.strictEqual((await db.getChatAiSummary('global', 0, 'global')).message_count, before);
    cfg.ai.enabled = true;
});

t('the six routes answer with Live\'s shapes, publicly', async () => {
    await db.upsertChatAiSummary({
        scope: 'global', subject_id: 0, window: 'global', overview: 'everything happened', memory_json: 'mem',
        timeline_json: JSON.stringify([{ ts: '2026-01-01 00:00:00', label: 'moment', detail: 'detail' }]),
        message_count: 5, window_message_count: 4, window_label: 'past hour',
    });
    await db.upsertChatAiSummary({
        scope: 'user', subject_id: alice.id, window: 'rolling',
        overview: JSON.stringify({ today: 'today read', alltime: 'all time read', has_24h: true }),
        timeline_json: '[]', message_count: 9,
    });
    await db.upsertChatAiSummary({
        scope: 'anon', subject_id: 7, window: 'rolling',
        overview: JSON.stringify({ today: 'anon today', alltime: 'anon all', has_24h: false }), timeline_json: '[]', message_count: 2,
    });
    await db.recordRelayUser('twitch', 'SomeOne');
    const ru = await db.getRelayUser('twitch', 'someone');
    await db.upsertChatAiSummary({
        scope: 'relay', subject_id: ru.id, window: 'rolling',
        overview: JSON.stringify({ today: 'relay today', alltime: 'relay all', has_24h: true }), timeline_json: '[]', message_count: 3,
    });

    let r = await h.http('GET', '/api/chat/ai/global');     // no token: public, as Live
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.insight.overview, '');
    assert.strictEqual(r.body.insight.window_label, 'past hour');
    assert.ok(!r.body.insight.timeline.some(event => event.label === 'moment'));

    r = await h.http('GET', '/api/chat/ai/timeline?limit=10');
    assert.strictEqual(r.status, 200, r.text);
    assert.ok(Array.isArray(r.body.events));
    assert.strictEqual(typeof r.body.hasMore, 'boolean');

    r = await h.http('GET', `/api/chat/ai/user/${alice.id}`);
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.user.id, alice.id);
    assert.strictEqual(r.body.user.username, 'alice');
    assert.strictEqual(r.body.streamer, null, 'the streamer half is Live\'s (For Opus)');
    assert.strictEqual(r.body.insight.overview_24h, 'today read');
    assert.strictEqual(r.body.insight.overview_alltime, 'all time read');
    assert.strictEqual(r.body.insight.has_24h, true);
    r = await h.http('GET', '/api/chat/ai/user/not-a-number');
    assert.strictEqual(r.status, 400);

    r = await h.http('GET', '/api/chat/ai/anon/anon7');
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.user.anon_id, 'anon7');
    assert.strictEqual(r.body.insight.overview_24h, 'anon today');
    r = await h.http('GET', '/api/chat/ai/anon/nope');
    assert.strictEqual(r.status, 400);

    r = await h.http('GET', '/api/chat/ai/relay/twitch/someone');
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.user.platform, 'twitch');
    assert.strictEqual(r.body.insight.overview_alltime, 'relay all');
    r = await h.http('GET', '/api/chat/ai/relay/twitch/ghost');
    assert.deepStrictEqual(r.body, { insight: null, user: null });

    r = await h.http('GET', `/api/chat/ai/timeline/${alice.username}`);
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.username, 'alice');
    assert.strictEqual(r.body.chatInsight.overview_24h, 'today read');
    assert.deepStrictEqual(r.body.sessions, []);
    r = await h.http('GET', '/api/chat/ai/timeline/nobody');
    assert.strictEqual(r.status, 404);
});

t('the room\'s summary reads its public messages, leaving out people who turned AI off, and stores people and topics', async () => {
    const calls = [];
    aiClient._setClient({
        runs: {
            create: async (workflow, input) => {
                calls.push({ workflow, input });
                return { run: { status: 'succeeded', output: {
                    recent_overview: 'consenting talk', memory: 'memory line',
                    timeline: [{ label: 'a moment', detail: 'detail', mins_ago: 1 }],
                } } };
            },
        },
    });
    const carol = h.addUser('carol', { subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2A4' });   // turned AI off for her chat
    await db.run('INSERT INTO person_chat_memory_settings (user_id, opted_out) VALUES (?, 1)', [carol.id]);
    const dave = h.addUser('dave', { subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2A5' });     // never chose: his public line counts
    await db.run("UPDATE chat_ai_summaries SET updated_at = ? WHERE scope = 'global'", [sqliteNow(-60 * 60 * 1000)]);
    await msg({ user_id: carol.id, username: 'carol', message: 'carol secret line' });
    await msg({ user_id: dave.id, username: 'dave', message: 'dave says zelda too' });
    await msg({ user_id: alice.id, username: 'alice', message: 'zelda talk is good' });
    await msg({ user_id: bob.id, username: 'bob', message: 'zelda again' });

    await chatAi._tick();

    const global = calls.find((c) => c.workflow === chatAi.WORKFLOW_GLOBAL);
    assert.ok(global, 'the global workflow was called');
    const authors = global.input.messages.map((m) => m.author);
    assert.ok(!authors.includes('carol'), 'carol turned AI off: left out');
    assert.ok(authors.includes('alice') && authors.includes('bob') && authors.includes('dave'), JSON.stringify(authors));
    const row = await db.getChatAiSummary('global', 0, 'global');
    assert.strictEqual(row.overview, 'consenting talk');
    assert.strictEqual(Number(row.people), 3);
    const topics = JSON.parse(row.topics_json);
    assert.ok(topics.some((x) => x.label === 'zelda' && x.count >= 2), JSON.stringify(topics));
});

t('the room\'s summary does not wait on Network (it reads Chat\'s own opt-out)', async () => {
    const consent = require('../server/net/consent');
    consent._reset();
    h.consent.down = true;
    const before = (await db.getChatAiSummary('global', 0, 'global')).message_count;
    await db.run("UPDATE chat_ai_summaries SET updated_at = ? WHERE scope = 'global'", [sqliteNow(-60 * 60 * 1000)]);
    await msg({ user_id: alice.id, username: 'alice', message: 'read while Network is down' });
    await chatAi._tick();
    assert.ok((await db.getChatAiSummary('global', 0, 'global')).message_count > before, 'summarised');
    h.consent.down = false;
    consent._reset();
});

t('a personal summary is erased when Network consent is absent', async () => {
    const consent = require('../server/net/consent');
    consent._reset();
    await msg({ user_id: alice.id, username: 'alice', message: 'a private topic' });
    await db.upsertChatAiSummary({
        scope: 'user', subject_id: alice.id, window: 'rolling', overview: 'cached',
        memory_json: 'cached memory', timeline_json: '[{"ts":"2026-01-01 00:00:00","label":"cached"}]',
    });
    await db.addChatTimelineEvents('user', alice.id, [{ ts: '2026-01-01 00:00:00', label: 'cached' }]);
    h.consent.allowed.delete(alice.subject_id);

    await chatAi._refreshUser(alice.id, 1);

    assert.strictEqual(await db.getChatAiSummary('user', alice.id, 'rolling'), null);
    const events = await db.getChatTimelineEvents({ scope: 'user', subjectId: alice.id, limit: 10 });
    assert.deepStrictEqual(events, []);
});

t('GET /api/v1/rooms/global/insight shows a verified summary and current moments', async () => {
    const moment = await msg({ message: 'the moment', user_id: alice.id, username: 'alice' });
    aiClient._setClient({ runs: { create: async () => ({
        run: { status: 'succeeded', output: { recent_overview: 'arrivals see this' } },
    }) } });
    await db.run("UPDATE chat_ai_summaries SET updated_at = ? WHERE scope = 'global'", [sqliteNow(-60 * 60 * 1000)]);
    await chatAi._tick();
    await db.addChatTimelineEvents('global', 0, [{ ts: sqliteNow(), label: 'old generated title', detail: 'old generated detail', message_id: moment }]);

    let r = await h.http('GET', '/api/v1/rooms/global/insight');
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.state, 'ready');
    assert.strictEqual(r.body.overview.text, 'arrivals see this');
    assert.ok(r.body.overview.people > 0 && r.body.overview.messages > 0);
    assert.ok(r.body.overview.from && r.body.overview.to && r.body.overview.updated_at);
    const ev = r.body.timeline.find(e => e.title === 'the moment');
    assert.ok(ev);
    assert.deepStrictEqual(Object.keys(ev).sort(), ['at', 'kind', 'message_id', 'text', 'title']);
    assert.strictEqual(ev.text, '');

    const browser = () => h.http('GET', '/api/chat/ai/timeline?view=browser&q=the%20moment');
    const fresh = await browser();
    assert.strictEqual(fresh.status, 200, fresh.text);
    assert.strictEqual(fresh.headers.get('cache-control'), 'no-store');
    assert.deepStrictEqual(fresh.body.overview, r.body.overview);
    assert.strictEqual(fresh.body.events[0].label, 'the moment');

    const readSummary = db.getChatAiSummary;
    db.getChatAiSummary = async () => { throw new Error('fixture: temporary summary read failure'); };
    try {
        const unavailable = await browser();
        assert.strictEqual(unavailable.status, 500);
        assert.strictEqual(unavailable.headers.get('cache-control'), 'no-store');
        assert.doesNotMatch(unavailable.text, /arrivals see this|the moment/);
    } finally {
        db.getChatAiSummary = readSummary;
    }
    assert.strictEqual((await browser()).body.overview.text, 'arrivals see this');
    await db.run('UPDATE chat_messages SET archive_removed_at = ov_now() WHERE id = ?', [moment]);
    const quiet = await browser();
    assert.strictEqual(quiet.status, 200, quiet.text);
    assert.strictEqual(quiet.body.overview.text, '');
    assert.deepStrictEqual(quiet.body.overview.topics, []);
    assert.deepStrictEqual(quiet.body.events, []);
    await db.run('UPDATE chat_messages SET archive_removed_at = NULL WHERE id = ?', [moment]);

    r = await h.http('GET', '/api/v1/rooms/nope/insight');
    assert.strictEqual(r.status, 404);

    r = await h.http('GET', '/');
    assert.strictEqual(r.status, 200, r.text);
    assert.ok(r.text.includes('arrivals see this'), 'the Global page shows the overview');
    assert.ok(r.text.includes('AI overview of this room'), 'behind the head button');
});

t('an old summary is said as quiet, never as today\'s news', async () => {
    await db.run("UPDATE chat_ai_summaries SET window_end = ?, updated_at = ? WHERE scope = 'global'", [sqliteNow(-48 * 3600e3), sqliteNow(-48 * 3600e3)]);
    const r = await h.http('GET', '/api/v1/rooms/global/insight');
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.state, 'quiet');
    assert.strictEqual(r.body.overview.text, '');
    assert.deepStrictEqual(r.body.overview.topics, []);
});

t('Global timeline browser filters and links public moments and refuses invalid filters', async () => {
    const soup = await msg({ user_id: alice.id, username: 'alice', stream_id: null, channel_user_id: null, is_global: true, message: 'Tomato soup recipe', timestamp: '2026-12-10 10:00:00' });
    const clip = await msg({ user_id: bob.id, username: 'bob', is_global: true, message: 'Soup cooking clip https://openvibe.live/clip/cooking', timestamp: '2026-12-10 11:00:00' });
    const reply = await msg({ user_id: bob.id, username: 'bob', is_global: true });
    await db.run('UPDATE chat_messages SET reply_to_id = ? WHERE id = ?', [soup, reply]);
    const optOut = h.addUser('optout', { subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2A4' });
    await ctx.upsertUser(h.live.users.get(optOut.id));
    await db.run('INSERT INTO archive_opt_outs (subject_id) VALUES (?)', [optOut.subject_id]);
    const optedOutReply = await msg({ user_id: optOut.id, username: 'optout', subject_id: null, is_global: true });
    await db.run('UPDATE chat_messages SET reply_to_id = ? WHERE id = ?', [soup, optedOutReply]);
    const removed = await msg({ user_id: bob.id, username: 'bob', is_global: true });
    await db.run('UPDATE chat_messages SET archive_removed_at = ov_now(), reply_to_id = ? WHERE id = ?', [soup, removed]);
    const saved = await msg({ is_global: true, message_type: 'system', message: 'Saved soup stream', timestamp: '2026-12-10 12:00:00' });
    await db.run('UPDATE chat_messages SET metadata = ? WHERE id = ?', [
        JSON.stringify({ kind: 'vod_link', url: 'https://openvibe.video/v/42', title: 'Soup' }), saved,
    ]);
    const room = await msg({ is_global: true, channel_user_id: streamer.id, message: 'Soup in a room', timestamp: '2026-12-10 13:00:00' });
    const hidden = await msg({ user_id: alice.id, username: 'private-handle', is_global: false, message: 'Soup private channel line' });
    const unresolved = await msg({ user_id: 100100, username: 'unresolved', is_global: true, message: 'Soup unresolved identity' });
    const hiddenRelay = await msg({ username: '[YT]  RelayCook', is_global: true, message: 'Soup hidden relay line' });
    await db.run("INSERT INTO hidden_relay_users (channel_id, platform, external_username, action) VALUES (?, 'youtube', 'relaycook', 'hide')", [channelId]);
    const relayReply = await msg({ username: '[YT] RelayCook', is_global: true, message: 'Soup hidden relay reply' });
    await db.run('UPDATE chat_messages SET reply_to_id = ? WHERE id = ?', [soup, relayReply]);
    const moderated = await msg({ user_id: alice.id, username: 'filtered-handle', is_global: true });
    await db.run('UPDATE chat_messages SET is_filtered = 1 WHERE id = ?', [moderated]);
    const expired = await msg({ user_id: alice.id, username: 'expired-handle', is_global: true });
    await db.run("UPDATE chat_messages SET auto_delete_at = '2000-01-01 00:00:00' WHERE id = ?", [expired]);
    await db.addChatTimelineEvents('global', 0, [
        { ts: '2026-12-10 10:00:00', label: 'Tomato soup', message_id: soup },
        { ts: '2026-12-10 11:00:00', label: 'Soup cooking clip', kind: 'clip', message_id: clip },
        { ts: '2026-12-10 12:00:00', label: 'Soup saved broadcast', kind: 'save', message_id: saved },
        { ts: '2026-12-10 13:00:00', label: 'Soup room', kind: 'room', message_id: room },
        { ts: '2026-12-10 14:00:00', label: 'Soup hidden', kind: 'room', message_id: hidden },
        { ts: '2026-12-10 15:00:00', label: 'Soup expired', message_id: expired },
        { ts: '2026-12-10 16:00:00', label: 'Soup moderated', message_id: moderated },
        { ts: '2026-12-10 17:00:00', label: 'Soup removed text', message_id: removed },
        { ts: '2026-12-10 18:00:00', label: 'Soup opted out text', message_id: optedOutReply },
        { ts: '2026-12-10 18:01:00', label: 'Soup hidden relay line', message_id: hiddenRelay },
        { ts: '2026-12-10 18:02:00', label: 'Soup unresolved identity', message_id: unresolved },
        { ts: '2026-12-10 19:00:00', label: 'Legacy unlinked moment' },
    ]);
    await db.addChatTimelineEvents('room', 1, [
        { ts: '2026-12-10 15:00:00', label: 'Soup private room' },
    ]);

    for (const token of [undefined, bob.token, alice.token]) {
        const r = await h.http('GET', '/api/chat/ai/timeline?view=browser&q=soup&sort=popular', { token });
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.body.events.map((event) => event.label), [
            'Tomato soup recipe', 'Soup in a room', 'Soup', 'Soup cooking clip https://openvibe.live/clip/cooking',
        ]);
        assert.deepStrictEqual(r.body.events.map((event) => event.href), [
            `/?message=${soup}`, 'https://openvibe.live/u/' + streamer.subject_id,
            'https://openvibe.video/v/42', 'https://openvibe.live/clip/cooking',
        ]);
        assert.strictEqual(r.body.events[0].person, 'alice');
        assert.strictEqual(r.body.events[0].messages, 2);
        assert.ok(r.body.events.every((event) => !('metadata' in event) && !('source_id' in event)));
    }
    const first = await h.http('GET', '/api/chat/ai/timeline?view=browser&q=soup&sort=popular&limit=1');
    assert.strictEqual(first.body.events[0].label, 'Tomato soup recipe');
    assert.ok(first.body.nextCursor);
    await db.run('UPDATE chat_messages SET is_deleted = 1 WHERE id = ?', [room]);
    await db.run('UPDATE chat_messages SET is_deleted = 1 WHERE id = ?', [reply]);
    await db.run(`INSERT INTO chat_messages (username, message, message_type, is_global)
        SELECT 'baker', 'An unrelated baking note', 'chat', 1 FROM generate_series(1, 1001)`);
    const newReply = await msg({ message: 'a reply to the clip' });
    assert.ok(Number(newReply) - Number(clip) > 1000, 'an ordinary reply with intervening chat');
    await db.run('UPDATE chat_messages SET reply_to_id = ? WHERE id = ?', [clip, newReply]);
    const insert = await msg({ message: 'Soup just added', timestamp: '2026-12-10 12:30:00' });
    await db.addChatTimelineEvents('global', 0, [{ ts: '2026-12-10 12:30:00', label: 'Soup just added', message_id: insert }]);
    const second = await h.http('GET', '/api/chat/ai/timeline?view=browser&q=soup&sort=popular&limit=1&cursor=' + first.body.nextCursor);
    assert.deepStrictEqual(second.body.events.map(e => e.label), ['Soup']);
    assert.ok(second.body.hasMore);
    const third = await h.http('GET', '/api/chat/ai/timeline?view=browser&q=soup&sort=popular&limit=1&cursor=' + second.body.nextCursor);
    assert.deepStrictEqual(third.body.events.map(e => e.label), ['Soup cooking clip https://openvibe.live/clip/cooking']);
    assert.strictEqual(third.body.events[0].messages, 2);
    assert.strictEqual(third.body.hasMore, false);
    const currentPopular = await h.http('GET', '/api/chat/ai/timeline?view=browser&q=soup&sort=popular&limit=1');
    assert.strictEqual(currentPopular.body.events[0].href, 'https://openvibe.live/clip/cooking', 'the late reply changes fresh rankings only');
    await db.run('DELETE FROM chat_timeline_events WHERE message_id = ?', [insert]);
    await db.run('UPDATE chat_messages SET is_deleted = 0 WHERE id = ?', [room]);

    const legacy = await h.http('GET', '/api/chat/ai/timeline?view=browser&q=Legacy');
    assert.deepStrictEqual(legacy.body.events, []);
    const firstLegacyPage = await h.http('GET', '/api/chat/ai/timeline?limit=1&q=soup&paging=cursor');
    assert.ok(firstLegacyPage.body.nextCursor);
    const nextLegacyPage = await h.http('GET', '/api/chat/ai/timeline?limit=1&q=soup&paging=cursor&cursor=' + firstLegacyPage.body.nextCursor);
    assert.notStrictEqual(nextLegacyPage.body.events[0].id, firstLegacyPage.body.events[0].id);
    const oldApi = await h.http('GET', '/api/chat/ai/timeline?limit=25');
    const roomInsight = await h.http('GET', '/api/v1/rooms/global/insight');
    for (const labels of [oldApi.body.events.map(e => e.label), roomInsight.body.timeline.map(e => e.title)]) {
        assert.ok(!labels.some(label => /opted out text|removed text|Soup expired|Soup moderated/.test(label)));
    }
    const filtered = await h.http('GET', '/api/chat/ai/timeline?view=browser&topic=soup&kind=clip&person=bob');
    assert.strictEqual(filtered.status, 200, filtered.text);
    assert.deepStrictEqual(filtered.body.events.map((event) => event.label), ['Soup cooking clip https://openvibe.live/clip/cooking']);
    const older = await h.http('GET', '/api/chat/ai/timeline?view=browser&q=soup&sort=oldest&limit=2&offset=2');
    assert.strictEqual(older.status, 200, older.text);
    assert.deepStrictEqual(older.body.events.map((event) => event.label), ['Soup', 'Soup in a room']);
    assert.strictEqual(older.body.hasMore, false);
    assert.strictEqual((await h.http('GET', '/api/chat/ai/timeline?view=browser&offset=5001')).status, 400);
    const linked = await h.http('GET', `/?message=${soup}`);
    assert.strictEqual(linked.status, 200, linked.text.slice(0, 500));
    assert.ok(linked.text.includes('id="oc-global-timeline"'), 'the HTML includes the Global timeline');
    assert.ok(linked.text.includes(`data-id="${soup}"`), 'the link loads the source message in the feed');

});

// main's #1093 "switch the log off for this name": a relayed name's lines said while its log was off stay out of every
// public read, the Global timeline and its reply counts included; its chat copies stay out LOG_OFF_SETTLE_MIN longer.
t('Global timeline leaves out a relayed name\'s lines said while its log was off', async () => {
    const { LOG_OFF_SETTLE_MIN } = require('../server/archive/archive');
    assert.strictEqual(LOG_OFF_SETTLE_MIN, 15);
    const kale = (message, timestamp) => msg({ username: '[Kick] KaleFan', is_global: true, message, timestamp });
    const before = await kale('Kale said before the off', '2026-12-11 09:00:00');
    const during = await kale('Kale said while off', '2026-12-11 10:30:00');
    const settling = await kale('Kale copy landed late', '2026-12-11 11:05:00');
    const after = await kale('Kale said after it was back on', '2026-12-11 11:30:00');
    const offReply = await msg({ username: '[Kick] KaleFan', is_global: true, message: 'a reply while off', timestamp: '2026-12-11 10:40:00' });
    const onReply = await msg({ user_id: bob.id, username: 'bob', is_global: true, message: 'a reply from an account' });
    await db.run('UPDATE chat_messages SET reply_to_id = ? WHERE id IN (?, ?)', [before, offReply, onReply]);
    await db.run("INSERT INTO archive_name_offs (claim_id, platform, name_key, off_at, on_at) VALUES (0, 'kick', 'kalefan', '2026-12-11T10:00:00.000Z', '2026-12-11T11:00:00.000Z')");
    await db.addChatTimelineEvents('global', 0, [
        { ts: '2026-12-11 09:00:00', label: 'Kale before', message_id: before },
        { ts: '2026-12-11 10:30:00', label: 'Kale during', message_id: during },
        { ts: '2026-12-11 11:05:00', label: 'Kale settling', message_id: settling },
        { ts: '2026-12-11 11:30:00', label: 'Kale after', message_id: after },
    ]);
    try {
        const r = await h.http('GET', '/api/chat/ai/timeline?view=browser&q=kale&sort=oldest');
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.body.events.map((e) => e.label), ['Kale said before the off', 'Kale said after it was back on']);
        assert.strictEqual(r.body.events[0].messages, 2, 'the reply said while the log was off is not counted');
        const legacy = await h.http('GET', '/api/chat/ai/timeline?limit=25&q=kale');
        assert.strictEqual(legacy.status, 200, legacy.text);
        assert.ok(!legacy.body.events.some((e) => /while off|landed late/.test(e.label)), JSON.stringify(legacy.body.events));
        const sources = (await db.getPublicGlobalTimelineSources([before, during, settling, after])).map((row) => Number(row.id));
        assert.deepStrictEqual(sources.sort((a, b) => a - b), [before, after].map(Number).sort((a, b) => a - b));
    } finally {
        await db.run("DELETE FROM archive_name_offs WHERE name_key = 'kalefan'");
        await db.run('DELETE FROM chat_timeline_events WHERE message_id IN (?, ?, ?, ?)', [before, during, settling, after]);
    }
});

t('Global model and fallback reuse one source key without losing distinct same-time moments', async () => {
    const sourceTime = sqliteNow(-10 * 60e3);
    const firstSource = Number(await msg({ message: 'Ceramic kiln first opening', timestamp: sourceTime, stream_id: null, channel_user_id: null }));
    const secondSource = Number(await msg({ message: 'Ceramic kiln next opening', timestamp: sourceTime, stream_id: null, channel_user_id: null }));
    const result = (message_id, label, mins_ago) => ({ message_id, label, mins_ago });
    const refresh = async (timeline) => {
        aiClient._setClient({ runs: { create: async () => ({
            run: timeline ? { status: 'succeeded', output: { recent_overview: 'The kiln opened.', timeline } } : { status: 'failed' },
        }) } });
        await db.run("UPDATE chat_ai_summaries SET updated_at = ? WHERE scope = 'global'", [sqliteNow(-40 * 60e3)]);
        await msg({ message: 'Today we fired something' });
        await chatAi._tick();
    };
    const browse = async (cursor = '') => {
        const r = await h.http('GET', '/api/chat/ai/timeline?view=browser&q=ceramic%20kiln&sort=oldest&limit=1' + (cursor ? '&cursor=' + cursor : ''));
        assert.strictEqual(r.status, 200, r.text);
        return r.body;
    };

    await refresh([
        result(firstSource, 'A matching model title', 1),
        result(secondSource, 'A matching model title', 1),
        result(firstSource, 'A different model title', 5),
    ]);
    const page1 = await browse();
    assert.strictEqual(page1.events[0].href, '/?message=' + firstSource);
    assert.strictEqual(page1.events[0].ts, sourceTime);
    assert.ok(page1.nextCursor, 'distinct sources at the same date and model label survived');

    await refresh(null);
    assert.ok((await db.getChatAiSummary('global', 0, 'global')).overview.includes('has been chatting')
        || (await db.getChatAiSummary('global', 0, 'global')).overview.includes('have been chatting'), 'the fallback actually ran');
    // Concurrent writers, including a later paraphrase, must agree with the tick.
    await Promise.all([
        db.addChatTimelineEvents('global', 0, [result(firstSource, 'Later model title', 0)].map(event => ({ ...event, ts: sqliteNow() }))),
        db.addChatTimelineEvents('global', 0, [result(secondSource, 'Later model title', 0)].map(event => ({ ...event, ts: sqliteNow() }))),
    ]);
    const stored = await db.all("SELECT id, message_id, ts FROM chat_timeline_events WHERE scope = 'global' AND subject_id = 0 AND message_id = ANY(?) ORDER BY id", [[firstSource, secondSource]]);
    assert.deepStrictEqual(stored.map(e => [Number(e.message_id), e.ts]), [[firstSource, sourceTime], [secondSource, sourceTime]]);
    assert.strictEqual(Number(stored[0].id), page1.events[0].id);

    const page2 = await browse(page1.nextCursor);
    assert.deepStrictEqual(page2.events.map(e => e.href), ['/?message=' + secondSource]);
    assert.strictEqual(page2.hasMore, false, 'the original cursor cannot show the first source again');
    assert.deepStrictEqual((await browse()).events.map(e => e.id), [page1.events[0].id], 'a fresh cursor has the original stable ordering');
});

t('Global recording notices survive a dense chat batch, write failure and summary watermark', async () => {
    const token = h.serviceToken(['chat.message.send']);
    const write = async (vod, is_global) => {
        const r = await h.http('POST', '/internal/chat/messages', {
            token, body: {
                key: 'fixture-vod-notice-' + vod + '-' + is_global, is_global, message_type: 'system', user_id: null,
                username: 'OpenVibe.Live', message: 'A baker saved a broadcast.',
                metadata: { kind: 'vod_link', url: 'https://openvibe.live/vod/' + vod, vod_id: vod, title: 'Fixture bake ' + vod, duration: 180 },
                ...(is_global ? {} : { stream_id: streamId, channel_user_id: streamer.id }),
            },
        });
        assert.strictEqual(r.status, 200, r.text);
        return Number(r.body.id);
    };
    // More than one page of older incomplete notices cannot starve a valid one.
    await db.run(`INSERT INTO chat_messages (username, message, message_type, is_global, metadata)
        SELECT 'OpenVibe.Live', 'Recording announcement without a link', 'system', 1, ? FROM generate_series(1, 101)`,
    [JSON.stringify({ kind: 'vod_link' })]);
    const notice = await write(90991, true);
    await write(90992, false);
    await db.run(`INSERT INTO chat_messages (username, message, message_type, is_global)
        SELECT 'baker', 'Another ordinary baking note', 'chat', 1 FROM generate_series(1, 401)`);
    let workflowCalls = 0;
    aiClient._setClient({ runs: { create: async (workflow, input) => {
        if (workflow === chatAi.WORKFLOW_GLOBAL) {
            workflowCalls++;
            assert.ok(input.messages.every(m => Number(m.message_id) !== notice), 'recording notices are not sent to the model');
        }
        return { run: { status: 'succeeded', output: { recent_overview: 'Backlog handled.' } } };
    } } });
    const project = async () => {
        const r = await h.http('GET', '/api/chat/ai/timeline?view=browser&kind=save&q=fixture%20bake');
        assert.strictEqual(r.status, 200, r.text);
        return r.body.events.map(e => e.href);
    };

    let refused = false;
    const original = db.addChatTimelineEvents;
    db.addChatTimelineEvents = async (scope, subjectId, events) => {
        if (events.some(e => e.message_id === notice)) {
            refused = true;
            throw new Error('fixture notice store was briefly unavailable');
        }
        return original(scope, subjectId, events);
    };
    try {
        await db.run("UPDATE chat_ai_summaries SET updated_at = ? WHERE scope = 'global'", [sqliteNow(-40 * 60e3)]);
        await chatAi._tick();
    } finally {
        db.addChatTimelineEvents = original;
    }
    assert.strictEqual(refused, true, 'the separate notice pass reached the older recording');
    assert.deepStrictEqual(await project(), []);
    const summary = await db.getChatAiSummary('global', 0, 'global');
    assert.ok(Number(summary.last_message_id) > notice, 'the overview advanced beyond the notice');
    await chatAi._tick();
    assert.deepStrictEqual(await project(), ['https://openvibe.live/vod/90991']);
    await chatAi._tick();
    assert.deepStrictEqual(await project(), ['https://openvibe.live/vod/90991'], 'a successful notice is not duplicated');
    assert.strictEqual(workflowCalls, 1, 'notice retry does not run the model outside its existing cadence');
});

t('Global sends eligible channel context and explicit clip kinds to the workflow', async () => {
    const room = Number(await msg({ user_id: alice.id, username: 'alice', message: 'Cobalt fixture room discussion' }));
    const clip = Number(await msg({ user_id: alice.id, username: 'alice', message: 'Cobalt fixture clip (https://openvibe.video/c/19801). ' }));
    const streamRoom = Number(await msg({ user_id: alice.id, username: 'alice', channel_user_id: null, message: 'Cobalt fixture stream-only context' }));
    const globalOnly = Number(await msg({ user_id: alice.id, username: 'alice', channel_user_id: null, stream_id: null, message: 'Cobalt fixture video https://openvibe.video/watch?v=abcdefghijk' }));
    const excluded = Number(await msg({ user_id: bob.id, username: 'bob', is_global: false, message: 'Cobalt fixture outside Global https://openvibe.video/c/19802' }));
    let sent;
    aiClient._setClient({ runs: { create: async (workflow, input) => {
        if (workflow !== chatAi.WORKFLOW_GLOBAL) return { run: { status: 'failed' } };
        sent = input.messages;
        // Rendering and storage must resolve from the current eligible source, not a model's kind.
        const timeline = [room, clip, streamRoom, globalOnly, excluded].map(message_id => ({ message_id, label: 'Model title', mins_ago: 0, kind: 'save' }));
        return { run: { status: 'succeeded', output: { recent_overview: 'Cobalt fixture overview', timeline } } };
    } } });
    await db.run("UPDATE chat_ai_summaries SET updated_at = ? WHERE scope = 'global'", [sqliteNow(-40 * 60e3)]);
    await chatAi._tick();
    const byId = new Map(sent.map(row => [row.message_id, row]));
    assert.strictEqual(byId.get(room).where, '#streamer');
    assert.strictEqual(byId.get(streamRoom).where, '#streamer', 'legacy stream-only rows use the same channel');
    assert.strictEqual(byId.get(clip).where, '#streamer', 'clip classification does not discard room context');
    assert.strictEqual(byId.get(clip).kind, 'clip');
    assert.strictEqual(byId.get(globalOnly).where, 'global');
    assert.strictEqual(byId.get(globalOnly).kind, null, 'a general watch link cannot prove that it is a clip');
    assert.ok(!byId.has(excluded), 'context does not allow a non-Global source');
    assert.ok(!Object.hasOwn(byId.get(clip), 'href'), 'the workflow receives the established schema only');

    const href = 'https://openvibe.live/u/' + streamer.subject_id;
    const clipUrl = 'https://openvibe.video/c/19801';
    for (const token of [undefined, alice.token]) {
        const list = await h.http('GET', '/api/chat/ai/timeline?view=browser&q=Cobalt%20fixture', { token });
        assert.strictEqual(list.status, 200, list.text);
        const results = new Map(list.body.events.map(event => [event.label, [event.kind, event.href]]));
        assert.deepStrictEqual(results.get('Cobalt fixture room discussion'), ['room', href]);
        assert.deepStrictEqual(results.get('Cobalt fixture stream-only context'), ['room', href]);
        assert.deepStrictEqual(results.get('Cobalt fixture clip (https://openvibe.video/c/19801).'), ['clip', clipUrl]);
        assert.deepStrictEqual(results.get('Cobalt fixture video https://openvibe.video/watch?v=abcdefghijk'), ['ai', '/?message=' + globalOnly]);
        assert.strictEqual(results.size, 4);
    }
    assert.strictEqual((await h.http('GET', '/api/chat/ai/global')).body.insight.overview, 'Cobalt fixture overview');

    // Ordinary edits change classification without duplicating a cursor entry.
    await db.run('UPDATE chat_messages SET message = ?, edited_at = ov_now() WHERE id = ?', ['Cobalt fixture edited to remove the clip', clip]);
    const oldKind = await h.http('GET', '/api/chat/ai/timeline?view=browser&q=Cobalt%20fixture&kind=clip');
    assert.deepStrictEqual(oldKind.body.events, []);
    const newKind = await h.http('GET', '/api/chat/ai/timeline?view=browser&q=Cobalt%20fixture%20edited&kind=room');
    assert.deepStrictEqual(newKind.body.events.map(event => event.href), [href]);
    assert.strictEqual((await h.http('GET', '/api/chat/ai/global')).body.insight.overview, '');
});

t('Global extractive fallback recognizes the same public clip routes and channel', async () => {
    const liveClip = Number(await msg({ message: 'Indigo fixture clip https://openvibe.live/clip/indigo_12', channel_user_id: null, stream_id: null }));
    const card = Number(await msg({ message_type: 'clip', message: 'Indigo fixture trusted clip card' }));
    await db.run('UPDATE chat_messages SET metadata = ? WHERE id = ?', [JSON.stringify({ clip_id: 19803 }), card]);
    const room = Number(await msg({ message: 'Indigo fixture room chat' }));
    aiClient._setClient({ runs: { create: async () => ({ run: { status: 'failed' } }) } });
    await db.run("UPDATE chat_ai_summaries SET updated_at = ? WHERE scope = 'global'", [sqliteNow(-40 * 60e3)]);
    await chatAi._tick();
    const stored = await db.all("SELECT message_id, kind FROM chat_timeline_events WHERE scope = 'global' AND subject_id = 0 AND message_id = ANY(?) ORDER BY message_id", [[liveClip, card, room]]);
    assert.deepStrictEqual(stored.map(row => [Number(row.message_id), row.kind]), [[liveClip, 'clip'], [card, 'clip'], [room, 'room']]);
    const list = await h.http('GET', '/api/chat/ai/timeline?view=browser&q=Indigo%20fixture&kind=clip');
    assert.strictEqual(list.status, 200, list.text);
    assert.deepStrictEqual(new Set(list.body.events.map(event => event.href)), new Set(['https://openvibe.live/clip/indigo_12', 'https://openvibe.video/c/19803']));
});

t('Global recording attribution uses Live creator names and an honest legacy fallback', async () => {
    const token = h.serviceToken(['chat.message.send']);
    const write = async (id, message, name) => {
        const r = await h.http('POST', '/internal/chat/messages', {
            token, body: {
                key: 'fixture-author-vod-' + id, is_global: true, user_id: null, username: 'OpenVibe.Live', message_type: 'system', message,
                metadata: { kind: 'vod_link', url: 'https://openvibe.live/vod/' + id, vod_id: id, title: 'Magenta fixture VOD ' + id,
                    duration: 180, ...(name ? { name } : {}) },
            },
        });
        assert.strictEqual(r.status, 200, r.text);
    };
    await write(19811, '📼 Teal Baker saved a broadcast: “Magenta fixture VOD 19811” (3m) at https://openvibe.live/vod/19811', 'Teal Baker');
    await write(19812, '📼 Aiko Lin saved a broadcast: “Magenta fixture VOD 19812” (3m) at https://openvibe.live/vod/19812');
    await write(19813, 'OpenVibe.Live saved a broadcast');
    await chatAi._tick();
    for (const [person, id] of [['Teal Baker', 19811], ['Aiko Lin', 19812], ['OpenVibe.Live', 19813]]) {
        const r = await h.http('GET', '/api/chat/ai/timeline?view=browser&kind=save&q=Magenta%20fixture&person=' + encodeURIComponent(person));
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.body.events.map(event => [event.person, event.href]), [[person, 'https://openvibe.live/vod/' + id]]);
    }
});

// Main #1106: a line said in an unlisted stream (its own row, or its slot) stays out of Global. The timeline and the
// overview publish Global lines, so they leave it out too: no moment, no reply count, no batch line, no recording notice,
// and an overview whose batch holds a line of a stream made unlisted since is not shown.
t('Global timeline and overview leave out the lines of an unlisted stream', async () => {
    const slot = h.addStream(streamer.id, channelId, { title: 'Back room', managed: { id: 9910, slug: 'back-room', title: 'Back room', unlisted: 1 } });
    const quiet = h.addStream(streamer.id, channelId, { title: 'Quiet room' });
    h.live.streams.get(quiet).unlisted = 1;
    h.live.streams.get(streamId).unlisted = 0;
    await h.ctx.sync();
    const said = (stream_id, message) => msg({ user_id: alice.id, username: 'alice', stream_id, message });
    const listed = Number(await said(streamId, 'Saffron fixture listed line'));
    const inSlot = Number(await said(slot, 'Saffron fixture slot line'));
    const inQuiet = Number(await said(quiet, 'Saffron fixture quiet line'));
    const reply = Number(await said(quiet, 'a reply from the quiet room'));
    await db.run('UPDATE chat_messages SET reply_to_id = ? WHERE id = ?', [listed, reply]);
    const notice = Number(await msg({ stream_id: slot, username: 'OpenVibe.Live', message_type: 'system', message: 'Saffron fixture saved a broadcast' }));
    await db.run('UPDATE chat_messages SET metadata = ? WHERE id = ?', [JSON.stringify({ kind: 'vod_link', url: 'https://openvibe.live/vod/19910', vod_id: 19910, title: 'Saffron fixture VOD' }), notice]);
    await db.addChatTimelineEvents('global', 0, [
        { ts: sqliteNow(), label: 'listed', message_id: listed },
        { ts: sqliteNow(), label: 'slot', message_id: inSlot },
        { ts: sqliteNow(), label: 'quiet', message_id: inQuiet },
    ]);
    try {
        const browser = await h.http('GET', '/api/chat/ai/timeline?view=browser&q=Saffron%20fixture');
        assert.strictEqual(browser.status, 200, browser.text);
        assert.deepStrictEqual(browser.body.events.map((e) => e.label), ['Saffron fixture listed line']);
        assert.strictEqual(browser.body.events[0].messages, 1, 'a reply said in an unlisted stream is not counted');
        const legacy = await h.http('GET', '/api/chat/ai/timeline?limit=25&q=Saffron%20fixture');
        assert.strictEqual(legacy.status, 200, legacy.text);
        assert.deepStrictEqual(legacy.body.events.map((e) => Number(e.message_id)), [listed]);
        const sources = (await db.getPublicGlobalTimelineSources([listed, inSlot, inQuiet, notice])).map((row) => Number(row.id));
        assert.deepStrictEqual(sources, [listed], 'the overview check and the moments cite listed lines only');
        const batch = (await db.getChatMessagesForAi({ afterId: listed - 1, publicGlobal: true })).map((row) => Number(row.id));
        assert.deepStrictEqual(batch, [listed], 'the Global AI reads no line of an unlisted stream');
        assert.ok(!(await db.getUnrecordedGlobalNotices(listed)).some((row) => Number(row.id) === notice), 'nor its recording notice');

        aiClient._setClient({ runs: { create: async (workflow) => workflow !== chatAi.WORKFLOW_GLOBAL ? { run: { status: 'failed' } }
            : { run: { status: 'succeeded', output: { recent_overview: 'Saffron fixture overview', timeline: [] } } } } });
        await db.run("UPDATE chat_ai_summaries SET updated_at = ? WHERE scope = 'global'", [sqliteNow(-40 * 60e3)]);
        await chatAi._tick();
        assert.strictEqual((await h.http('GET', '/api/chat/ai/global')).body.insight.overview, 'Saffron fixture overview');
        h.live.streams.get(streamId).unlisted = 1;
        await h.ctx.sync();
        assert.strictEqual((await h.http('GET', '/api/chat/ai/global')).body.insight.overview, '', 'its batch now holds an unlisted line');
        assert.deepStrictEqual((await h.http('GET', '/api/chat/ai/timeline?view=browser&q=Saffron%20fixture')).body.events, []);
    } finally {
        h.live.streams.get(streamId).unlisted = 0;
        await h.ctx.sync();
        await db.run('DELETE FROM chat_timeline_events WHERE message_id = ANY(?)', [[listed, inSlot, inQuiet, notice]]);
    }
});

const checkedUpTo = async (uid) => {
    const row = await db.get('SELECT checked_upto_id FROM chat_ai_user_checks WHERE user_id = ?', [uid]);
    return row ? Number(row.checked_upto_id) : null;
};
function countErased() {
    const erased = new Map();
    const real = db.deleteChatAiSubjectMemory;
    db.deleteChatAiSubjectMemory = async (uid, ...rest) => { erased.set(Number(uid), (erased.get(Number(uid)) || 0) + 1); return real(uid, ...rest); };
    erased.restore = () => { db.deleteChatAiSubjectMemory = real; };
    return erased;
}
// Only these people are in the pass's window: the lines of the earlier tests are moved out of it.
const onlyInWindow = (ids) => db.run('UPDATE chat_messages SET timestamp = ? WHERE user_id IS NOT NULL AND user_id <> ALL(?)', [sqliteNow(-30 * 86400e3), ids]);
// A profile two days old: due for its daily refresh.
async function staleProfile(uid, lastId) {
    await db.upsertChatAiSummary({ scope: 'user', subject_id: uid, window: 'rolling', overview: 'old', memory_json: '', timeline_json: '[]', last_message_id: lastId });
    await db.run("UPDATE chat_ai_summaries SET updated_at = ? WHERE scope = 'user' AND subject_id = ?", [sqliteNow(-2 * 86400e3), uid]);
}
const freshSince = async (uid, lineId) => {
    const row = await db.getChatAiSummary('user', uid, 'rolling');
    return !!row && Number(row.last_message_id) >= lineId;
};

t('people who did not allow AI use do not hold up the profiles of the people who did', async () => {
    const consent = require('../server/net/consent');
    consent._reset();
    await db.run('DELETE FROM chat_ai_user_checks');
    const carl = h.addUser('carl', { subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2B1' });
    const dora = h.addUser('dora', { subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2B2' });
    const erin = h.addUser('erin', { subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2B3' });
    for (const u of [carl, dora, erin]) await h.ctx.upsertUser(h.live.users.get(u.id));
    h.consent.allowed.add(erin.subject_id);   // carl and dora left AI use off, as every account starts
    await onlyInWindow([carl.id, dora.id, erin.id]);
    for (let i = 0; i < 30; i++) { await msg({ user_id: carl.id, username: 'carl', message: `carl line ${i}` }); await msg({ user_id: dora.id, username: 'dora', message: `dora line ${i}` }); }
    const erinLine = await msg({ user_id: erin.id, username: 'erin', message: 'erin talks about gardens' });
    await staleProfile(erin.id, erinLine - 1);
    aiClient._setClient({ runs: { create: async () => ({ run: { status: 'failed' } }) } });   // the extractive profile
    const erased = countErased();
    try {
        await chatAi._userPass();
        assert.deepStrictEqual([erased.get(carl.id), erased.get(dora.id)], [1, 1], 'the pass reads the two busy chatters');
        assert.strictEqual(await freshSince(erin.id, erinLine), true, 'and still refreshes the person who allowed it: they asked nothing of the AI');
        await chatAi._userPass();
        assert.deepStrictEqual([erased.get(carl.id), erased.get(dora.id)], [1, 1], 'nothing new from carl and dora: not read again');

        // Network cannot be asked: carl's new line is read, and he is tried again on the next pass.
        await msg({ user_id: carl.id, username: 'carl', message: 'carl again' });
        consent._reset();
        h.consent.down = true;
        await chatAi._userPass();
        assert.strictEqual(erased.get(carl.id), 2, 'a newer line brings him back');
        await chatAi._userPass();
        assert.strictEqual(erased.get(carl.id), 3, 'a check that failed does not count as read');
        h.consent.down = false;
        consent._reset();
        await chatAi._userPass();
        assert.strictEqual(erased.get(carl.id), 4);
        await chatAi._userPass();
        assert.strictEqual(erased.get(carl.id), 4, 'answered: left out again');
        await db.run('UPDATE chat_ai_user_checks SET checked_at = ? WHERE user_id = ?', [sqliteNow(-25 * 3600e3), carl.id]);   // a day later
        await chatAi._userPass();
        assert.strictEqual(erased.get(carl.id), 5, 'checked again after a day');
    } finally {
        erased.restore();
        h.consent.down = false;
        consent._reset();
        await db.run('DELETE FROM chat_ai_user_checks');
    }
});

t('a consent answer cut short is not taken for "not allowed": the person is tried again on the next pass', async () => {
    const consent = require('../server/net/consent');
    consent._reset();
    await db.run('DELETE FROM chat_ai_user_checks');
    const fay = h.addUser('fay', { subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2C1' });
    await h.ctx.upsertUser(h.live.users.get(fay.id));
    h.consent.allowed.add(fay.subject_id);   // she allowed it
    await onlyInWindow([fay.id]);
    const line = await msg({ user_id: fay.id, username: 'fay', message: 'fay talks about kites' });
    await staleProfile(fay.id, line - 1);
    aiClient._setClient({ runs: { create: async () => ({ run: { status: 'failed' } }) } });
    try {
        h.consent.truncated = true;   // Network answers 200 with half a body
        await assert.rejects(consent.allowedSubjects([fay.subject_id], { strict: true }), /unavailable/, 'an unreadable answer is a failed check');
        consent._reset();
        await chatAi._userPass();
        assert.strictEqual(await checkedUpTo(fay.id), null, 'not marked as read');
        assert.strictEqual(await freshSince(fay.id, line), false);
        h.consent.truncated = false;
        consent._reset();   // the 30 s hold of a failed check has passed by the next pass (three minutes)
        await chatAi._userPass();
        assert.strictEqual(await freshSince(fay.id, line), true, 'her profile is made on the next pass');
    } finally {
        h.consent.truncated = false;
        consent._reset();
        await db.run('DELETE FROM chat_ai_user_checks');
    }
});

t('more people who did not allow AI use than any bound, ranked ahead: the person who did is still reached', async () => {
    const consent = require('../server/net/consent');
    consent._reset();
    await db.run('DELETE FROM chat_ai_user_checks');
    const gina = h.addUser('gina', { subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2C2' });
    await h.ctx.upsertUser(h.live.users.get(gina.id));
    h.consent.allowed.add(gina.subject_id);
    const QUIET = 502, base = 880000;
    await onlyInWindow([gina.id]);
    // 502 chatters with no profile yet (so ranked first) and no line allowed for AI (no Network subject).
    await db.run(`INSERT INTO chat_messages (stream_id, user_id, username, message, message_type, is_global, channel_user_id, timestamp, subject_id)
        SELECT ?, ? + g, 'quiet' || g, 'a quiet line', 'chat', 1, ?, ?, NULL FROM generate_series(1, ?) g`, [streamId, base, streamer.id, sqliteNow(), QUIET]);
    const line = await msg({ user_id: gina.id, username: 'gina', message: 'gina talks about trains' });
    await staleProfile(gina.id, line - 1);
    aiClient._setClient({ runs: { create: async () => ({ run: { status: 'failed' } }) } });
    const erased = countErased();
    try {
        let passes = 0;
        while (!(await freshSince(gina.id, line)) && passes < 8) { await chatAi._userPass(); passes++; }
        assert.strictEqual(await freshSince(gina.id, line), true, `gina's profile is made (after ${passes} passes)`);
        assert.ok(passes <= 6, `within a few passes: ${passes}`);
        const quiet = [...erased.keys()].filter((uid) => uid > base && uid <= base + QUIET);
        assert.strictEqual(quiet.length, QUIET, 'every quiet chatter was read');
        assert.ok(quiet.every((uid) => erased.get(uid) === 1), 'each once: a person read with nothing new is not read again');
        assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM chat_ai_user_checks WHERE user_id > ? AND user_id <= ?', [base, base + QUIET])).n), QUIET);
    } finally {
        erased.restore();
        consent._reset();
        await db.run('DELETE FROM chat_messages WHERE user_id > ? AND user_id <= ?', [base, base + QUIET]);
        await db.run('DELETE FROM chat_ai_user_checks');
    }
});

t('an account deleted while the pass works through its list leaves no check row behind', async () => {
    const { ids } = require('openvibe-contracts');
    const accountData = require('../server/chat/account-data');
    const consent = require('../server/net/consent');
    consent._reset();
    await db.run('DELETE FROM chat_ai_user_checks');
    const hana = h.addUser('hana', { subject: ids.newId('user') });
    const ivan = h.addUser('ivan', { subject: ids.newId('user') });
    for (const u of [hana, ivan]) await h.ctx.upsertUser(h.live.users.get(u.id));
    await onlyInWindow([hana.id, ivan.id]);   // neither allowed AI use
    for (let i = 0; i < 20; i++) await msg({ user_id: hana.id, username: 'hana', message: `hana line ${i}` });
    for (let i = 0; i < 10; i++) await msg({ user_id: ivan.id, username: 'ivan', message: `ivan line ${i}` });
    const erase = (u) => accountData.apply({ event_id: ids.newId('event'), event_type: 'network.account.deleted', version: 1, source: 'network',
        actor: { type: 'user', id: u.subject_id }, timestamp: new Date().toISOString(), visibility: 'internal', subject: { type: 'user', id: u.subject_id },
        payload: { deletion_id: `del_${ids.ulid()}`, subject: u.subject_id, aliases: [], requested_at: new Date().toISOString(), deleted_at: new Date().toISOString() } },
    { send: async () => ({ ok: true, status: 200 }) });
    const real = consent.filterRows;
    const asked = [];
    // Network takes its time with each person; meanwhile both accounts are deleted: ivan (still waiting in the list) during
    // hana's check, and hana during her own.
    consent.filterRows = async (rows, opts) => {
        const uid = Number(rows[0].user_id);
        asked.push(uid);
        const answer = await real(rows, opts);
        if (uid === hana.id) { await erase(ivan); await erase(hana); }
        return answer;
    };
    const realMark = db.markChatAiUserChecked;
    const marked = [];
    db.markChatAiUserChecked = async (uid, upto) => { marked.push(Number(uid)); return realMark(uid, upto); };
    try {
        await chatAi._userPass();
        assert.strictEqual(asked[0], hana.id, 'hana is first in the list');
        assert.deepStrictEqual(marked.sort(), [hana.id, ivan.id].sort(), 'both were found with nothing to read');
        assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM chat_messages WHERE user_id = ANY(?)', [[hana.id, ivan.id]])).n), 0, 'both accounts were deleted');
        assert.deepStrictEqual([await checkedUpTo(hana.id), await checkedUpTo(ivan.id)], [null, null], 'no check row for either deleted account');
        // A chatter still here is marked as before.
        const jana = h.addUser('jana', { subject: ids.newId('user') });
        await h.ctx.upsertUser(h.live.users.get(jana.id));
        const janaLine = await msg({ user_id: jana.id, username: 'jana', message: 'jana line' });
        await chatAi._userPass();
        assert.strictEqual(await checkedUpTo(jana.id), janaLine, 'jana is marked up to her line');
    } finally {
        db.markChatAiUserChecked = realMark;
        consent.filterRows = real;
        consent._reset();
        await db.run('DELETE FROM chat_ai_user_checks');
    }
});

t.run(async () => { try { chatAi.stop(); } catch { /* */ } });
