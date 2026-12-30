'use strict';
/**
 * The AI's notes leave out somebody's hard moment (server/ai/hard-moments.js): the Global summary and its timeline, a channel's
 * summary, a person's profile and a person's day notes never get such a line or the answers to it, an answer from the model
 * that speaks of it all the same is not saved, the Global timeline shows no moment that cites one, and
 * scripts/forget-hard-moments.js counts (ids and scopes only) and then takes out the notes written before. The lines stay in
 * the chat as they are. Every line here is invented.
 */
const assert = require('assert');
const { boot, suite, sqliteNow } = require('./helpers');

const t = suite('ai-notes-hard-moments');
let h, db, chatAi, aiClient, personMemory, streamer, fern, moth, channelId, streamId;
const HARD = 'honestly im not safe tonight';
const ANSWER = 'are you ok? please talk to someone';
const WORDS = /not safe|talk to someone|kms|want to die|wants to die/i;
let calls = [];
let answer = () => ({});
const fake = () => aiClient._setClient({ runs: { create: async (workflow, input) => {
    calls.push({ workflow, input });
    return { run: { status: 'succeeded', output: answer(workflow, input) } };
} } });

const msg = async (o) => Number((await db.run(`INSERT INTO chat_messages (stream_id, user_id, username, message, message_type, is_global, channel_user_id, timestamp, subject_id)
    VALUES (?, ?, ?, ?, 'chat', ?, ?, ?, ?)`, [streamId, o.user.id, o.user.username, o.message, o.global === false ? 0 : 1, streamer.id,
    o.timestamp || sqliteNow(-60e3), o.user.subject_id])).lastInsertRowid);

t('boot', async () => {
    h = await boot({ env: { CHAT_AI_ENABLED: '1', CHAT_PERSON_MEMORY_ENABLED: '1', CHAT_WEB_URL: 'https://openvibe.chat' } });
    db = require('../server/db/database');
    chatAi = require('../server/ai/chat-ai');
    aiClient = require('../server/ai/client');
    personMemory = require('../server/ai/person-memory');
    streamer = h.addUser('hardstreamer', { role: 'streamer', subject: `usr_${'H'.repeat(26)}` });
    fern = h.addUser('pixelfern', { subject: `usr_${'F'.repeat(26)}` });
    moth = h.addUser('quietmoth', { subject: `usr_${'M'.repeat(26)}` });
    for (const u of [streamer, fern, moth]) h.consent.allowed.add(u.subject_id);
    channelId = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channelId);
    await h.ctx.sync();
    fake();
});

let hardId, answerId, ordinaryId;
t('Global: the hard line and the answer to it never reach the model, and a note that speaks of it is not saved', async () => {
    ordinaryId = await msg({ user: moth, message: 'cut the rope in level 3', timestamp: sqliteNow(-5 * 60e3) });
    hardId = await msg({ user: fern, message: HARD, timestamp: sqliteNow(-4 * 60e3) });
    answerId = await msg({ user: moth, message: ANSWER, timestamp: sqliteNow(-3 * 60e3) });
    await msg({ user: moth, message: 'kill the boss first, then loot', timestamp: sqliteNow(-2 * 60e3) });
    answer = () => ({ recent_overview: 'An anon joked that they were not safe.', memory: '',
        timeline: [{ label: 'Troll moment', detail: 'pixelfern said kms', mins_ago: 2, message_id: ordinaryId }] });
    await chatAi._refreshGlobal();
    const global = calls.find((c) => c.workflow === chatAi.WORKFLOW_GLOBAL);
    assert.ok(global, 'the model was asked');
    const sent = JSON.stringify(global.input);
    assert.ok(sent.includes('cut the rope in level 3') && sent.includes('kill the boss first'), 'ordinary game lines are read');
    assert.ok(!WORDS.test(sent), 'neither the hard line nor its answer is read');
    const row = await db.getChatAiSummary('global', 0, 'global');
    assert.ok(row && !WORDS.test(`${row.overview} ${row.memory_json} ${row.topics_json}`), 'the refused answer was not saved');
    const events = await db.all("SELECT label, detail FROM chat_timeline_events WHERE scope = 'global'");
    assert.ok(!events.some((e) => WORDS.test(`${e.label} ${e.detail}`) || e.label === 'Troll moment'), 'nor its moment');
    const lines = await db.all('SELECT message FROM chat_messages WHERE id = ANY(?) ORDER BY id', [[hardId, answerId]]);
    assert.deepStrictEqual(lines.map((l) => l.message), [HARD, ANSWER], 'the lines stay in the chat as they are');
});

