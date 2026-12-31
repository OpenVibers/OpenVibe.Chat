'use strict';
/**
 * A proven relayed name turned Off leaves what the shared summaries already kept of it: the Global and the channel
 * summary's overview, memory and timeline lose its words (others' stay), also for a name only Unicode-aware lowercasing
 * matches. And a channel where only Off names talk is not counted as busy, so it is not picked before the others on every
 * pass for nothing the AI may read.
 */
const assert = require('assert');
const { boot, suite, sqliteNow } = require('./helpers');

const t = suite('relay-notes-off-clears');
const SITE = 'https://openvibe.chat';
let h, db, chatAi, aiClient, plain, other, alice, streamer, streamId;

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
const save = async (who, path, choice) => assert.match((await go('POST', `/logs/mine/${path}/notes`, { who, form: { notes: choice } })).loc, /done=notes/);

// One line in Global and its twin in the streamer's channel chat.
async function line(o) {
    for (const global of [1, 0]) {
        await db.run(`INSERT INTO chat_messages (stream_id, user_id, username, message, message_type, is_global, channel_user_id, timestamp, subject_id, source_platform)
            VALUES (?, ?, ?, ?, 'chat', ?, ?, ?, ?, ?)`, [global ? null : streamId, o.user ? o.user.id : null, o.username || o.user.username,
            o.text, global, global ? null : o.channel || streamer.id, sqliteNow(), o.user ? o.user.subject_id : null, o.platform || null]);
    }
}

// An AI that writes back every line it was sent: as sentences of the overview and the memory, and as a timeline moment.
async function summarise() {
    aiClient._setClient({ runs: { create: async (workflow, input) => {
        const said = input.messages.map((m) => `${m.author} said ${m.text}.`).join(' ');
        const timeline = input.messages.map((m) => ({ label: m.text, detail: `${m.author} said it`, mins_ago: 0, ...(m.message_id ? { message_id: m.message_id } : {}) }));
        return { run: { status: 'succeeded', output: { recent_overview: said, memory: said, timeline } } };
    } } });
    try {
        await db.run("UPDATE chat_ai_summaries SET updated_at = ? WHERE scope = 'global'", [sqliteNow(-3600e3)]);
        assert.strictEqual(await chatAi._refreshGlobal(), true);
        assert.strictEqual(await chatAi._refreshChannel({ channel_id: streamer.id }), true);
    } finally { aiClient._reset(); }
}

// Everything the two summaries keep, as one text per scope.
async function stored() {
    const out = {};
    for (const [scope, sid] of [['global', 0], ['channel', streamer.id]]) {
        const rows = await db.all('SELECT overview, memory_json, timeline_json FROM chat_ai_summaries WHERE scope = ? AND subject_id = ?', [scope, sid]);
        const events = await db.all('SELECT label, detail FROM chat_timeline_events WHERE scope = ? AND subject_id = ?', [scope, sid]);
        out[scope] = JSON.stringify([rows, events]);
    }
    return out;
}

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1', CHAT_LOGS_MINE: '1', CHAT_AI_ENABLED: '1' } });
    db = require('../server/db/database');
    chatAi = require('../server/ai/chat-ai');
    aiClient = require('../server/ai/client');
    plain = h.addUser('plainperson', { subject: `usr_${'A'.repeat(26)}` });
    other = h.addUser('otherperson', { subject: `usr_${'E'.repeat(26)}` });
    alice = h.addUser('alice', { subject: `usr_${'C'.repeat(26)}` });
    streamer = h.addUser('streamer', { role: 'streamer', subject: `usr_${'D'.repeat(26)}` });
    streamId = h.addStream(streamer.id, h.addChannel(streamer.id));
    await h.ctx.sync();
    await prove('twitch', 'QuietFan', plain);
    await prove('kick', 'ÜberFan', other);
});

t('off: the Global and channel summaries lose the words they already kept of the name, others keep theirs', async () => {
    await line({ user: alice, text: 'alice paints tangerine lighthouses' });
    await line({ username: '[Twitch] QuietFan', platform: 'twitch', text: 'quietfan keeps purple llamas' });
    await line({ username: 'QuietFan', platform: 'twitch', text: 'quietfan untagged walrus banjo' });
    await line({ username: '[Kick] ÜBERFAN', platform: 'kick', text: 'uberfan hums cobalt sonatas' });
    await line({ username: '[Kick] OtherFan', platform: 'kick', text: 'otherfan bakes saffron pretzels' });
    await summarise();
    const before = await stored();
    for (const words of ['purple llamas', 'walrus banjo', 'cobalt sonatas', 'tangerine lighthouses', 'saffron pretzels']) {
        assert.ok(before.global.includes(words) && before.channel.includes(words), `kept before: ${words}`);
    }

    await save(plain, 'twitch/quietfan', 'off');
    await save(other, `kick/${encodeURIComponent('überfan')}`, 'off');
    const after = await stored();
    for (const scope of ['global', 'channel']) {
        for (const words of ['purple llamas', 'walrus banjo', 'cobalt sonatas']) assert.ok(!after[scope].includes(words), `${scope} still holds ${words}: ${after[scope]}`);
        for (const words of ['tangerine lighthouses', 'saffron pretzels']) assert.ok(after[scope].includes(words), `${scope} lost ${words}`);
    }
});

t('a channel where only off names talk is not counted as busy: the other channel is picked first', async () => {
    const QUIET_CH = 990101, BUSY_CH = 990102;
    const say = (channel, o) => db.run(`INSERT INTO chat_messages (user_id, username, message, message_type, is_global, channel_user_id, timestamp, subject_id, source_platform)
        VALUES (?, ?, ?, 'chat', 0, ?, ?, ?, ?)`, [o.user ? o.user.id : null, o.username || o.user.username, o.text, channel, sqliteNow(), o.user ? o.user.subject_id : null, o.platform || null]);
    for (let i = 0; i < 40; i++) await say(QUIET_CH, { username: '[Twitch] QuietFan', platform: 'twitch', text: `quiet only ${i}` });
    for (let i = 0; i < 40; i++) await say(QUIET_CH, { username: 'ÜBERFAN', platform: 'kick', text: `uber only ${i}` });
    for (let i = 0; i < 31; i++) await say(BUSY_CH, { user: alice, text: `alice elsewhere ${i}` });
    const ask = (limit) => db.getChannelsNeedingInsight({ threshold: 30, staleCutoffIso: sqliteNow(-86400e3), sinceTs: sqliteNow(-14 * 86400e3), limit });
    const first = await ask(1);
    assert.deepStrictEqual(first.map((c) => Number(c.channel_id)), [BUSY_CH], JSON.stringify(first));
    assert.ok(!(await ask(500)).some((c) => Number(c.channel_id) === QUIET_CH), 'an off-only channel is not a candidate');

    // Back from off, a line said after the return counts again; those from before still do not.
    await save(plain, 'twitch/quietfan', 'public');
    await new Promise((r) => setTimeout(r, 1100));
    for (let i = 0; i < 30; i++) await say(QUIET_CH, { username: '[Twitch] QuietFan', platform: 'twitch', text: `quiet back ${i}` });
    const back = (await ask(500)).find((c) => Number(c.channel_id) === QUIET_CH);
    assert.ok(back, 'counted again after the return');
    assert.strictEqual(Number(back.new_msgs), 30);
});

t.run(() => h && h.close());
