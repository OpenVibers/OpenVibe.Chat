'use strict';
/**
 * A relayed name whose proven owner set its AI notes to off (/logs/mine) is left out of the shared summaries, Global and a
 * Live channel's, the way a person who turned AI off is: the AI is never sent its lines. Back from off, its lines from before
 * stay out. Turned off while the AI writes: that write is dropped. A claims lookup that fails reads nobody. A name nobody
 * proved, and a code still waiting, are read as before.
 */
const assert = require('assert');
const { boot, suite, sqliteNow } = require('./helpers');

const t = suite('relay-notes-summaries');
const SITE = 'https://openvibe.chat';
let h, db, chatAi, aiClient, plain, alice, bob, streamer, streamId;

const go = async (method, p, { who = null, form = null } = {}) => {
    const r = await fetch(`${h.base}${p}`, { method, redirect: 'manual', body: form ? new URLSearchParams(form).toString() : undefined,
        headers: { accept: 'text/html', ...(method === 'POST' ? { origin: SITE } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
            ...(who ? { authorization: `Bearer ${who.token}`, cookie: `ov_token=${who.token}` } : {}) } });
    return { status: r.status, loc: r.headers.get('location') || '', text: await r.text() };
};
const relayLog = (username, message, platform) => h.http('POST', '/internal/chat/moderation', {
    token: h.serviceToken(['chat.moderation.write']),
    body: { key: `log:${Math.random()}`, action: 'relay-log', platform, channel: '9747', channel_name: 'Desk Stream', username, message } });
async function prove(platform, name, who) {
    const r = await go('POST', '/logs/mine', { who, form: { name, platform } });
    const code = (/ov-claim-[A-Z2-9]{4}/.exec(r.text) || [])[0];
    assert.ok(code, r.text);
    await relayLog(name, `mine ${code}`, platform);
}
const save = async (choice) => assert.match((await go('POST', '/logs/mine/twitch/quietfan/notes', { who: plain, form: { notes: choice } })).loc, /done=notes/);

// One line in Global and its twin in the streamer's channel chat. A relayed line has no user, a source platform and the tag.
async function line(o) {
    for (const global of [1, 0]) {
        await db.run(`INSERT INTO chat_messages (stream_id, user_id, username, message, message_type, is_global, channel_user_id, timestamp, subject_id, source_platform)
            VALUES (?, ?, ?, ?, 'chat', ?, ?, ?, ?, ?)`, [global ? null : streamId, o.user ? o.user.id : null, o.username || o.user.username,
            `${o.text}${global ? '' : ' (channel)'}`, global, global ? null : streamer.id, o.ts || sqliteNow(), o.user ? o.user.subject_id : null,
            o.platform === undefined ? null : o.platform]);
    }
}

// What the AI is sent by the Global and the channel summary, and whether each one was written.
async function run({ during = null, only = null } = {}) {
    const sent = [];
    aiClient._setClient({ runs: { create: async (workflow, input) => {
        sent.push(input.messages.map((m) => m.text));
        if (during) await during();
        return { run: { status: 'succeeded', output: { recent_overview: `summary ${sent.length}`, memory: '', timeline: [] } } };
    } } });
    try {
        await db.run("UPDATE chat_ai_summaries SET updated_at = ? WHERE scope = 'global'", [sqliteNow(-3600e3)]);
        const global = only === 'channel' ? null : await chatAi._refreshGlobal();
        const channel = only === 'global' ? null : await chatAi._refreshChannel({ channel_id: streamer.id });
        return { global, channel, sent: sent.map((s) => s.join('\n')) };
    } finally { aiClient._reset(); }
}

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1', CHAT_LOGS_MINE: '1', CHAT_AI_ENABLED: '1' } });
    db = require('../server/db/database');
    chatAi = require('../server/ai/chat-ai');
    aiClient = require('../server/ai/client');
    plain = h.addUser('plainperson', { subject: `usr_${'A'.repeat(26)}` });
    alice = h.addUser('alice', { subject: `usr_${'C'.repeat(26)}` });
    bob = h.addUser('bob', { subject: `usr_${'B'.repeat(26)}` });
    streamer = h.addUser('streamer', { role: 'streamer', subject: `usr_${'D'.repeat(26)}` });
    streamId = h.addStream(streamer.id, h.addChannel(streamer.id));
    await h.ctx.sync();
    await prove('twitch', 'QuietFan', plain);
    await go('POST', '/logs/mine', { form: { name: 'WaitFan', platform: 'kick' } });   // a code nobody posted
    await line({ user: alice, text: 'alice talks' });
    await line({ username: '[Twitch] QuietFan', platform: 'twitch', text: 'quiet public line' });
    await line({ username: '[Kick] WaitFan', platform: 'kick', text: 'waiting line' });
    await line({ username: '[Kick] OtherFan', platform: 'kick', text: 'other line' });
});

t('public (the default): the proven name is read like everyone else', async () => {
    const r = await run();
    assert.ok(r.global && r.channel, 'both written');
    for (const s of r.sent) assert.ok(s.includes('quiet public line') && s.includes('alice talks') && s.includes('other line'), s);
});

