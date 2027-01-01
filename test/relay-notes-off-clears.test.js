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

t('off while a channel summary is being written: the write does not put back the words the scrub took', async () => {
    const CH = 990103;
    const say = (o, ago) => db.run(`INSERT INTO chat_messages (user_id, username, message, message_type, is_global, channel_user_id, timestamp, subject_id, source_platform)
        VALUES (?, ?, ?, 'chat', 0, ?, ?, ?, ?)`, [o.user ? o.user.id : null, o.username || o.user.username, o.text, CH, sqliteNow(-ago), o.user ? o.user.subject_id : null, o.platform || null]);
    // The name said it an hour ago and the channel memory kept it; since then others filled the window the pass reads.
    await say({ username: '[Twitch] QuietFan', platform: 'twitch', text: 'quietfan breeds violet axolotls' }, 3600e3);
    for (let i = 0; i < 130; i++) await say({ user: alice, text: `alice chats along ${i}` }, 600e3 - i * 1000);
    await db.run(`INSERT INTO chat_ai_summaries (scope, subject_id, "window", overview, memory_json, timeline_json, window_start, last_message_id)
        VALUES ('channel', ?, 'rolling', ?, ?, ?, ?, 0)`, [CH, 'Alice chats.', 'QuietFan said quietfan breeds violet axolotls. Alice chats along.',
        JSON.stringify([{ ts: sqliteNow(-3600e3), label: 'quietfan breeds violet axolotls', detail: 'QuietFan said it' }]), sqliteNow(-7200e3)]);
    const memoryNow = async () => (await db.getChatAiSummary('channel', CH, 'rolling')).memory_json;
    let scrubbed = null;
    // The AI answers after the owner turned the name Off: it repeats the memory it was handed in its overview and a label in a
    // new moment, and learned no memory of its own, so the write would keep the memory it read.
    aiClient._setClient({ runs: { create: async (workflow, input) => {
        await save(plain, 'twitch/quietfan', 'off');
        scrubbed = await memoryNow();
        const timeline = input.recent_labels.map((label) => ({ label, detail: 'seen again', mins_ago: 0 }));
        return { run: { status: 'succeeded', output: { recent_overview: input.prior_memory, memory: '', timeline } } };
    } } });
    try { assert.strictEqual(await chatAi._refreshChannel({ channel_id: CH }), true); } finally { aiClient._reset(); }
    assert.ok(scrubbed !== null && !scrubbed.includes('violet axolotls'), `the Off scrubbed the memory first: ${scrubbed}`);
    const row = await db.getChatAiSummary('channel', CH, 'rolling');
    const events = await db.all("SELECT label FROM chat_timeline_events WHERE scope = 'channel' AND subject_id = ?", [CH]);
    assert.ok(!JSON.stringify([row.overview, row.memory_json, row.timeline_json, events]).includes('violet axolotls'), `the write put the words back: ${JSON.stringify([row, events])}`);
    assert.match(row.memory_json, /Alice chats along/, `the others' words are kept: ${JSON.stringify(row)} / ${scrubbed}`);
});

t('a name turned off before this release leaves the channel summary once, at the boot catch-up', async () => {
    const CH = 990104, relayNotes = require('../server/ai/relay-notes');
    const say = (o) => db.run(`INSERT INTO chat_messages (user_id, username, message, message_type, is_global, channel_user_id, timestamp, subject_id, source_platform)
        VALUES (?, ?, ?, 'chat', 0, ?, ?, ?, ?)`, [o.user ? o.user.id : null, o.username || o.user.username, o.text, CH, sqliteNow(-3600e3), o.user ? o.user.subject_id : null, o.platform || null]);
    await say({ username: '[Twitch] QuietFan', platform: 'twitch', text: 'quietfan collects amber zeppelins' });
    await say({ user: alice, text: 'alice grows emerald cacti' });
    await db.run(`INSERT INTO chat_ai_summaries (scope, subject_id, "window", overview, memory_json, timeline_json, window_start, last_message_id)
        VALUES ('channel', ?, 'rolling', ?, ?, '[]', ?, 0)`, [CH, 'QuietFan said quietfan collects amber zeppelins. Alice grows emerald cacti.',
        'QuietFan said quietfan collects amber zeppelins. Alice grows emerald cacti.', sqliteNow(-7200e3)]);
    // QuietFan is off and was scrubbed by the last test; the release before this one saved its Off without the mark (and
    // without the scrub, so the channel summary above still keeps its words). ÜberFan's Off was saved here and is done.
    await db.run("UPDATE relay_name_claims SET shared_forgotten_since = NULL WHERE platform = 'twitch' AND name_key = 'quietfan'");
    const row = () => db.getChatAiSummary('channel', CH, 'rolling');
    assert.strictEqual(await relayNotes.catchUp(), 1, 'only the name whose Off was never taken out');
    const after = await row();
    assert.ok(!JSON.stringify([after.overview, after.memory_json]).includes('amber zeppelins'), JSON.stringify(after));
    assert.ok(after.memory_json.includes('emerald cacti') && after.overview.includes('emerald cacti'), 'others keep their words');
    assert.strictEqual(await relayNotes.catchUp(), 0, 'once');

    // Turned public and Off again by a release without the mark: notes_since moved, so it is done again.
    await db.run("UPDATE relay_name_claims SET notes_since = '2026-12-31 00:00:00.000001' WHERE platform = 'twitch' AND name_key = 'quietfan'");
    await db.run(`UPDATE chat_ai_summaries SET memory_json = 'QuietFan said quietfan collects amber zeppelins.' WHERE scope = 'channel' AND subject_id = ?`, [CH]);
    assert.strictEqual(await relayNotes.catchUp(), 1);
    assert.ok(!(await row()).memory_json.includes('amber zeppelins'));
    // A name turned back on meanwhile is left alone.
    await save(plain, 'twitch/quietfan', 'public');
    await db.run("UPDATE relay_name_claims SET shared_forgotten_since = NULL WHERE platform = 'twitch' AND name_key = 'quietfan'");
    assert.strictEqual(await relayNotes.catchUp(), 0);
});

