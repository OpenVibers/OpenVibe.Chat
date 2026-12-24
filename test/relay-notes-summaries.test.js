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
let h, db, chatAi, aiClient, plain, alice, streamer, streamId;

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

t('a claims lookup that fails reads nobody: no summary, the AI not asked', async () => {
    const all = db.all;
    db.all = async (sql, params) => (/relay_name_claims/.test(sql) ? Promise.reject(new Error('down')) : all(sql, params));
    try {
        await line({ user: alice, text: 'alice once more' });
        const r = await run();
        assert.deepStrictEqual([r.global, r.channel, r.sent.length], [false, false, 0]);
    } finally { db.all = all; }
});

t.run(() => h && h.close());