t('off: Global and the channel summary are never sent its lines; others, a waiting code and an untagged copy stay as before', async () => {
    await save('off');
    await line({ username: '[Twitch] QuietFan', platform: 'twitch', text: 'quiet off line' });
    await line({ username: '[Twitch] QuietFan', text: 'quiet tag only' });          // an older row with only the tag
    await line({ username: 'QuietFan', platform: 'twitch', text: 'quiet untagged' }); // the platform without the tag
    await line({ username: 'QuietFan', text: 'a guest named so' });                  // no platform at all: not this name
    const r = await run();
    assert.ok(r.global && r.channel);
    assert.strictEqual(r.sent.length, 2);
    for (const s of r.sent) {
        assert.ok(!/quiet (public|off) line|quiet tag only|quiet untagged/.test(s), s);
        assert.ok(s.includes('alice talks') && s.includes('other line') && s.includes('waiting line') && s.includes('a guest named so'), s);
    }
    const stored = await db.getChatAiSummary('global', 0, 'global');
    assert.strictEqual(Number(stored.people), 4, 'alice, two relayed names and the guest');
    const onlyRelayed = await require('../server/net/consent').roomRows([{ user_id: null, source_platform: 'twitch', username: '[Twitch] QuietFan', message: 'x', timestamp: sqliteNow() }]);
    assert.deepStrictEqual(onlyRelayed, [], 'a window with no signed-in person in it is filtered too');
});

t('back from off: what it said before stays out, what it says after is read', async () => {
    await line({ username: '[Twitch] QuietFan', platform: 'twitch', text: 'quiet late line', ts: sqliteNow(-2000) });
    await save('public');
    await line({ username: '[Twitch] QuietFan', platform: 'twitch', text: 'quiet new line', ts: sqliteNow(2000) });
    const r = await run();
    for (const s of r.sent) {
        assert.ok(s.includes('quiet new line'), s);
        assert.ok(!/quiet (public|off|late) line/.test(s), s);
    }
});

t('turned off while the AI writes: that summary is not kept, and the next pass reads without it', async () => {
    for (const [only, scope, window] of [['global', 'global', 'global'], ['channel', 'channel', 'rolling']]) {
        await save('public');
        const said = `quiet racing ${only}`;
        await line({ username: '[Twitch] QuietFan', platform: 'twitch', text: said, ts: sqliteNow(4000) });
        const before = await db.getChatAiSummary(scope, scope === 'global' ? 0 : streamer.id, window);
        const r = await run({ only, during: () => save('off') });
        assert.ok(r.sent[0].includes(said), 'read while it was public');
        assert.strictEqual(r[only], false, `${only}: nothing written`);
        const after = await db.getChatAiSummary(scope, scope === 'global' ? 0 : streamer.id, window);
        assert.deepStrictEqual([after.overview, after.last_message_id], [before.overview, before.last_message_id]);
        const again = await run({ only });
        assert.strictEqual(again[only], true);
        assert.ok(!again.sent[0].includes(said) && again.sent[0].includes('alice talks'), again.sent[0]);
    }
});

// The Global overview is shown only while every line it was written from may still be read (getVerifiedGlobalSummary). A
// relayed copy may carry its platform only in source_platform, and a name back from off is read by each line's time: the
// check needs both, or an off name's overview stays up (and a line said after the return would hide it).
t('the Global overview stays up for a line said after the return, and goes when the name is turned off', async () => {
    await save('off');
    await save('public');
    await line({ username: 'QuietFan', platform: 'twitch', text: 'quiet verified line', ts: sqliteNow(8000) });
    const r = await run({ only: 'global' });
    assert.strictEqual(r.global, true);
    assert.ok(r.sent[0].includes('quiet verified line'), r.sent[0]);
    const stored = await db.getChatAiSummary('global', 0, 'global');
    assert.ok(JSON.parse(stored.global_sources_json).length > 0);
    const shown = await chatAi.getVerifiedGlobalSummary();
    assert.ok(/^summary/.test(shown.overview), 'a line said after the return is read by its time');
    const consent = require('../server/net/consent');
    const { id } = await db.get("SELECT id FROM chat_messages WHERE message = 'quiet verified line' AND is_global = 1");
    const source = async () => consent.roomRows(await db.getPublicGlobalTimelineSources([Number(id)]));
    assert.strictEqual((await source()).length, 1);
    await save('off');
    assert.deepStrictEqual(await source(), [], 'an untagged copy is known by its source_platform');
    const hidden = await chatAi.getVerifiedGlobalSummary();
    assert.deepStrictEqual([hidden.overview, hidden.topics_json, Number(hidden.people)], ['', '[]', 0], 'notes off: the overview it fed is not shown');
    await save('public');
});

t('a claims lookup that fails reads nobody: no summary, the AI not asked', async () => {
    const all = db.all;
    db.all = async (sql, params) => (/relay_name_claims/.test(sql) ? Promise.reject(new Error('down')) : all(sql, params));
    try {
        await line({ user: alice, text: 'alice once more' });
        const r = await run();
        assert.deepStrictEqual([r.global, r.channel, r.sent.length], [false, false, 0]);
    } finally { db.all = all; }
});