t('the Global timeline shows no moment that cites a hard line, also one written before', async () => {
    await db.addChatTimelineEvents('global', 0, [{ ts: sqliteNow(-4 * 60e3), label: 'an older moment', detail: '', kind: 'moment', message_id: hardId }]);
    const res = await h.http('GET', '/api/chat/ai/timeline?view=browser');
    assert.strictEqual(res.status, 200);
    assert.ok(!res.body.events.some((e) => Number(e.message_id) === hardId || WORDS.test(e.label)), JSON.stringify(res.body.events));
});

t('a channel summary and a person\'s profile read neither, and refuse an answer that speaks of it', async () => {
    calls = [];
    for (const [user, message] of [[moth, 'rope bridge speedrun is so good'], [fern, 'gonna buy a rope tonight'], [fern, 'honestly not ok']]) {
        await msg({ user, message, global: false, timestamp: sqliteNow(-60e3) });
    }
    answer = () => ({ recent_overview: 'The chat played a rope bridge level.', memory: 'Regulars speedrun.', timeline: [] });
    await chatAi._refreshChannel({ channel_id: streamer.id, max_id: await db.getMaxChatMessageId() });
    const channel = calls.find((c) => c.workflow === chatAi.WORKFLOW_GLOBAL);
    assert.ok(channel && JSON.stringify(channel.input).includes('rope bridge speedrun'), 'the ordinary line is read');
    assert.ok(!/buy a rope|not ok/.test(JSON.stringify(channel.input)), 'a rope beside "not ok" is not');
    assert.strictEqual((await db.getChatAiSummary('channel', streamer.id, 'rolling')).overview, 'The chat played a rope bridge level.');

    calls = [];
    answer = () => ({ overview_24h: 'pixelfern wants to die after every loss (a joke).', overview_alltime: 'A regular.', memory: '', timeline: [] });
    await chatAi._refreshUser(fern.id, await db.getMaxChatMessageId());
    const profile = calls.find((c) => c.workflow === chatAi.WORKFLOW_PROFILE);
    assert.ok(!profile || !WORDS.test(JSON.stringify(profile.input)), 'the person\'s own hard lines are not read');
    const row = await db.getChatAiSummary('user', fern.id, 'rolling');
    assert.ok(!row || !WORDS.test(`${row.overview} ${row.memory_json} ${row.timeline_json}`), 'the refused profile was not saved');
});

t('a withdrawn consent erases the profile, also when every line of that person is left out', async () => {
    const reed = h.addUser('stillreed', { subject: `usr_${'R'.repeat(26)}` });
    h.consent.allowed.add(reed.subject_id);
    await h.ctx.sync();
    await msg({ user: reed, message: 'the soup came out great', global: false, timestamp: sqliteNow(-40 * 3600e3) });
    answer = () => ({ overview_24h: 'Cooks.', overview_alltime: 'A cook.', memory: 'Cooks soup.', timeline: [] });
    await chatAi._refreshUser(reed.id, await db.getMaxChatMessageId());
    assert.ok(/Cooks|cook/.test((await db.getChatAiSummary('user', reed.id, 'rolling')).overview), 'there is a profile');
    h.consent.allowed.delete(reed.subject_id);
    require('../server/net/consent')._reset();   // the answer is remembered for a while
    await msg({ user: reed, message: HARD, global: false, timestamp: sqliteNow(-60e3) });
    calls = [];
    await chatAi._refreshUser(reed.id, await db.getMaxChatMessageId());
    assert.ok(!(await db.getChatAiSummary('user', reed.id, 'rolling')), 'the profile is gone');
    assert.strictEqual(calls.length, 0, 'and the model was asked nothing');
});

