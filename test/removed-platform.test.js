'use strict';
/**
 * A platform whose support was removed (server/db/frozen-rs.js) is out of every list, page and answer:
 *  - a line, a relayed sound or a relay action an older Live still sends is taken and dropped, with no error;
 *  - its old log addresses, its filter and a moved line's own page answer 410 with a plain page that names nothing;
 *  - the pages and the API Chat serves never name it, while Kick and Twitch keep theirs.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite, sqliteNow } = require('./helpers');

const t = suite('removed-platform');
const SITE = 'https://openvibe.chat';
const NAMED = /robot\s*streamer|\[rs\]|["'/=]rs["'/&]|[?&]platform=rs\b|>RS</i;
let h, db, streamId, viewer, kickLine, goneChat, goneLog;

const CAPS = { messages: 'chat.message.send', events: 'chat.event.publish', moderation: 'chat.moderation.write' };
let n = 0;
const post = (family, body) => h.http('POST', `/internal/chat/${family}`, { body: { key: `removed:${++n}`, ...body }, token: h.serviceToken([CAPS[family]]) });
const get = async (path, headers = {}) => {
    const r = await fetch(`${h.base}${path}`, { headers, redirect: 'manual' });
    return { status: r.status, text: await r.text() };
};
const count = async (sql, params = []) => Number((await db.get(sql, params)).n);

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1', CHAT_LOGS_MINE_ROOMS: '1' } });
    db = require('../server/db/database');
    const streamer = h.addUser('removed-streamer', { role: 'streamer' });
    viewer = h.addUser('removedviewer', { subject: ids.newId('user') });
    streamId = h.addStream(streamer.id, h.addChannel(streamer.id));
    await h.ctx.sync();
    await h.ctx.upsertUser(h.live.users.get(viewer.id));
});

t('an older Live still sending its lines, sounds and relay actions: each is taken, kept nowhere, with no error', async () => {
    for (const body of [
        { stream_id: streamId, username: '[RS] Walker', message: 'gonebridge one', source_platform: 'rs', mirror: true, tts: { voice: 'en' } },
        { stream_id: streamId, username: 'Walker', message: 'gonebridge two', source_platform: 'robotstreamer' },
        { stream_id: streamId, username: '[RS] Walker', message: 'gonebridge three' },
    ]) {
        const r = await post('messages', body);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual(r.body, { ok: true, suppressed: true });
    }
    assert.strictEqual(await count("SELECT COUNT(*) AS n FROM chat_messages WHERE message LIKE 'gonebridge%'"), 0);
    const kept = await post('messages', { username: '[Kick] Runner', message: 'kickorchid stays', source_platform: 'kick' });
    assert.strictEqual(kept.status, 200);
    kickLine = kept.body.id;
    assert.ok(Number.isInteger(kickLine), 'a Kick line is saved as before');

    for (const platform of ['rs', 'robotstreamer']) {
        const log = await post('moderation', { action: 'relay-log', platform, channel: '9747', channel_name: 'Desktop', username: 'Walker', message: 'gonelog', stream_id: streamId });
        assert.strictEqual(log.status, 200);
        assert.strictEqual(log.body.changes, 0);
        assert.strictEqual((await post('moderation', { action: 'relay-record', platform, username: 'Walker' })).status, 200);
        assert.strictEqual((await post('moderation', { action: 'relay-hide', platform, external_username: 'Walker', channel_id: 1 })).body.changes, 0);
    }
    assert.strictEqual(await count("SELECT COUNT(*) AS n FROM relay_log WHERE message = 'gonelog'"), 0);
    assert.strictEqual(await count("SELECT COUNT(*) AS n FROM relay_users WHERE username = 'walker'"), 0);
    assert.strictEqual(await count("SELECT COUNT(*) AS n FROM hidden_relay_users WHERE external_username = 'Walker'"), 0);
    const kickLog = await post('moderation', { action: 'relay-log', platform: 'kick', channel: 'runs', channel_name: 'Runs', username: 'Runner', message: 'kickorchid logged' });
    assert.strictEqual(kickLog.body.changes, 1, 'a Kick log line is kept as before');

    const sound = await post('events', { target: { kind: 'stream', id: streamId }, frame: { type: 'channel-sound', streamId, command: 'honk', args: [], relay: { sourcePlatform: 'rs', username: '[RS] Walker' } } });
    assert.strictEqual(sound.status, 200);
    assert.strictEqual(sound.body.suppressed, true);
});

t('a hidden person of it, from before the freeze: their lines are in no read until the mover takes them', async () => {
    // Saved before the removal, not moved yet: the platform has no id now (platforms.js canon() is ''), so the hidden name
    // below matched nothing and the lines read as OpenVibe's own, in the anonymous log, the histories and Live's reads.
    const at = sqliteNow(-5 * 60e3), streamer = h.live.streams.get(streamId).user_id;
    const add = async (username, message, platform, scoped) => Number((await db.get(`INSERT INTO chat_messages (stream_id, user_id, username, message, message_type,
        is_global, channel_user_id, timestamp, source_platform) VALUES (?, NULL, ?, ?, 'chat', ?, ?, ?, ?) RETURNING id`,
    [scoped ? streamId : null, username, message, scoped ? 0 : 1, scoped ? streamer : null, at, platform])).id);
    const hidden = [
        await add('[RS] Hider', 'prefreeze global source', 'rs', false),
        await add('Hider', 'prefreeze global long name', 'RobotStreamer', false),
        await add('[RS] Hider', 'prefreeze global label', null, false),
        await add('[RS]Hider', 'prefreeze global label no space', null, false),
        await add('rs:Hider', 'prefreeze global colon', null, false),
        await add('[RS] Hider', 'prefreeze stream source', 'rs', true),
        await add('[RS]Hider', 'prefreeze stream label', null, true),
    ];
    const shown = [await add('[Kick] Shower', 'prefreeze global kick', 'kick', false), await add('[Kick] Shower', 'prefreeze stream kick', 'kick', true)];
    await db.run("INSERT INTO hidden_relay_users (channel_id, platform, external_username, action) VALUES (NULL, 'rs', 'Hider', 'ban')");
    const texts = (rows) => rows.map((m) => m.message).filter((m) => /^prefreeze/.test(m)).sort();
    const expect = (got, where, kept) => assert.deepStrictEqual(texts(got), kept.sort(), where);

    for (const id of hidden.slice(0, 5)) assert.strictEqual((await get(`/logs/m/c${id}`)).status, 404, `log page of line ${id}`);
    assert.strictEqual((await get(`/logs/m/c${shown[0]}`)).status, 200, 'the Kick line keeps its page');
    const api = await h.http('GET', '/api/v1/archive/messages?scope=global&limit=100');
    assert.strictEqual(api.status, 200, api.text);
    assert.deepStrictEqual(JSON.stringify(api.body).match(/prefreeze[^"]*/g), ['prefreeze global kick'], 'the public API');

    const stream = await h.http('GET', `/api/chat/${streamId}/history`, { token: viewer.token });
    assert.strictEqual(stream.status, 200, stream.text);
    expect(stream.body.messages, 'the stream history', ['prefreeze stream kick']);
    const global = await h.http('GET', '/api/chat/global/history?limit=100');
    assert.strictEqual(global.status, 200, global.text);
    expect(global.body.messages, 'the Global history', ['prefreeze global kick', 'prefreeze stream kick']);

    const reads = h.serviceToken(['chat.messages.read']);
    const live = await h.http('GET', `/internal/chat/messages?stream_id=${streamId}&limit=100`, { token: reads });
    assert.strictEqual(live.status, 200, live.text);
    expect(live.body.messages, "Live's read of the stream", ['prefreeze stream kick']);
    for (const id of hidden) {
        const one = await h.http('GET', `/internal/chat/messages?id=${id}`, { token: reads });
        assert.deepStrictEqual(one.body.messages, [], `Live's read of line ${id}`);
    }
    assert.strictEqual((await h.http('GET', `/internal/chat/messages?id=${shown[0]}`, { token: reads })).body.messages.length, 1);
});

