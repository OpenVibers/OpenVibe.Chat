'use strict';
/**
 * What the AI kept of an OpenVibe.Live channel its owner took out of the public log (/logs/mine, no code):
 *  - the channel's AI summary (GET /api/v1/rooms/channel:<id>/insight): its overview, memory and timeline are forgotten at
 *    the press; while out only the owner and staff read it (never from a shared cache), everybody else gets what a channel
 *    nobody spoke in gets; a summary the job began before the press writes nothing after it;
 *  - person notes (server/ai/person-memory.js): the channel's lines are not read, its notes are not shown, and forgetOut()
 *    forgets them a few people at a time; the notes of all channels are made again from the other channels only.
 * Back in, the AI reads the lines again from then on. Another channel's notes and summary do not change. The lines stay.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('archive-own-channel-ai');
const SITE = 'https://openvibe.chat';
let h, db, chatAi, aiClient, memory, owner, other, viewer, staff, quiet, chA, streamA, streamB, captured;
const yesterday = (s = 0) => new Date(Date.now() - 86400e3 + s * 1000).toISOString().slice(0, 19).replace('T', ' ');
const say = async (stream, channelUser, text, at) => Number((await db.get(`INSERT INTO chat_messages (stream_id, user_id, username, message, message_type, is_global, is_deleted, is_filtered, subject_id, timestamp, channel_user_id)
    VALUES (?, ?, ?, ?, 'chat', 0, 0, 0, ?, ?, ?) RETURNING id`, [stream, viewer.id, viewer.username, text, viewer.subject_id, at, channelUser])).id);
const insight = (who) => h.http('GET', `/api/v1/rooms/channel:${owner.id}/insight`, { token: who ? who.token : undefined });
const sw = (log) => fetch(`${h.base}/logs/mine/room/openvibe/${chA}/log`, { method: 'POST', redirect: 'manual', body: `log=${log}`,
    headers: { origin: SITE, cookie: `ov_token=${owner.token}`, 'content-type': 'application/x-www-form-urlencoded' } });
const words = (m) => [...new Set(JSON.stringify(m || '').match(/\b(maple|birch) \w+/g) || [])].join(', ');
const notes = async (channel) => db.all('SELECT * FROM person_chat_memory WHERE user_id = ? AND channel_user_id = ? ORDER BY level, period_start', [viewer.id, channel]);

t('boot: a viewer talks in two Live channels; the AI summarises one and keeps notes of both', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1', CHAT_LOGS_MINE_ROOMS: '1', CHAT_AI_ENABLED: '1', CHAT_PERSON_MEMORY_ENABLED: '1' } });
    db = require('../server/db/database');
    chatAi = require('../server/ai/chat-ai');
    aiClient = require('../server/ai/client');
    memory = require('../server/ai/person-memory');
    owner = h.addUser('aiowner', { subject: `usr_${'A'.repeat(26)}` });
    other = h.addUser('aiother', { subject: `usr_${'B'.repeat(26)}` });
    viewer = h.addUser('aiviewer', { subject: `usr_${'C'.repeat(26)}` });
    staff = h.addUser('aistaff', { role: 'admin', subject: `usr_${'D'.repeat(26)}` });
    quiet = h.addUser('aiquiet', { subject: `usr_${'E'.repeat(26)}` });
    for (const u of [owner, other, viewer]) h.consent.allowed.add(u.subject_id);
    chA = h.addChannel(owner.id); const chB = h.addChannel(other.id);
    streamA = h.addStream(owner.id, chA); streamB = h.addStream(other.id, chB);
    await h.ctx.sync();
    // The model says back the words it was shown: what a note holds is what it read.
    aiClient._setClient({ runs: { create: async (workflow, input) => ({ run: { status: 'succeeded', output: workflow === 'chat.person-memory'
        ? { summary: `Talked of ${words(input.sources_text)}`, topics: [], highlights: [], tone: '', catchphrases: [] }
        : { recent_overview: `The chat: ${words(input.messages)}`, memory: `Regulars: ${words(input.messages)}`, timeline: [{ label: `Moment: ${words(input.messages)}`, detail: '', mins_ago: 1 }] } } }) } });
    await say(streamA, owner.id, 'maple syrup', yesterday());
    await say(streamB, other.id, 'birch bark', yesterday(1));
    await chatAi._refreshChannel({ channel_id: owner.id, max_id: await db.getMaxChatMessageId() });
    captured = await db.getChannelMessagesForAi({ channelUserId: owner.id, limit: 50 });
    for (let i = 0; i < 3; i++) await memory.tick();
    const seen = await insight(null);
    assert.strictEqual(seen.body.state, 'ready');
    assert.ok(/maple syrup/.test(seen.body.overview.text) && /maple syrup/.test(JSON.stringify(seen.body.timeline)), 'the summary and its moment quote the channel');
    assert.ok(/maple syrup/.test(JSON.stringify(await memory.read(viewer.id, { channelId: owner.id }))), 'the notes of the channel');
    assert.ok(/maple syrup/.test(JSON.stringify(await memory.read(viewer.id))) && /birch bark/.test(JSON.stringify(await memory.read(viewer.id))), 'the notes of all channels hold both');
});

t('out: the summary is forgotten at once; a stranger gets a channel nobody spoke in, the owner and staff read it privately', async () => {
    const pressed = await sw('off'); assert.match(pressed.headers.get('location') || '', /done=off/);
    const row = await db.getChatAiSummary('channel', owner.id, 'rolling');
    assert.ok(!/maple/.test(`${row.overview} ${row.memory_json} ${row.timeline_json} ${row.topics_json}`), `the kept copy goes at once, not after 6 h: ${JSON.stringify(row)}`);
    assert.strictEqual(Number((await db.get("SELECT COUNT(*) AS n FROM chat_timeline_events WHERE scope = 'channel' AND subject_id = ?", [owner.id])).n), 0);
    const nobody = await h.http('GET', `/api/v1/rooms/channel:${quiet.id}/insight`);
    for (const who of [null, viewer, other]) {
        const r = await insight(who);
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body, nobody.body, `${who ? who.username : 'signed out'}: as a channel nobody spoke in`);
    }
    for (const who of [owner, staff]) {
        const r = await insight(who);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.headers.get('cache-control'), 'private, no-store', `${who.username}: never from a shared cache`);
    }
});

t('out: a summary the job began before the press writes nothing after it; a new run reads nothing', async () => {
    const read = db.getChannelMessagesForAi;
    db.getChannelMessagesForAi = async () => captured;   // what the job read just before the press
    try { assert.strictEqual(await chatAi._refreshChannel({ channel_id: owner.id, max_id: await db.getMaxChatMessageId() }), false); }
    finally { db.getChannelMessagesForAi = read; }
    await chatAi._refreshChannel({ channel_id: owner.id, max_id: await db.getMaxChatMessageId() });
    const row = await db.getChatAiSummary('channel', owner.id, 'rolling');
    assert.ok(!/maple/.test(`${row.overview} ${row.memory_json} ${row.timeline_json}`), 'nothing written back');
    assert.ok(!/maple/.test(JSON.stringify((await insight(owner)).body)), 'not even for the owner');
});

t('out: person notes neither read nor show the channel, then forget it in small steps; other notes stay', async () => {
    const birch = await notes(other.id);
    assert.deepStrictEqual(await memory.read(viewer.id, { channelId: owner.id }), []);
    assert.ok(!/maple/.test(JSON.stringify(await memory.read(viewer.id))), 'the notes of all channels made with it are not shown');
    for (const level of ['day', 'week', 'month']) assert.ok(/birch bark/.test(JSON.stringify(await memory.read(viewer.id, { channelId: other.id, level }))), `the other channel's ${level}`);
    const kept = JSON.stringify(await notes(owner.id));
    await say(streamA, owner.id, 'maple leaf', yesterday(2));
    for (let i = 0; i < 3; i++) await memory.tick();
    assert.strictEqual(JSON.stringify(await notes(owner.id)), kept, 'a new line of the channel is not read');
    assert.strictEqual(await memory.forgetOut({ people: 1 }), 1);
    assert.deepStrictEqual(await notes(owner.id), [], "the channel's notes are gone");
    const all = await notes(-1);
    assert.deepStrictEqual(all.map((r) => r.level).sort(), ['day', 'month', 'week'], 'the notes of all channels are made again');
    for (const r of all) assert.ok(/birch bark/.test(r.summary) && !/maple/.test(JSON.stringify(r)), `${r.level}: from the other channel only`);
    assert.deepStrictEqual(await notes(other.id), birch, "the other channel's notes do not change");
    assert.strictEqual(await memory.forgetOut(), 0, 'nothing is owed any more');
    assert.strictEqual(Number((await db.get("SELECT COUNT(*) AS n FROM chat_messages WHERE message LIKE 'maple%'")).n), 2, 'the lines stay');
});

t('back in: the AI reads the channel again from then on', async () => {
    assert.strictEqual((await sw('on')).status, 303);
    for (let i = 0; i < 3; i++) await memory.tick();
    assert.ok(/maple (syrup|leaf)/.test(JSON.stringify(await memory.read(viewer.id, { channelId: owner.id }))), 'the notes read it again');
    await chatAi._refreshChannel({ channel_id: owner.id, max_id: await db.getMaxChatMessageId() });
    assert.ok(/maple/.test((await insight(null)).body.overview.text), 'a new summary, public again');
});

t('out while the AI writes the notes of all channels: the late answer is not kept, in any period', async () => {
    const back = await sw('on'); assert.match(back.headers.get('location') || '', /done=/);
    const late = h.addUser('ailate', { subject: `usr_${'F'.repeat(26)}` }); h.consent.allowed.add(late.subject_id); await h.ctx.sync();
    const line = (stream, channelUser, text, at) => db.get(`INSERT INTO chat_messages (stream_id, user_id, username, message, message_type, is_global, is_deleted, is_filtered, subject_id, timestamp, channel_user_id)
        VALUES (?, ?, ?, ?, 'chat', 0, 0, 0, ?, ?, ?) RETURNING id`, [stream, late.id, late.username, text, late.subject_id, at, channelUser]);
    await line(streamA, owner.id, 'maple candy', yesterday(3)); await line(streamB, other.id, 'birch beer', yesterday(4));
    await db.run('DELETE FROM person_chat_memory_spend');
    let pressed = 0;
    aiClient._setClient({ runs: { create: async (workflow, input) => {
        if (!pressed && /maple/.test(input.sources_text || '') && /birch/.test(input.sources_text || '')) { pressed++; await sw('off'); while (await memory.forgetOut()) { /* until nothing is owed */ } }
        return { run: { status: 'succeeded', output: { summary: `Talked of ${words(input.sources_text)}`, topics: [], highlights: [], tone: '', catchphrases: [] } } };
    } } });
    for (let i = 0; i < 4; i++) await memory.tick();
    assert.strictEqual(pressed, 1, 'the channel went out while the AI had both in hand');
    const kept = await db.all('SELECT * FROM person_chat_memory WHERE user_id = ?', [late.id]);
    assert.ok(kept.some((r) => Number(r.channel_user_id) === -1 && /birch beer/.test(r.summary)), 'the notes of all channels hold what is left');
    assert.ok(!/maple/.test(JSON.stringify(kept)), `nothing of the channel comes back: ${JSON.stringify(kept.map((r) => [r.channel_user_id, r.level, r.summary]))}`);
});

t.run(() => h && h.close());