t('a person\'s day notes leave it out too', async () => {
    calls = [];
    const yesterday = new Date(Date.now() - 86400000).toISOString().replace('T', ' ').slice(0, 19);
    for (const message of ['brb getting snacks', 'i just want to die honestly', 'lol kms', 'gg']) {
        await db.run(`INSERT INTO chat_messages (user_id, channel_user_id, username, subject_id, message, timestamp) VALUES (?, ?, ?, ?, ?, ?)`,
            [moth.id, streamer.id, moth.username, moth.subject_id, message, yesterday]);
    }
    answer = () => ({ summary: 'quietmoth said they want to die.', topics: [], highlights: [], tone: '', catchphrases: [] });
    await personMemory.tick();
    for (const c of calls.filter((x) => x.workflow === 'chat.person-memory')) assert.ok(!WORDS.test(JSON.stringify(c.input)), 'not read');
    const stored = await db.all('SELECT summary, topics, highlights, catchphrases FROM person_chat_memory WHERE user_id = ?', [moth.id]);
    assert.ok(stored.length, 'the day still has its notes');
    assert.ok(!WORDS.test(JSON.stringify(stored)), JSON.stringify(stored));
});

t('forget-hard-moments counts ids and scopes only, then takes the older notes out', async () => {
    const script = require('../scripts/forget-hard-moments');
    // Notes an older release wrote.
    await db.run(`INSERT INTO chat_ai_summaries (scope, subject_id, "window", overview, memory_json, timeline_json, topics_json)
        VALUES ('room', 4242, 'rolling', 'They speedrun on Fridays. Someone said they were not safe.', '', ?, '[]')`,
    [JSON.stringify([{ ts: sqliteNow(), label: 'Troll moment', detail: 'an anon said kms' }, { ts: sqliteNow(), label: 'Boss down', detail: '' }])]);
    await db.addChatTimelineEvents('channel', streamer.id, [{ ts: sqliteNow(), label: 'pixelfern is not safe', detail: '', kind: 'moment' }]);
    await db.run(`INSERT INTO person_chat_memory (user_id, channel_user_id, level, period_start, summary) VALUES (?, 0, 'day', '2026-12-29', 'Said they want to die.')`, [fern.id]);
    const since = new Date(Date.now() - 86400000 * 3).toISOString();

    const counted = await script.run(db, { since });
    const said = JSON.stringify(counted);
    assert.strictEqual(counted.applied, false);
    assert.ok(counted.lines.chat.includes(hardId) && counted.lines.chat.includes(answerId), said);
    assert.ok(!counted.lines.chat.includes(ordinaryId), said);
    assert.ok(counted.notes.some((n) => n.table === 'chat_ai_summaries' && n.scope === 'room' && n.subject_id === 4242), said);
    assert.ok(counted.notes.some((n) => n.table === 'chat_timeline_events' && n.scope === 'channel'), said);
    assert.ok(counted.notes.some((n) => n.table === 'person_chat_memory' && n.subject_id === fern.id), said);
    assert.ok(!WORDS.test(said) && !said.includes('Troll') && !said.includes('speedrun'), 'no text is said');
    assert.ok(/not safe/.test((await db.get("SELECT overview FROM chat_ai_summaries WHERE scope = 'room' AND subject_id = 4242")).overview), 'counting changes nothing');

    const applied = await script.run(db, { since, apply: true });
    assert.strictEqual(applied.applied, true);
    const room = await db.get("SELECT overview, timeline_json FROM chat_ai_summaries WHERE scope = 'room' AND subject_id = 4242");
    assert.strictEqual(room.overview, 'They speedrun on Fridays.');
    assert.deepStrictEqual(JSON.parse(room.timeline_json).map((e) => e.label), ['Boss down']);
    assert.ok(!(await db.all("SELECT label FROM chat_timeline_events WHERE scope = 'channel'")).some((e) => WORDS.test(e.label)));
    assert.strictEqual((await db.all('SELECT 1 FROM person_chat_memory WHERE user_id = ? AND period_start = ?', [fern.id, '2026-12-29'])).length, 0);
    const lines = await db.all('SELECT message, ai_forgotten_at FROM chat_messages WHERE id = ANY(?) ORDER BY id', [[hardId, answerId]]);
    assert.deepStrictEqual(lines.map((l) => l.message), [HARD, ANSWER], 'the lines stay as they are');
    assert.ok(lines.every((l) => l.ai_forgotten_at), 'and the AI never reads them again');
    assert.deepStrictEqual((await script.run(db, { since })).notes, [], 'nothing is left to count');
    await assert.rejects(() => script.run(db, { since: 'soon' }), /--since needs a date/);
});

t.run();