// A pass summarises one channel (and one room), the one with the most new lines first. A window whose every line is left out
// must not stay first forever: the AI is not asked, the window counts as read, and the next one gets its turn.
const stub = (sent) => aiClient._setClient({ runs: { create: async (workflow, input) => {
    sent.push(input.messages.map((m) => m.text).join('\n'));
    return { run: { status: 'succeeded', output: { recent_overview: `summary ${sent.length}`, memory: '', timeline: [] } } };
} } });
const QUIET_CH = 990001, OTHER_CH = 990002;
async function channelLine(channelUserId, o) {
    return (await db.run(`INSERT INTO chat_messages (user_id, username, message, message_type, is_global, channel_user_id, timestamp, subject_id, source_platform)
        VALUES (?, ?, ?, 'chat', 0, ?, ?, ?, ?)`, [o.user ? o.user.id : null, o.username || o.user.username, o.text, channelUserId, sqliteNow(),
        o.user ? o.user.subject_id : null, o.platform || null])).lastInsertRowid;
}

t('a channel whose lines are all an off name: not picked, not sent, counted as read, and the next channel is summarised', async () => {
    await save('off');
    let last = 0;
    for (let i = 0; i < 40; i++) last = await channelLine(QUIET_CH, { username: '[Twitch] QuietFan', platform: 'twitch', text: `quiet only ${i}` });
    for (let i = 0; i < 31; i++) await channelLine(OTHER_CH, { user: alice, text: `alice elsewhere ${i}` });
    const sent = [];
    stub(sent);
    try {
        await chatAi._channelPass();
        const other = await db.getChatAiSummary('channel', OTHER_CH, 'rolling');
        assert.ok(other && /^summary/.test(other.overview), 'the next channel had its turn on the first pass');
        assert.strictEqual(await db.getChatAiSummary('channel', QUIET_CH, 'rolling'), null, 'the off-only channel was not picked');
        // Read anyway (the discovery's name rule is only close for a rare spelling): nothing is sent, the window counts as read.
        assert.strictEqual(await chatAi._refreshChannel({ channel_id: QUIET_CH, max_id: last }), false);
    } finally { aiClient._reset(); }
    assert.ok(!sent.some((s) => s.includes('quiet only')), 'its lines never went to the AI');
    const quiet = await db.getChatAiSummary('channel', QUIET_CH, 'rolling');
    assert.deepStrictEqual([Number(quiet.last_message_id), quiet.overview, Number(quiet.people)], [Number(last), '', 0], 'read, nothing written');
});

t('a lookup that fails while a channel is all an off name: nothing sent and the window is not counted as read', async () => {
    const before = Number((await db.getChatAiSummary('channel', QUIET_CH, 'rolling')).last_message_id);
    const last = await channelLine(QUIET_CH, { username: '[Twitch] QuietFan', platform: 'twitch', text: 'quiet only again' });
    const all = db.all, sent = [];
    db.all = async (sql, params) => (/relay_name_claims/.test(sql) ? Promise.reject(new Error('down')) : all(sql, params));
    stub(sent);
    try {
        assert.strictEqual(await chatAi._refreshChannel({ channel_id: QUIET_CH, max_id: last }), false);
    } finally { db.all = all; aiClient._reset(); }
    assert.deepStrictEqual([sent.length, Number((await db.getChatAiSummary('channel', QUIET_CH, 'rolling')).last_message_id)], [0, before]);
});

t('a room whose lines are all a person who turned AI off: the next room is summarised', async () => {
    const rooms = require('../server/rooms/rooms');
    const quiet = await rooms.create(streamer, { name: 'Quiet Room', slug: 'quiet-room', visibility: 'public' });
    const other = await rooms.create(streamer, { name: 'Other Room', slug: 'other-room', visibility: 'public' });
    await db.run('INSERT INTO person_chat_memory_settings (user_id, opted_out) VALUES (?, 1)', [bob.id]);
    const say = async (room, user, text) => (await db.run('INSERT INTO room_messages (room_id, user_id, subject_id, message, created_at) VALUES (?, ?, ?, ?, ?)',
        [room.id, user.id, user.subject_id, text, sqliteNow()])).lastInsertRowid;
    let last = 0;
    for (let i = 0; i < 30; i++) last = await say(quiet, bob, `bob only ${i}`);
    for (let i = 0; i < 21; i++) await say(other, alice, `alice room ${i}`);
    const sent = [];
    stub(sent);
    try { await chatAi._roomPass(); await chatAi._roomPass(); } finally { aiClient._reset(); }
    assert.ok(!sent.some((s) => s.includes('bob only')));
    assert.ok(/^summary/.test(((await db.getChatAiSummary('room', other.id, 'rolling')) || {}).overview || ''), 'the next room had its turn');
    assert.strictEqual(Number((await db.getChatAiSummary('room', quiet.id, 'rolling')).last_message_id), Number(last));
});

t.run(() => h && h.close());