// Off while the channel summary is being written, when the name's moment and Alice's share a detail: the write drops the
// name's moment and its echo, and keeps Alice's moment and hers.
t('off while a channel summary is being written: a moment sharing a detail with the name\'s stays', async () => {
    let ch = 990110;
    async function run({ off, detail, echo }) {
        const CH = ch++;
        const say = (o, ago) => db.run(`INSERT INTO chat_messages (user_id, username, message, message_type, is_global, channel_user_id, timestamp, subject_id, source_platform)
            VALUES (?, ?, ?, 'chat', 0, ?, ?, ?, ?)`, [o.user ? o.user.id : null, o.username || o.user.username, o.text, CH, sqliteNow(-ago), o.user ? o.user.subject_id : null, o.platform || null]);
        await say({ username: '[Twitch] QuietFan', platform: 'twitch', text: 'quietfan juggles crimson marmots' }, 3600e3);
        for (let i = 0; i < 30; i++) await say({ user: alice, text: `alice chats along ${i}` }, 600e3 - i * 1000);
        await db.run(`INSERT INTO chat_ai_summaries (scope, subject_id, "window", overview, memory_json, timeline_json, window_start, last_message_id)
            VALUES ('channel', ?, 'rolling', 'Alice chats.', 'Alice chats along.', ?, ?, 0)`, [CH, JSON.stringify([
            { ts: sqliteNow(-3600e3), label: 'quietfan juggles crimson marmots', detail: 'During the show' },
            { ts: sqliteNow(-3000e3), label: 'Alice paints lighthouses', detail: detail }]), sqliteNow(-7200e3)]);
        aiClient._setClient({ runs: { create: async (workflow, input) => {
            if (off) await save(plain, 'twitch/quietfan', 'off');
            const timeline = echo ? input.recent_labels.map((label) => ({ label, detail: 'During the show', mins_ago: 0 })) : [];
            return { run: { status: 'succeeded', output: { recent_overview: 'Alice chats.', memory: 'Alice chats along.', timeline } } };
        } } });
        try { assert.strictEqual(await chatAi._refreshChannel({ channel_id: CH }), true); } finally { aiClient._reset(); }
        if (off) await save(plain, 'twitch/quietfan', 'public');
        const row = await db.getChatAiSummary('channel', CH, 'rolling');
        const events = await db.all("SELECT label FROM chat_timeline_events WHERE scope = 'channel' AND subject_id = ?", [CH]);
        return { labels: JSON.parse(row.timeline_json).map((e) => e.label), events: events.map((e) => e.label) };
    }
    const MARMOT = 'quietfan juggles crimson marmots', ALICE = 'Alice paints lighthouses';
    // The reviewer's case: the AI answers no moment of its own.
    assert.deepStrictEqual((await run({ off: true, detail: 'During the show' })).labels, [ALICE], 'shared detail: Alice alone');
    assert.deepStrictEqual((await run({ off: true, detail: 'Later on' })).labels, [ALICE], 'distinct detail: Alice alone');
    assert.deepStrictEqual((await run({ off: false, detail: 'During the show' })).labels, [MARMOT, ALICE], 'no Off: both');
    // The AI echoes both moments with the shared detail: the name's echo goes, Alice's is kept.
    const echoed = await run({ off: true, detail: 'During the show', echo: true });
    assert.deepStrictEqual(echoed.labels, [ALICE, ALICE], JSON.stringify(echoed));
    assert.deepStrictEqual(echoed.events, [ALICE], JSON.stringify(echoed));
});

t.run(() => h && h.close());