t('an unhide by row id of its hidden name, with no platform sent, changes nothing; another platform\'s still goes', async () => {
    const rs = Number((await db.get("INSERT INTO hidden_relay_users (channel_id, platform, external_username) VALUES (1, 'robotstreamer', 'Unhider') RETURNING id")).id);
    const kick = Number((await db.get("INSERT INTO hidden_relay_users (channel_id, platform, external_username) VALUES (1, 'kick', 'Unhider') RETURNING id")).id);
    for (const body of [{ id: rs }, { id: rs, platform: 'kick', external_username: 'Unhider', channel_id: 1 }]) {
        const r = await post('moderation', { action: 'relay-unhide', ...body });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.changes, 0, JSON.stringify(body));
    }
    assert.strictEqual(await count('SELECT COUNT(*) AS n FROM hidden_relay_users WHERE id = ?', [rs]), 1, 'left for the mover');
    assert.strictEqual((await post('moderation', { action: 'relay-unhide', id: kick })).body.changes, 1);
    assert.strictEqual(await count('SELECT COUNT(*) AS n FROM hidden_relay_users WHERE id = ?', [kick]), 0);
});

t('its old addresses, its filter and a moved line answer 410 with a plain page that names nothing', async () => {
    const at = sqliteNow(-10 * 60e3);
    goneChat = Number((await db.get(`INSERT INTO chat_messages (user_id, username, message, message_type, is_global, timestamp, source_platform)
        VALUES (NULL, '[RS] Walker', 'goneorchid chat', 'chat', 1, ?, 'rs') RETURNING id`, [at])).id);
    goneLog = Number((await db.get(`INSERT INTO relay_log (platform, external_channel, username, username_key, message, sent_at)
        VALUES ('rs', '9747', 'Walker', 'walker', 'goneorchid log', ?) RETURNING id`, [at])).id);
    await require('../server/db/frozen-rs').run(db, { now: () => Date.now() + 120e3 });
    const day = at.slice(0, 10);
    for (const path of [
        '/logs?platform=rs', '/logs?platform=RobotStreamer', '/logs/rs', `/logs/rs/${day}`, `/logs/relay/rs/${day}`,
        `/logs/relay/robotstreamer/9747/${day}`, '/logs/days/relay/rs', '/logs/search?q=goneorchid&platform=rs',
        '/logs/u/Walker?platform=rs', '/logs/mine/rs/walker', '/logs/mine/room/rs/9747', `/logs/m/c${goneChat}`, `/logs/m/l${goneLog}`,
    ]) {
        const r = await get(path);
        assert.strictEqual(r.status, 410, path);
        assert.ok(r.text.includes('Oops, this part of the log is gone'), path);
        assert.doesNotMatch(r.text, NAMED, path);
        assert.doesNotMatch(r.text, /walker|goneorchid/i, `${path} says nothing of the line`);
    }
    assert.strictEqual((await get(`/logs/m/c${kickLine}`)).status, 200, 'a Kick line keeps its page');
    assert.strictEqual((await get('/logs?platform=kick')).status, 200);
    assert.strictEqual((await get('/logs/m/c999999')).status, 404, 'a line that never was stays not found');
});

t('the pages and the API Chat serves never name it; Kick and Twitch keep their place', async () => {
    // A platform is offered in the log's filters and in speech once the log has a line of it (server/chat/platforms.js).
    for (const platform of ['kick', 'twitch', 'youtube']) {
        const r = await post('moderation', { action: 'relay-log', platform, channel: 'stays', username: 'Runner', message: `${platform} line stays`, stream_id: streamId });
        assert.strictEqual(r.body.changes, 1);
    }
    require('../server/chat/platforms').seen.reset();   // the list of platforms with a line is kept a minute
    const signedIn = { cookie: `ov_token=${viewer.token}` };
    const day = new Date().toISOString().slice(0, 10);
    const pages = [
        ['/logs'], ['/logs/search?q=orchid'], ['/logs/mine'], ['/logs/mine?kind=room'], [`/logs/relay/kick/${day}`], ['/logs/u/Runner?platform=kick'],
        ['/logs/suggest?q=orchid'], ['/logs/sitemap.xml'], ['/api/v1/archive/status'], ['/api/v1/archive/search?q=orchid'],
        ['/api/v1/archive/messages?scope=relay&platform=kick'], ['/api/v1/archive/people/Runner'], [`/logs/m/c${kickLine}`],
        ['/'], ['/settings', signedIn], ['/web/chat.js'], ['/web/relay-platforms.js'], ['/web/chat.css'], ['/web/chat-shell.js'],
    ];
    for (const [path, headers] of pages) {
        const r = await get(path, headers);
        assert.ok(r.status < 400, `${path}: ${r.status}`);
        assert.doesNotMatch(r.text, NAMED, path);
    }
    const start = (await get('/logs')).text;
    assert.ok(start.includes('>Kick<') && start.includes('>Twitch<') && start.includes('>YouTube<'), 'the other platforms keep their chips');
    const mine = (await get('/logs/mine')).text;
    assert.ok(/value="kick" checked/.test(mine), 'Kick is the first place a name can be proven');
    const settings = (await get('/settings', signedIn)).text;
    assert.ok(settings.includes('name="tts_src_kick"') && settings.includes('name="tts_src_twitch"'), 'speech keeps the other sources');
    const list = (await get('/web/relay-platforms.js')).text;
    assert.ok(list.includes("p('kick', 'Kick'") && list.includes("p('twitch', 'Twitch'"), 'the browser reads the one list');
});
