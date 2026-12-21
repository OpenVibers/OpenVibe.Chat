'use strict';
/**
 * Live's internal read API over Chat's tables (server/chat/internal-reads.js, plan T3 J4b N1–N5):
 * one capability per route, each answer valid against its openvibe-contracts schema, and
 * first_chat on the message ingress's answer.
 */

const assert = require('assert');
const { ids: subjectIds, validate, catalog } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('chat-internal-reads');
let h, streamer, viewer, other, host, restUser, channelId, streamId, otherStreamId, hostChannelId, hostStreamId;
const T = Date.UTC(2026, 0, 1, 12, 0, 0);
const at = (ms) => new Date(T + ms).toISOString().slice(0, 19).replace('T', ' ');
const ids = {};

// The read contracts arrive with openvibe-contracts 0.95.0. Until the pin reaches it, an older
// package cannot validate them: the run says so instead of failing (the shapes are asserted anyway).
const unknownContracts = new Set();
const sendResultHasFirstChat = (() => {
    const [major, minor] = catalog.find((c) => c.id === 'chat.send-result').version.split('.').map(Number);
    return major > 1 || minor >= 2;
})();
function check(ref, body) {
    let r;
    try { r = validate(ref, body); } catch (err) {
        if (!/unknown contract|is v\d/.test(err.message)) throw err;
        unknownContracts.add(ref);
        return body;
    }
    assert.ok(r.valid, `${ref} invalid: ${JSON.stringify(r.errors)} (${JSON.stringify(body)})`);
    return body;
}
const token = (cap) => h.serviceToken([cap]);
async function read(path, cap, ref, status = 200) {
    const r = await h.http('GET', `/internal/chat${path}`, { token: token(cap) });
    assert.strictEqual(r.status, status, `${path}: ${r.text}`);
    return status === 200 ? check(ref, r.body) : r.body;
}
async function moderationScope(id, status = 200) {
    const r = await h.http('GET', `/internal/chat/moderation/message-scope?id=${id}`, { token: token('chat.moderation.write') });
    assert.strictEqual(r.status, status, `moderation scope ${id}: ${r.text}`);
    return r.body;
}
async function stats(body, status = 200) {
    const r = await h.http('POST', '/internal/chat/stats', { body, token: token('chat.stats.read') });
    assert.strictEqual(r.status, status, `${JSON.stringify(body)}: ${r.text}`);
    return check('chat.stats-result@1', r.body);
}
async function line(name, { ms, user = null, anon = null, username, type = 'chat', platform = null, deleted = 0, filtered = 0, metadata = null, autoDeleteAt = null, stream = streamId, channel = streamer.id }) {
    const r = await h.db.run(
        `INSERT INTO chat_messages (stream_id, channel_user_id, user_id, anon_id, username, message, message_type, source_platform, is_deleted, is_filtered, metadata, auto_delete_at, timestamp)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [stream, channel, user, anon, username, `line ${name}`, type, platform, deleted, filtered, metadata, autoDeleteAt, at(ms)]);
    ids[name] = Number(r.lastInsertRowid);
}

t('boot', async () => {
    h = await boot();
    streamer = h.addUser('reads_streamer', { subject: subjectIds.newId('user'), role: 'streamer' });
    viewer = h.addUser('reads_viewer', { subject: subjectIds.newId('user'), display_name: 'Reads_Viewer' });
    other = h.addUser('reads_other', { subject: subjectIds.newId('user') });
    host = h.addUser('reads_host', { subject: subjectIds.newId('user'), role: 'streamer' });
    restUser = h.addUser('reads_rest', { subject: subjectIds.newId('user') });
    channelId = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channelId);
    otherStreamId = h.addStream(other.id, h.addChannel(other.id));
    hostChannelId = h.addChannel(host.id);
    hostStreamId = h.addStream(host.id, hostChannelId);
    await h.ctx.sync();
    await h.ctx.ensureUsers([streamer.id, viewer.id, other.id, host.id, restUser.id]);

    await line('v1', { ms: 0, user: viewer.id, username: viewer.username });
    await line('gone', { ms: 10e3, user: viewer.id, username: viewer.username, deleted: 1 });
    await line('v2', { ms: 30e3, user: viewer.id, username: viewer.username });
    await line('o1', { ms: 65e3, user: other.id, username: other.username });
    await line('v3', { ms: 70e3, user: viewer.id, username: viewer.username });
    await line('a1', { ms: 130e3, anon: 'anon77', username: 'anon77' });
    await line('r1', { ms: 135e3, username: 'twitch:fan', platform: 'twitch' });
    await line('sb', { ms: 140e3, user: viewer.id, username: viewer.username, type: 'soundboard' });
    await line('sys', { ms: 150e3, username: 'System', type: 'system' });
    await line('elsewhere', { ms: 5e3, user: other.id, username: other.username, stream: otherStreamId, channel: other.id });
});

t('each route needs its own capability, a service token for Chat and loopback', async () => {
    const routes = [
        ['POST', '/stats', 'chat.stats.read', { kind: 'site' }],
        ['GET', `/messages?stream_id=${streamId}`, 'chat.messages.read'],
        ['GET', `/viewer-style/messages?stream_id=${streamId}&channel_user_id=${streamer.id}`, 'chat.messages.read'],
        ['GET', '/moderation/message-scope?id=1', 'chat.moderation.write'],
        ['GET', `/dm/block-state?a=${viewer.id}&b=${other.id}`, 'chat.messages.read'],
        ['GET', `/timeline?stream_id=${streamId}&since=${T}&until=${T + 600e3}&bucket_ms=60000`, 'chat.analysis.read'],
        ['GET', `/first-chat?channel_id=${streamer.id}&identity=user:${viewer.id}`, 'chat.analysis.read'],
        ['GET', `/first-chats?since=${T}&until=${T + 600e3}`, 'chat.analysis.read'],
        ['GET', `/moderation/pending-ip?channel_id=${channelId}`, 'chat.moderation.queue.read'],
        ['GET', `/moderation/relay-users?channel_id=${channelId}`, 'chat.moderation.queue.read'],
        ['GET', '/moderation/relay-users/1', 'chat.moderation.queue.read'],
        ['GET', '/moderation/tts-override?identity_key=x', 'chat.moderation.queue.read'],
        ['GET', `/sounds?channel_owner_id=${streamer.id}`, 'chat.sounds.read'],
        ['GET', `/sounds/count?channel_owner_id=${streamer.id}`, 'chat.sounds.read'],
        ['GET', '/sounds?pending_asset=1', 'chat.sounds.read'],
        ['GET', `/sounds/by-command?channel_id=${streamer.id}&command=honk`, 'chat.sounds.read', undefined, 404],
        ['POST', '/sounds/asset', 'chat.sounds.write', { id: 999999, media_url: 'https://media.test/x', media_asset_id: 1 }, 404],
    ];
    for (const [method, path, cap, body, ok = 200] of routes) {
        const url = `/internal/chat${path}`;
        const wrong = cap === 'chat.messages.read' ? 'chat.stats.read' : 'chat.messages.read';
        assert.strictEqual((await h.http(method, url, { body })).status, 401, `${path} without a token`);
        assert.strictEqual((await h.http(method, url, { body, token: token(wrong) })).status, 403, `${path} with ${wrong}`);
        assert.strictEqual((await h.http(method, url, { body, token: token('chat.moderation.read') })).status, 403, `${path} with chat.moderation.read`);
        assert.strictEqual((await h.http(method, url, { body, token: h.serviceToken([cap], { aud: 'openvibe.live' }) })).status, 401, `${path} for another audience`);
        assert.strictEqual((await h.http(method, url, { body, token: token(cap), headers: { 'X-Forwarded-For': '1.2.3.4' } })).status, 403, `${path} from outside`);
        assert.strictEqual((await h.http(method, url, { body, token: token(cap) })).status, ok, `${path} with ${cap}`);
    }
    // Reading sounds does not allow writing their asset.
    assert.strictEqual((await h.http('POST', '/internal/chat/sounds/asset', { body: {}, token: token('chat.sounds.read') })).status, 403);
});

t('N1 stats: site, user, stream and channel-top over non-deleted lines in the window', async () => {
    const win = { since: T, until: T + 600e3 };
    assert.deepStrictEqual(await stats({ kind: 'site', ...win }), { ok: true, messages: 9, chatters: 4 });
    assert.ok((await stats({ kind: 'site' })).messages >= 9);
    assert.deepStrictEqual(await stats({ kind: 'user', user_id: viewer.id, ...win }), { ok: true, messages: 4, chatters: 1 });
    assert.deepStrictEqual(await stats({ kind: 'stream', stream_id: streamId, ...win }), { ok: true, messages: 8, chatters: 4, sounds: 1 });
    assert.deepStrictEqual(await stats({ kind: 'stream', stream_id: streamId, since: T + 60e3, until: T + 120e3 }), { ok: true, messages: 2, chatters: 2, sounds: 0 });

    const top = (await stats({ kind: 'channel-top', stream_id: streamId, ...win })).top_chatters;
    assert.deepStrictEqual(top[0], { user_id: viewer.id, username: viewer.username, display_name: 'Reads_Viewer', avatar_url: null, profile_color: '#8b5cf6', count: 4 });
    assert.deepStrictEqual(top.slice(1).map((c) => [c.user_id, c.username, c.count]).sort(),
        [[null, 'anon77', 1], [null, 'twitch:fan', 1], [other.id, other.username, 1]].sort());
    assert.deepStrictEqual((await stats({ kind: 'channel-top', channel_user_id: streamer.id, limit: 2, ...win })).top_chatters.map((c) => c.count), [4, 1]);
    const all = (await stats({ kind: 'channel-top', ...win })).top_chatters;
    assert.deepStrictEqual(all.slice(0, 2).map((c) => [c.user_id, c.count]), [[viewer.id, 4], [other.id, 2]]);

    for (const body of [{}, { kind: 'everything' }, { kind: 'user' }, { kind: 'stream' }, { kind: 'site', extra: 1 },
        { kind: 'site', since: -1 }, { kind: 'site', since: '1' }, { kind: 'stream', stream_id: 1.5 }, { kind: 'channel-top', limit: 51 },
        { kind: 'channel-top', user_id: viewer.id }]) await stats(body, 400);
});

t('N1b stats site-daily: one row per UTC day over every channel, zeros filled', async () => {
    const series = async (body, status = 200) => {
        const r = await h.http('POST', '/internal/chat/stats', { body, token: token('chat.stats.read') });
        assert.strictEqual(r.status, status, `${JSON.stringify(body)}: ${r.text}`);
        return r.body;
    };
    assert.deepStrictEqual(await series({ kind: 'site-daily', since: T, until: T + 600e3 }),
        { ok: true, days: [{ day: '2026-01-01', messages: 9, chatters: 4 }] });
    // [2025-12-31, 2026-01-02): two UTC days; the empty first day is a zero row, not skipped.
    assert.deepStrictEqual(await series({ kind: 'site-daily', since: Date.UTC(2025, 11, 31), until: Date.UTC(2026, 0, 2) }), {
        ok: true, days: [{ day: '2025-12-31', messages: 0, chatters: 0 }, { day: '2026-01-01', messages: 9, chatters: 4 }],
    });
    assert.strictEqual((await series({ kind: 'site-daily', since: T, until: T + 399 * 86400000 })).days.length, 400);
    for (const body of [{ kind: 'site-daily' }, { kind: 'site-daily', since: T }, { kind: 'site-daily', until: T },
        { kind: 'site-daily', since: T, until: T }, { kind: 'site-daily', since: T + 1, until: T },
        { kind: 'site-daily', since: T, until: T + 400 * 86400000 }, { kind: 'site-daily', since: T, until: T + 600e3, user_id: viewer.id },
        { kind: 'site-daily', since: T, until: T + 600e3, limit: 5 }, { kind: 'site-daily', since: T, until: T + 600e3, extra: 1 }])
        await series(body, 400);
});

t('N2 messages: one filter, a cursor on id, tail → max_id', async () => {
    const live = ['v1', 'v2', 'o1', 'v3', 'a1', 'r1', 'sb', 'sys'].map((k) => ids[k]);
    const page = (q, status) => read(`/messages?${q}`, 'chat.messages.read', 'chat.messages-page@1', status);
    const newest = await page(`stream_id=${streamId}`);
    assert.deepStrictEqual(newest.messages.map((m) => m.id), [...live].reverse());
    assert.strictEqual(newest.max_id, ids.sys);
    assert.deepStrictEqual(newest.messages.find((m) => m.id === ids.r1), {
        id: ids.r1, user_id: null, anon_id: null, username: 'twitch:fan', message: 'line r1', message_type: 'chat', is_global: 0,
        stream_id: streamId, channel_user_id: streamer.id, source_platform: 'twitch', reply_to_id: null, timestamp: at(135e3),
        metadata: null, is_deleted: 0, is_filtered: 0, auto_delete_at: null,
    });
    assert.deepStrictEqual((await page(`stream_id=${streamId}&after_id=${ids.v1}&limit=2`)).messages.map((m) => m.id), [ids.v2, ids.o1]);
    assert.deepStrictEqual((await page(`channel_user_id=${streamer.id}&before_id=${ids.o1}`)).messages.map((m) => m.id), [ids.v2, ids.v1]);
    assert.deepStrictEqual((await page(`user_id=${viewer.id}&after_id=${ids.v1}&before_id=${ids.sb}`)).messages.map((m) => m.id), [ids.v2, ids.v3]);
    assert.deepStrictEqual(await page(`channel_user_id=${streamer.id}&tail=1`), { ok: true, messages: [], max_id: ids.sys });
    assert.deepStrictEqual((await page(`stream_id=${streamId}&types=chat`)).messages.map((m) => m.id), live.slice(0, 6).reverse());
    assert.deepStrictEqual((await page('anon_id=anon77')).messages.map((m) => m.id), [ids.a1]);
    assert.deepStrictEqual((await page('username=twitch%3Afan')).messages.map((m) => m.id), [ids.r1]);
    assert.deepStrictEqual((await page(`id=${ids.o1}`)).messages.map((m) => m.message), ['line o1']);
    assert.deepStrictEqual(await page(`id=${ids.gone}`), { ok: true, messages: [], max_id: null });
    assert.strictEqual((await page(`stream_id=${streamId}&limit=100000`)).messages.length, live.length);
    for (const q of ['', `stream_id=${streamId}&user_id=${viewer.id}`, 'stream_id=abc', 'stream_id=0', `stream_id=${streamId}&limit=-1`,
        `stream_id=${streamId}&tail=yes`, `stream_id=${streamId}&types=chat,nope`, `stream_id=${streamId}&order=asc`, `stream_id=${streamId}&stream_id=1`])
        check('chat.messages-page@1', await page(q, 400));
});

t('N2 messages: metadata is sanitized to allowlisted eligibility provenance; raw IDs/secrets never returned', async () => {
    const cases = [
        ['prov_bot', { bot: 1, source: 'vibe-voice', thread_id: 'thread-secret-1', interaction_id: 'tip-secret-1', token: 'sk-secret-1', bot_id: 'bot-secret-1', nested: { id: 'nested-secret' } }, { bot: true, source: 'vibe-voice' }],
        ['prov_ambient', { source: 'ambient', thread_id: 'ambient-thread', bot_id: 'ambient-bot-secret' }, { bot: true, source: 'ambient' }],
        ['prov_clone', { source: 'clone', thread_id: 'clone-thread' }, { bot: true, source: 'clone' }],
        ['prov_assistant', { assistant: true, thread_id: 'assistant-thread' }, { bot: true }],
        ['prov_optout', { opted_out: true, do_not_train: true, thread_id: 'optout-thread', interaction_id: 'tip-secret-2', email: 'private@example.test' }, { opted_out: true }],
        ['prov_optout_marker', { opted_out_at: '2026-01-01T00:00:00.000Z', secret: 'marker-secret' }, { opted_out: true }],
        ['prov_tips', { kind: 'donation', amount: 500, message: 'tip words', username: 'tipper', source: 'tips', interaction_id: 'tip-secret-3', paid_message: true }, null],
        ['prov_thread', { thread_id: 'viewer-thread-secret', note: 'hi', token: 'secret-token-x' }, null],
        ['prov_flags', { system: true, deleted: true, hidden: true, filtered: true, expired: true, owner: true, thread_id: 'flag-thread-secret' }, { system: true, deleted: true, hidden: true, filtered: true, expired: true, owner: true }],
    ];
    for (const [i, [name, meta]] of cases.entries()) {
        await line(name, { ms: (i + 1) * 1000, user: viewer.id, username: name === 'prov_bot' ? 'Vibe' : viewer.username, platform: name === 'prov_bot' ? 'ai' : null, metadata: JSON.stringify(meta), stream: hostStreamId, channel: host.id });
    }
    await line('prov_malformed', { ms: 90e3, user: viewer.id, username: viewer.username, metadata: '{not json', stream: hostStreamId, channel: host.id });
    await line('prov_plain', { ms: 91e3, user: viewer.id, username: viewer.username, metadata: '{"note":"x"}', stream: hostStreamId, channel: host.id });
    const page = (q, status = 200) => read(`/messages?${q}`, 'chat.messages.read', 'chat.messages-page@1', status);
    const pageOut = await page(`stream_id=${hostStreamId}&limit=100`);
    const rowOf = (name) => pageOut.messages.find((m) => m.id === ids[name]);
    const allowedKeys = new Set(['bot', 'source', 'opted_out', 'system', 'deleted', 'hidden', 'filtered', 'expired', 'owner']);
    for (const [name, , expected] of cases) {
        const row = rowOf(name);
        assert.ok(row, `${name} is returned`);
        if (expected === null) assert.strictEqual(row.metadata, null, `${name}: unrelated metadata stripped`);
        else assert.deepStrictEqual(JSON.parse(row.metadata), expected, `${name}: safe provenance preserved and canonical`);
        const parsed = row.metadata ? JSON.parse(row.metadata) : null;
        if (parsed) assert.ok(Object.keys(parsed).every((k) => allowedKeys.has(k)), `${name}: only allowlisted provenance keys`);
    }
    assert.strictEqual(rowOf('prov_malformed').metadata, null, 'malformed metadata is not passed through');
    assert.strictEqual(rowOf('prov_plain').metadata, null, 'unrelated note metadata is stripped');
    for (const m of pageOut.messages) {
        assert.ok(Object.prototype.hasOwnProperty.call(m, 'metadata'));
        assert.ok(Object.prototype.hasOwnProperty.call(m, 'is_deleted'));
        assert.ok(Object.prototype.hasOwnProperty.call(m, 'is_filtered'));
        assert.ok(Object.prototype.hasOwnProperty.call(m, 'auto_delete_at'));
        assert.strictEqual(m.is_deleted, 0);
        assert.strictEqual(m.is_filtered, 0);
    }
    assert.strictEqual(rowOf('prov_bot').source_platform, 'ai');
    assert.strictEqual(rowOf('prov_bot').message_type, 'chat');
    const wire = JSON.stringify(pageOut);
    for (const secret of ['thread-secret-1', 'tip-secret-1', 'sk-secret-1', 'bot-secret-1', 'nested-secret', 'ambient-thread',
        'ambient-bot-secret', 'clone-thread', 'assistant-thread', 'optout-thread', 'tip-secret-2', 'private@example.test',
        'marker-secret', 'tip-secret-3', 'viewer-thread-secret', 'secret-token-x', 'flag-thread-secret',
        'thread_id', 'interaction_id', 'bot_id', 'nested', 'email', 'paid_message', 'amount'])
        assert.ok(!wire.includes(secret), `internal read must not expose raw metadata fragment ${secret}`);
    await h.db.run('DELETE FROM chat_messages WHERE stream_id = ?', [hostStreamId]);
});

t('N2 messages: ordinary reads and exact id= exclude protected rows; moderation message route serves the delete precheck', async () => {
    const future = new Date(Date.now() + 600e3).toISOString();
    const past = new Date(Date.now() - 60e3).toISOString();
    const raced = new Date(Date.now() - 1e3).toISOString();
    await line('pt_ok', { ms: 10e3, user: viewer.id, username: viewer.username, stream: hostStreamId, channel: host.id });
    await line('pt_filtered', { ms: 20e3, user: viewer.id, username: viewer.username, filtered: 1, stream: hostStreamId, channel: host.id,
        metadata: JSON.stringify({ thread_id: 'mod-thread-secret', interaction_id: 'mod-tip-secret', token: 'mod-token-secret' }) });
    await line('pt_expired', { ms: 30e3, user: viewer.id, username: viewer.username, autoDeleteAt: past, stream: hostStreamId, channel: host.id });
    await line('pt_deleted', { ms: 40e3, user: viewer.id, username: viewer.username, deleted: 1, stream: hostStreamId, channel: host.id });
    await line('pt_future', { ms: 50e3, user: viewer.id, username: viewer.username, autoDeleteAt: future, stream: hostStreamId, channel: host.id });
    await line('pt_hidden', { ms: 60e3, user: viewer.id, username: '[Twitch] GhostMod', platform: 'twitch', stream: hostStreamId, channel: host.id });
    await line('pt_visible', { ms: 70e3, user: viewer.id, username: viewer.username, stream: hostStreamId, channel: host.id });
    await line('pt_channel_filtered', { ms: 80e3, user: viewer.id, username: '[Twitch] GhostMod', platform: 'twitch', filtered: 1, stream: null, channel: host.id });
    await h.db.run("INSERT INTO hidden_relay_users (channel_id, platform, external_username, action, created_by) VALUES (?, 'twitch', 'GhostMod', 'hide', ?)", [hostChannelId, host.id]);
    const page = (q, status = 200) => read(`/messages?${q}`, 'chat.messages.read', 'chat.messages-page@1', status);
    const visible = [ids.pt_ok, ids.pt_future, ids.pt_visible];
    const pageOut = await page(`stream_id=${hostStreamId}&limit=100`);
    assert.deepStrictEqual(pageOut.messages.map((m) => m.id), [...visible].reverse(),
        'ordinary stream reads omit deleted, filtered, expired and relay-hidden rows');
    assert.strictEqual(pageOut.max_id, ids.pt_visible, 'scoped max_id is the raw matching-id boundary');
    assert.deepStrictEqual(await page(`stream_id=${hostStreamId}&tail=1`), { ok: true, messages: [], max_id: ids.pt_visible });
    const forward = await page(`stream_id=${hostStreamId}&after_id=${ids.pt_ok}&limit=100`);
    assert.deepStrictEqual(forward.messages.map((m) => m.id), [ids.pt_future, ids.pt_visible],
        'forward cursor skips filtered/expired/deleted/hidden rows');
    const backward = await page(`stream_id=${hostStreamId}&before_id=${ids.pt_visible}`);
    assert.deepStrictEqual(backward.messages.map((m) => m.id), [ids.pt_future, ids.pt_ok], 'back pages skip filtered/expired/deleted/hidden rows');
    const usernameHidden = await page(`username=${encodeURIComponent('[Twitch] GhostMod')}`);
    assert.deepStrictEqual(usernameHidden.messages, [], 'ordinary username read hides a hidden relay');
    assert.strictEqual(usernameHidden.max_id, ids.pt_channel_filtered, 'hidden relay username filter keeps its raw high-water boundary');
    assert.deepStrictEqual((await page(`user_id=${viewer.id}&limit=100`)).messages.map((m) => m.id).filter((id) => id >= ids.pt_ok && id <= ids.pt_channel_filtered), [...visible].reverse(),
        'ordinary user read omits filtered/expired/deleted/hidden rows');
    const channelPage = await page(`channel_user_id=${host.id}&limit=100`);
    assert.deepStrictEqual(channelPage.messages.map((m) => m.id), [...visible].reverse(),
        'ordinary channel read omits filtered/expired/deleted/hidden rows');
    assert.strictEqual(channelPage.max_id, ids.pt_channel_filtered, 'channel max_id is the raw boundary even for a hidden stream-less row');
    assert.strictEqual(pageOut.messages.find((m) => m.id === ids.pt_future).auto_delete_at, future, 'future auto-delete timestamp is exposed intact');
    assert.strictEqual(pageOut.messages.find((m) => m.id === ids.pt_ok).is_filtered, 0);

    // Ordinary exact-id reads are visible-only: every protected row is hidden from chat.messages.read.
    for (const hidden of ['pt_filtered', 'pt_expired', 'pt_hidden', 'pt_channel_filtered', 'pt_deleted']) {
        assert.deepStrictEqual(await page(`id=${ids[hidden]}`), { ok: true, messages: [], max_id: null },
            `ordinary id read hides ${hidden}`);
    }
    assert.deepStrictEqual(await page('id=999999999'), { ok: true, messages: [], max_id: null });
    assert.deepStrictEqual((await page(`id=${ids.pt_visible}`)).messages.map((m) => [m.id, m.message, m.is_filtered]), [[ids.pt_visible, 'line pt_visible', 0]]);
    assert.strictEqual((await page(`id=${ids.pt_visible}`)).max_id, ids.pt_visible);

    // The merged Live contract returns only the stored scope, not the message or its author.
    const filtered = await moderationScope(ids.pt_filtered);
    const expired = await moderationScope(ids.pt_expired);
    const hidden = await moderationScope(ids.pt_hidden);
    const channelOnly = await moderationScope(ids.pt_channel_filtered);
    for (const [out, id, stream] of [
        [filtered, ids.pt_filtered, hostStreamId],
        [expired, ids.pt_expired, hostStreamId],
        [hidden, ids.pt_hidden, hostStreamId],
        [channelOnly, ids.pt_channel_filtered, null],
    ]) assert.deepStrictEqual(out, { ok: true, scope: { id, stream_id: stream, channel_user_id: host.id } });
    assert.deepStrictEqual(await moderationScope(ids.pt_deleted), { ok: true, scope: null }, 'deleted row is not a moderation target');
    assert.deepStrictEqual(await moderationScope('999999999'), { ok: true, scope: null });
    assert.strictEqual((await h.http('GET', `/internal/chat/moderation/message/${ids.pt_filtered}`, {
        token: token('chat.moderation.write'),
    })).status, 404, 'the superseded content-bearing lookup is not published');
    for (const [id, status] of [['abc', 400], ['0', 400], ['-1', 400], ['1&extra=1', 400]]) await moderationScope(id, status);
    for (const [method, path, tokenOpts, headers, expected] of [
        ['GET', '/internal/chat/moderation/message-scope?id=1', null, null, 401],
        ['GET', '/internal/chat/moderation/message-scope?id=1', { cap: ['chat.messages.read'] }, null, 403],
        ['GET', '/internal/chat/moderation/message-scope?id=1', { cap: ['chat.moderation.queue.read'] }, null, 403],
        ['GET', '/internal/chat/moderation/message-scope?id=1', { cap: ['chat.moderation.read'] }, null, 403],
        ['GET', '/internal/chat/moderation/message-scope?id=1', { cap: ['chat.moderation.write'], aud: 'openvibe.live' }, null, 401],
        ['GET', '/internal/chat/moderation/message-scope?id=1', { cap: ['chat.moderation.write'] }, { 'X-Forwarded-For': '1.2.3.4' }, 403],
    ]) {
        const tokenOpt = tokenOpts ? h.serviceToken(tokenOpts.cap, tokenOpts) : undefined;
        const r = await h.http(method, path, { token: tokenOpt, headers });
        assert.strictEqual(r.status, expected, `${method} ${path} ${JSON.stringify(tokenOpts)}`);
    }
    // The moderation lookup never serializes the metadata sidecar or internal identifiers.
    const modWire = JSON.stringify([filtered, expired, hidden, channelOnly]);
    for (const fragment of ['thread_id', 'interaction_id', 'token', 'secret', 'metadata', 'mod-thread-secret', 'mod-tip-secret', 'mod-token-secret']) {
        assert.ok(!modWire.includes(fragment), `moderation lookup must not expose ${fragment}`);
    }

    // Live's /api/mod/delete-message precheck (server/admin/mod-routes.js: message scope → stream/channel permission).
    const liveDeletePrecheck = async (id) => {
        const out = await moderationScope(id);
        const message = out.scope;
        if (!message) return 404;
        const allowed = message.stream_id ? message.stream_id === hostStreamId
            : message.channel_user_id ? message.channel_user_id === host.id : false;
        return allowed ? 200 : 403;
    };
    assert.strictEqual(await liveDeletePrecheck(ids.pt_filtered), 200, 'moderator delete precheck finds a filtered stream target');
    assert.strictEqual(await liveDeletePrecheck(ids.pt_expired), 200, 'moderator delete precheck finds an expired stream target');
    assert.strictEqual(await liveDeletePrecheck(ids.pt_hidden), 200, 'moderator delete precheck finds a hidden-relay stream target');
    assert.strictEqual(await liveDeletePrecheck(ids.pt_channel_filtered), 200, 'moderator delete precheck gets channel_user_id for a stream-less filtered target');
    assert.strictEqual(await liveDeletePrecheck(ids.pt_deleted), 404, 'deleted target remains 404');

    await h.db.run("UPDATE chat_messages SET auto_delete_at = ? WHERE id = ?", [raced, ids.pt_ok]);
    assert.deepStrictEqual(await page(`id=${ids.pt_ok}`), { ok: true, messages: [], max_id: null }, 'ordinary point read hides a row expiring in the past');
    assert.ok(!(await page(`stream_id=${hostStreamId}&limit=100`)).messages.some((m) => m.id === ids.pt_ok), 'ordinary read excludes the newly expired row');
    assert.deepStrictEqual((await moderationScope(ids.pt_ok)).scope.id, ids.pt_ok, 'moderation precheck still finds the expired target');
    await h.db.run('DELETE FROM hidden_relay_users WHERE channel_id = ?', [hostChannelId]);
    await h.db.run('DELETE FROM chat_messages WHERE stream_id = ? OR id = ?', [hostStreamId, ids.pt_channel_filtered]);
});

t('N2 messages: viewer-style route separates known absence from malformed provenance and isolates stream/channel', async () => {
    // A strict metadata consumer with Live#1657's shape: known absence is metadata:null; anything
    // malformed, missing, or flagged is not a valid human row.
    const parseMetadataStrict = (row) => {
        if (!Object.prototype.hasOwnProperty.call(row, 'metadata')) return { ok: false, value: null };
        const raw = row.metadata;
        if (raw === null) return { ok: true, value: null };
        if (typeof raw === 'object' && !Array.isArray(raw)) return { ok: true, value: raw };
        if (typeof raw === 'string') {
            const trimmed = raw.trim();
            if (!trimmed) return { ok: false, value: null };
            try {
                const parsed = JSON.parse(trimmed);
                if (parsed === null) return { ok: true, value: null };
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { ok: true, value: parsed };
            } catch { /* malformed */ }
        }
        return { ok: false, value: null };
    };
    const strictConsumer = (rows) => {
        const out = [];
        for (const row of rows) {
            if (!row || row.message_type !== 'chat') continue;
            if (!Object.prototype.hasOwnProperty.call(row, 'is_deleted') || row.is_deleted !== 0) continue;
            if (!Object.prototype.hasOwnProperty.call(row, 'is_filtered') || row.is_filtered !== 0) continue;
            if (!Object.prototype.hasOwnProperty.call(row, 'auto_delete_at')) continue;
            if (row.auto_delete_at !== null) {
                const raw = String(row.auto_delete_at);
                const ms = Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw) ? `${raw.replace(' ', 'T')}Z` : raw);
                if (!(ms > Date.now())) continue;
            }
            const meta = parseMetadataStrict(row);
            if (!meta.ok) continue;
            const m = meta.value || {};
            if (m.bot || m.opted_out || m.system || m.deleted || m.hidden || m.filtered || m.expired || m.owner) continue;
            if (!row.message || !row.user_id) continue;
            out.push(row);
        }
        return out;
    };

    const future = new Date(Date.now() + 600e3).toISOString();
    const past = new Date(Date.now() - 60e3).toISOString();
    await line('vs_null', { ms: 10e3, user: viewer.id, username: viewer.username, metadata: null, stream: hostStreamId, channel: host.id });
    await line('vs_empty', { ms: 11e3, user: other.id, username: other.username, metadata: '', stream: hostStreamId, channel: host.id });
    await line('vs_note', { ms: 12e3, user: restUser.id, username: restUser.username,
        metadata: JSON.stringify({ note: 'private-note', thread_id: 'vs-thread-secret', token: 'vs-token-secret' }), stream: hostStreamId, channel: host.id });
    await line('vs_object', { ms: 13e3, user: viewer.id, username: viewer.username, metadata: '{}', stream: hostStreamId, channel: host.id });
    await line('vs_json_null', { ms: 14e3, user: other.id, username: other.username, metadata: 'null', stream: hostStreamId, channel: host.id });
    await line('vs_bot', { ms: 20e3, user: viewer.id, username: 'Vibe', metadata: JSON.stringify({ bot: true, thread_id: 'vs-bot-thread', token: 'vs-bot-token' }), stream: hostStreamId, channel: host.id });
    await line('vs_opted', { ms: 21e3, user: other.id, username: other.username, metadata: JSON.stringify({ opted_out: true, interaction_id: 'vs-opt-tip' }), stream: hostStreamId, channel: host.id });
    await line('vs_bad_json', { ms: 30e3, user: viewer.id, username: viewer.username, metadata: '{not json', stream: hostStreamId, channel: host.id });
    await line('vs_array', { ms: 31e3, user: other.id, username: other.username, metadata: '[]', stream: hostStreamId, channel: host.id });
    await line('vs_array_obj', { ms: 32e3, user: restUser.id, username: restUser.username, metadata: '[{"bot":true}]', stream: hostStreamId, channel: host.id });
    await line('vs_number', { ms: 33e3, user: viewer.id, username: viewer.username, metadata: '42', stream: hostStreamId, channel: host.id });
    await line('vs_bool', { ms: 34e3, user: other.id, username: other.username, metadata: 'true', stream: hostStreamId, channel: host.id });
    await line('vs_string', { ms: 35e3, user: restUser.id, username: restUser.username, metadata: '"hello"', stream: hostStreamId, channel: host.id });
    await line('vs_filtered', { ms: 40e3, user: viewer.id, username: viewer.username, filtered: 1, stream: hostStreamId, channel: host.id });
    await line('vs_deleted', { ms: 41e3, user: viewer.id, username: viewer.username, deleted: 1, stream: hostStreamId, channel: host.id });
    await line('vs_expired', { ms: 42e3, user: viewer.id, username: viewer.username, autoDeleteAt: past, stream: hostStreamId, channel: host.id });
    await line('vs_future', { ms: 43e3, user: viewer.id, username: viewer.username, autoDeleteAt: future, stream: hostStreamId, channel: host.id });
    await line('vs_relay', { ms: 44e3, username: '[Twitch] GHÓSTVS', platform: 'twitch', stream: hostStreamId, channel: host.id });
    await line('vs_system', { ms: 45e3, user: viewer.id, username: viewer.username, type: 'system', stream: hostStreamId, channel: host.id });
    await line('vs_other_stream', { ms: 46e3, user: viewer.id, username: viewer.username, stream: otherStreamId, channel: host.id });
    await line('vs_other_channel', { ms: 47e3, user: viewer.id, username: viewer.username, stream: hostStreamId, channel: other.id });
    await h.db.run("INSERT INTO hidden_relay_users (channel_id, platform, external_username, action, created_by) VALUES (?, 'twitch', 'GhóstVS', 'hide', ?)", [hostChannelId, host.id]);

    const vsRead = async (q, status = 200, cap = 'chat.messages.read') => {
        const r = await h.http('GET', `/internal/chat/viewer-style/messages?${q}`, { token: token(cap) });
        assert.strictEqual(r.status, status, `${q}: ${r.text}`);
        return r.body;
    };
    const query = `stream_id=${hostStreamId}&channel_user_id=${host.id}&limit=100`;
    const out = await vsRead(query);
    const returnedIds = out.messages.map((m) => m.id);
    assert.deepStrictEqual(returnedIds, [...returnedIds].sort((a, b) => b - a), 'newest first');
    const expected = ['vs_future', 'vs_opted', 'vs_bot', 'vs_json_null', 'vs_object', 'vs_note', 'vs_empty', 'vs_null'].map((k) => ids[k]);
    assert.deepStrictEqual(returnedIds, expected, 'only visible chat rows in this stream+channel; malformed provenance omitted');
    for (const gone of ['vs_bad_json', 'vs_array', 'vs_array_obj', 'vs_number', 'vs_bool', 'vs_string', 'vs_filtered', 'vs_deleted', 'vs_expired', 'vs_relay', 'vs_system', 'vs_other_stream', 'vs_other_channel']) {
        assert.ok(!returnedIds.includes(ids[gone]), `${gone} never returned by viewer-style route`);
    }
    const byId = new Map(out.messages.map((m) => [m.id, m]));
    for (const name of ['vs_null', 'vs_empty', 'vs_note', 'vs_object', 'vs_json_null']) {
        const row = byId.get(ids[name]);
        assert.ok(Object.prototype.hasOwnProperty.call(row, 'metadata') && row.metadata === null, `${name}: known absence is metadata:null`);
        assert.strictEqual(parseMetadataStrict(row).ok, true, `${name}: accepted by strict consumer`);
    }
    assert.deepStrictEqual(JSON.parse(byId.get(ids.vs_bot).metadata), { bot: true });
    assert.deepStrictEqual(JSON.parse(byId.get(ids.vs_opted).metadata), { opted_out: true });
    assert.strictEqual(byId.get(ids.vs_future).auto_delete_at, future);
    const requiredKeys = ['anon_id', 'auto_delete_at', 'channel_user_id', 'id', 'is_deleted', 'is_filtered', 'is_global', 'message', 'message_type', 'metadata', 'reply_to_id', 'source_platform', 'stream_id', 'timestamp', 'user_id', 'username'];
    for (const row of out.messages) assert.deepStrictEqual(Object.keys(row).sort(), requiredKeys, 'viewer-style row shape matches Live strict consumer');
    const consumerRows = strictConsumer(out.messages).map((m) => m.id);
    assert.deepStrictEqual(consumerRows.sort((a, b) => a - b), ['vs_future', 'vs_null', 'vs_empty', 'vs_note', 'vs_object', 'vs_json_null'].map((k) => ids[k]).sort((a, b) => a - b),
        'strict consumer counts known-absence humans and drops sanitized flagged rows; malformed rows never appear');
    const wire = JSON.stringify(out);
    for (const secret of ['vs-thread-secret', 'vs-token-secret', 'vs-bot-thread', 'vs-bot-token', 'vs-opt-tip', 'private-note', 'thread_id', 'interaction_id', 'token', 'GHÓSTVS']) {
        assert.ok(!wire.includes(secret), `viewer-style response must not expose ${secret}`);
    }

    // A page of malformed + only two known-absence humans cannot become a valid 3-viewer set.
    const vsStream2 = h.addStream(host.id, hostChannelId);
    await h.ctx.sync();
    await line('vs2_ok1', { ms: 10e3, user: viewer.id, username: viewer.username, metadata: null, stream: vsStream2, channel: host.id });
    await line('vs2_ok2', { ms: 11e3, user: other.id, username: other.username, metadata: '', stream: vsStream2, channel: host.id });
    await line('vs2_bad', { ms: 12e3, user: restUser.id, username: restUser.username, metadata: '{broken', stream: vsStream2, channel: host.id });
    const out2 = await vsRead(`stream_id=${vsStream2}&channel_user_id=${host.id}&limit=100`);
    assert.deepStrictEqual(out2.messages.map((m) => m.id), [ids.vs2_ok2, ids.vs2_ok1], 'malformed third row is omitted');
    assert.ok(strictConsumer(out2.messages).length < 3, 'strict consumer never reaches the 3-viewer threshold from a malformed row');

    await line('vs2_public_relay', { ms: 13e3, username: 'PublicRelay', platform: 'twitch', stream: vsStream2, channel: host.id });
    const secondQuery = `stream_id=${vsStream2}&channel_user_id=${host.id}&limit=100`;
    assert.deepStrictEqual((await vsRead(secondQuery)).messages.map((m) => m.id), [ids.vs2_public_relay, ids.vs2_ok2, ids.vs2_ok1]);
    const normalAll = h.db.all;
    try {
        h.db.all = async (sql, params) => {
            if (/hidden_relay_users/.test(sql)) throw new Error('fixture relay policy unavailable');
            return normalAll(sql, params);
        };
        assert.deepStrictEqual((await vsRead(secondQuery)).messages.map((m) => m.id), [ids.vs2_ok2, ids.vs2_ok1],
            'viewer style reuses the native-only fallback if relay policy is unavailable');
    } finally {
        h.db.all = normalAll;
    }

    // Limit bounds, exact query keys, positive ints, and capability isolation.
    assert.strictEqual((await vsRead(`stream_id=${hostStreamId}&channel_user_id=${host.id}&limit=1`)).messages.length, 1, 'limit is honored');
    assert.strictEqual((await vsRead(`stream_id=${hostStreamId}&channel_user_id=${host.id}&limit=100000`)).messages.length, 8, 'limit clamps to the bounded maximum');
    for (const bad of [`stream_id=${hostStreamId}`, `channel_user_id=${host.id}`, query + '&extra=1', 'stream_id=abc&channel_user_id=1',
        `stream_id=0&channel_user_id=${host.id}`, `stream_id=${hostStreamId}&channel_user_id=0`, `${query.replace('limit=100', 'limit=0')}`,
        `${query.replace('limit=100', 'limit=abc')}`, `stream_id=${hostStreamId}&stream_id=2&channel_user_id=${host.id}`]) {
        await vsRead(bad, 400);
    }
    assert.strictEqual((await h.http('GET', `/internal/chat/viewer-style/messages?${query}`, { token: h.serviceToken(['chat.moderation.write']) })).status, 403);
    assert.strictEqual((await h.http('GET', `/internal/chat/viewer-style/messages?${query}`, { token: h.serviceToken(['chat.messages.read'], { aud: 'openvibe.live' }) })).status, 401);
    assert.strictEqual((await h.http('GET', `/internal/chat/viewer-style/messages?${query}`, { token: token('chat.messages.read'), headers: { 'X-Forwarded-For': '1.2.3.4' } })).status, 403);

    // A DB failure stays a 503 (and the next read is current).
    const realAll = h.db.all;
    const realError = console.error;
    console.error = () => {};
    try {
        h.db.all = async () => { throw new Error('db down'); };
        await vsRead(query, 503);
    } finally {
        h.db.all = realAll;
        console.error = realError;
    }
    assert.strictEqual((await vsRead(query)).messages.length, 8, 'visible rows return after the failure');

    await h.db.run('DELETE FROM hidden_relay_users WHERE channel_id = ?', [hostChannelId]);
    await h.db.run('DELETE FROM chat_messages WHERE stream_id = ANY(?::bigint[])', [[hostStreamId, vsStream2]]);
});

t('REST send and edit persist the filter decision: scrubbed rows are is_filtered=1, hidden from ordinary reads, visible to moderation precheck', async () => {
    const ws = await h.ws();
    ws.sendJson({ type: 'join' });
    await ws.next((m) => m.type === 'auth');
    const page = (q, status = 200) => read(`/messages?${q}`, 'chat.messages.read', 'chat.messages-page@1', status);
    // The production word list's phrases are longer than isSpam's 10-star run limit, so add a
    // short test word (restored below) to exercise the scrubbed REST send/edit path end to end.
    const wordFilter = require('../server/chat/word-filter');
    const wordsBefore = wordFilter.unsafeWords;
    const patternsBefore = wordFilter.unsafePatterns;
    wordFilter.unsafeWords = new Set([...wordsBefore, 'filterme']);
    wordFilter.unsafePatterns = [...patternsBefore, /\bfilterme\b/gi];
    try {
        const scrubbed = await h.http('POST', '/api/chat/send', { token: restUser.token, body: { message: 'my filterme is here' } });
        assert.strictEqual(scrubbed.status, 200, scrubbed.text);
        assert.deepStrictEqual(scrubbed.body, { ok: true });
        const filteredFrame = await ws.next((m) => m.type === 'chat' && m.message === 'my ******** is here');
        assert.strictEqual(filteredFrame.filtered, true, 'broadcast still marks the scrubbed line filtered');
        const rows = await h.db.all('SELECT id, message, is_filtered FROM chat_messages WHERE user_id = ? ORDER BY id', [restUser.id]);
        assert.strictEqual(rows.length, 1);
        const filteredId = Number(rows[0].id);
        assert.strictEqual(rows[0].message, 'my ******** is here', 'stored text is scrubbed');
        assert.strictEqual(Number(rows[0].is_filtered), 1, 'REST filter decision is persisted');
        const filteredPage = await page(`user_id=${restUser.id}`);
        assert.deepStrictEqual(filteredPage.messages, [], 'ordinary internal read excludes the scrubbed REST line');
        assert.strictEqual(filteredPage.max_id, filteredId, 'scoped max_id is the raw matching-id boundary');
        assert.deepStrictEqual(await page(`user_id=${restUser.id}&tail=1`), { ok: true, messages: [], max_id: filteredId }, 'tail keeps the numeric continuation for a filtered newest row');
        assert.deepStrictEqual(await page(`user_id=${restUser.id}&after_id=1`), { ok: true, messages: [], max_id: filteredId }, 'forward page excludes the scrubbed REST line but keeps the boundary');
        assert.deepStrictEqual(await page(`id=${filteredId}`), { ok: true, messages: [], max_id: null }, 'ordinary point read hides the scrubbed REST line');
        const filteredPoint = await moderationScope(filteredId);
        assert.deepStrictEqual(filteredPoint, { ok: true, scope: { id: filteredId, stream_id: null, channel_user_id: null } });

        const clean = await h.http('POST', '/api/chat/send', { token: restUser.token, body: { message: 'a clean REST line' } });
        assert.strictEqual(clean.status, 200, clean.text);
        const cleanFrame = await ws.next((m) => m.type === 'chat' && m.message === 'a clean REST line');
        assert.strictEqual(cleanFrame.filtered, false);
        const all = await h.db.all('SELECT id, message, is_filtered FROM chat_messages WHERE user_id = ? ORDER BY id', [restUser.id]);
        const cleanRow = all.find((r) => r.message === 'a clean REST line');
        const cleanId = Number(cleanRow.id);
        assert.strictEqual(Number(cleanRow.is_filtered), 0, 'clean REST line stores is_filtered=0');
        assert.deepStrictEqual((await page(`user_id=${restUser.id}`)).messages.map((m) => [m.id, m.is_filtered]), [[cleanId, 0]]);
        assert.deepStrictEqual(await page(`user_id=${restUser.id}&tail=1`), { ok: true, messages: [], max_id: cleanId });

        const edited = await h.http('PATCH', `/api/chat/messages/${cleanId}`, { token: restUser.token, body: { message: 'my filterme is here' } });
        assert.strictEqual(edited.status, 200, edited.text);
        assert.strictEqual(edited.body.message.message, 'my ******** is here');
        const editedRow = await h.db.get('SELECT message, is_filtered FROM chat_messages WHERE id = ?', [cleanId]);
        assert.deepStrictEqual([editedRow.message, Number(editedRow.is_filtered)], ['my ******** is here', 1], 'scrubbed edit persists is_filtered=1');
        assert.deepStrictEqual((await page(`user_id=${restUser.id}`)).messages, [], 'ordinary read excludes the scrubbed edit');
        assert.deepStrictEqual(await page(`id=${cleanId}`), { ok: true, messages: [], max_id: null }, 'ordinary point read hides the scrubbed edit');
        assert.deepStrictEqual((await moderationScope(cleanId)).scope, { id: cleanId, stream_id: null, channel_user_id: null },
            'moderation precheck still finds the scope of the scrubbed edit');
        const cleaned = await h.http('PATCH', `/api/chat/messages/${cleanId}`, { token: restUser.token, body: { message: 'clean again' } });
        assert.strictEqual(cleaned.status, 200, cleaned.text);
        const cleanedRow = await h.db.get('SELECT message, is_filtered FROM chat_messages WHERE id = ?', [cleanId]);
        assert.deepStrictEqual([cleanedRow.message, Number(cleanedRow.is_filtered)], ['clean again', 0], 'clean edit clears is_filtered');
        assert.deepStrictEqual((await page(`user_id=${restUser.id}`)).messages.map((m) => [m.id, m.message, m.is_filtered]), [[cleanId, 'clean again', 0]]);
    } finally {
        wordFilter.unsafeWords = wordsBefore;
        wordFilter.unsafePatterns = patternsBefore;
        ws.close();
        await h.db.run('DELETE FROM chat_messages WHERE user_id = ?', [restUser.id]);
    }
});

t('saveChatMessage normalizes is_filtered/filtered to 0 or 1 and defaults to 0', async () => {
    const base = { stream_id: null, user_id: restUser.id, username: restUser.username, message: 'flag probe', message_type: 'chat', is_global: true };
    const saved = async (extra) => {
        const r = await h.db.saveChatMessage({ ...base, ...extra });
        const row = await h.db.get('SELECT is_filtered FROM chat_messages WHERE id = ?', [r.lastInsertRowid]);
        return Number(row.is_filtered);
    };
    try {
        assert.strictEqual(await saved({}), 0, 'omitted defaults to 0');
        assert.strictEqual(await saved({ is_filtered: 1 }), 1);
        assert.strictEqual(await saved({ is_filtered: true }), 1);
        assert.strictEqual(await saved({ is_filtered: 'true' }), 1);
        assert.strictEqual(await saved({ is_filtered: '1' }), 1);
        assert.strictEqual(await saved({ is_filtered: 0 }), 0);
        assert.strictEqual(await saved({ is_filtered: false }), 0);
        assert.strictEqual(await saved({ is_filtered: '0' }), 0);
        assert.strictEqual(await saved({ is_filtered: 'yes' }), 0);
        assert.strictEqual(await saved({ filtered: true }), 1, 'filtered alias accepted');
        assert.strictEqual(await saved({ filtered: 0 }), 0);
    } finally {
        await h.db.run('DELETE FROM chat_messages WHERE user_id = ?', [restUser.id]);
    }
});

t('N2b dm block state: whether either user blocked the other', async () => {
    const state = async (q, status = 200) => {
        const r = await h.http('GET', `/internal/chat/dm/block-state?${q}`, { token: token('chat.messages.read') });
        assert.strictEqual(r.status, status, `${q}: ${r.text}`);
        return r.body;
    };
    assert.deepStrictEqual(await state(`a=${host.id}&b=${streamer.id}`), { ok: true, blocked: false });
    await h.db.run(`INSERT INTO dm_blocks (blocker_id, blocked_id, blocker_subject_id) VALUES (?, ?, ?)`,
        [host.id, streamer.id, await h.db.subjectFor(host.id)]);
    assert.deepStrictEqual(await state(`a=${host.id}&b=${streamer.id}`), { ok: true, blocked: true }, 'a blocked b');
    assert.deepStrictEqual(await state(`a=${streamer.id}&b=${host.id}`), { ok: true, blocked: true }, 'b blocked a');
    assert.deepStrictEqual(await state(`a=${viewer.id}&b=${other.id}`), { ok: true, blocked: false }, 'an unblocked pair');
    for (const q of ['', `a=${viewer.id}`, `b=${viewer.id}`, `a=abc&b=${viewer.id}`, `a=0&b=${viewer.id}`, `a=-1&b=${viewer.id}`,
        `a=${viewer.id}&b=${viewer.id}`, `a=${viewer.id}&b=${other.id}&extra=1`]) await state(q, 400);
});

t('N3 timeline: buckets from since, oldest first, empty ones left out', async () => {
    const tl = (q, status) => read(`/timeline?${q}`, 'chat.analysis.read', 'chat.timeline-result@1', status);
    // people: the different chatters (C08). The first minute is one viewer twice; the third is an anonymous viewer, a
    // relayed Twitch name and the viewer again, and the system line is nobody.
    assert.deepStrictEqual(await tl(`stream_id=${streamId}&since=${T}&until=${T + 600e3}&bucket_ms=60000`), {
        ok: true, buckets: [{ t: T, count: 2, people: 1 }, { t: T + 60e3, count: 2, people: 2 }, { t: T + 120e3, count: 4, people: 3 }], max_id: ids.sys,
    });
    assert.deepStrictEqual(await tl(`channel_user_id=${streamer.id}&since=${T + 30e3}&until=${T + 90e3}&bucket_ms=30000`), {
        ok: true, buckets: [{ t: T + 30e3, count: 1, people: 1 }, { t: T + 60e3, count: 2, people: 2 }], max_id: ids.v3,
    });
    assert.deepStrictEqual(await tl(`stream_id=${streamId}&since=${T + 900e3}&until=${T + 960e3}&bucket_ms=60000`), { ok: true, buckets: [], max_id: null });
    for (const q of [`since=${T}&bucket_ms=60000`, `stream_id=${streamId}&channel_user_id=${streamer.id}&since=${T}&bucket_ms=60000`,
        `stream_id=${streamId}&bucket_ms=60000`, `stream_id=${streamId}&since=${T}`, `stream_id=${streamId}&since=${T}&until=${T + 600e3}&bucket_ms=500`,
        `stream_id=${streamId}&since=${T}&until=${T}&bucket_ms=60000`, `stream_id=${streamId}&since=0&until=${T}&bucket_ms=1000`])
        check('chat.timeline-result@1', await tl(q, 400));
});

t('N3 timeline: Live\'s AI viewers (source_platform ai) are not chat activity', async () => {
    const tl = (q) => read(`/timeline?${q}`, 'chat.analysis.read', 'chat.timeline-result@1');
    const before = await tl(`stream_id=${streamId}&since=${T}&until=${T + 600e3}&bucket_ms=60000`);
    await line('ai1', { ms: T + 70e3, username: 'Sora (AI)', platform: 'ai' });
    await line('ai2', { ms: T + 75e3, username: 'Kai (AI)', platform: 'ai' });
    const after = await tl(`stream_id=${streamId}&since=${T}&until=${T + 600e3}&bucket_ms=60000`);
    assert.deepStrictEqual(after.buckets, before.buckets, 'the AI\'s chatter makes no spike');
    await h.db.run('DELETE FROM chat_messages WHERE id = ANY(?::bigint[])', [[ids.ai1, ids.ai2]]);
});

t('N1c first chat: whether this identity has ever chatted in the channel', async () => {
    await h.db.run(`INSERT INTO stream_first_chats (chatter_key, channel_user_id) VALUES ('user:123', ?), ('anon:anonX', ?), ('ext:[Twitch] foo', ?)`,
        [streamer.id, streamer.id, streamer.id]);
    const fc = async (q, status = 200) => {
        const r = await h.http('GET', `/internal/chat/first-chat?${q}`, { token: token('chat.analysis.read') });
        assert.strictEqual(r.status, status, `${q}: ${r.text}`);
        return r.body;
    };
    assert.deepStrictEqual(await fc(`channel_id=${streamer.id}&identity=user:123`), { ok: true, first: false });
    assert.deepStrictEqual(await fc(`channel_id=${streamer.id}&identity=anon:anonX`), { ok: true, first: false });
    assert.deepStrictEqual(await fc(`channel_id=${streamer.id}&identity=${encodeURIComponent('ext:[Twitch] foo')}`), { ok: true, first: false });
    assert.deepStrictEqual(await fc(`channel_id=${streamer.id}&identity=user:999`), { ok: true, first: true });
    assert.deepStrictEqual(await fc(`channel_id=${other.id}&identity=user:123`), { ok: true, first: true }, 'a channel is its owner');
    for (const q of ['', `channel_id=${streamer.id}`, 'identity=user:1', `channel_id=abc&identity=user:1`, `channel_id=0&identity=user:1`,
        `channel_id=${streamer.id}&identity=123`, `channel_id=${streamer.id}&identity=user:`, `channel_id=${streamer.id}&identity=user:${'a'.repeat(200)}`,
        `channel_id=${streamer.id}&identity=user:1&extra=1`]) await fc(q, 400);
});

t('N1d first chats count: distinct people whose first chat in a channel falls in the window', async () => {
    const D = 86400000;
    const first = (key, channel, day) => h.db.run(
        `INSERT INTO stream_first_chats (chatter_key, channel_user_id, first_chat_at) VALUES (?, ?, ?)`,
        [key, channel, at(day * D)]);
    await first(`user:${viewer.id}`, streamer.id, 1);
    await first(`user:${viewer.id}`, other.id, 2);          // the same person in a second channel: still one person
    await first('anon:anonNew', streamer.id, 3);
    await first('ext:[Twitch] newfan', host.id, 6);
    await first('anon:edge', streamer.id, 7);               // exactly on the boundary: the later window's, not the earlier one's
    await first(`user:${other.id}`, streamer.id, 8);
    await first('anon:anonOld', streamer.id, 13);
    await first('anon:regular', streamer.id, -30);         // chatted here a month before the window...
    await first('anon:regular', host.id, 4);               // ...and finds a new channel inside it: not a first-timer
    const count = async (since, until, status = 200) => {
        const q = until == null ? `since=${since}` : `since=${since}&until=${until}`;
        const r = await h.http('GET', `/internal/chat/first-chats?${q}`, { token: token('chat.analysis.read') });
        assert.strictEqual(r.status, status, `${q}: ${r.text}`);
        return r.body;
    };
    assert.deepStrictEqual(await count(T, T + 7 * D), { ok: true, firsts: 3, channel_firsts: 5 },
        'the viewer (once), the anonymous guest and the relayed name are firsts; the regular finding a new channel is only a channel_first');
    assert.deepStrictEqual(await count(T + 7 * D, T + 14 * D), { ok: true, firsts: 3, channel_firsts: 3 }, 'the boundary guest, the other user and the older anonymous guest');
    // A banned signed-in chatter is left out (the ctx_users projection carries Live's is_banned); Chat has no
    // test-account flag to leave those out by, and says so in server/chat/internal-reads.js.
    await h.db.run('UPDATE ctx_users SET is_banned = 1 WHERE id = ?', [other.id]);
    assert.deepStrictEqual(await count(T + 7 * D, T + 14 * D), { ok: true, firsts: 2, channel_firsts: 2 }, 'the banned chatter drops out of both');
    await h.db.run('UPDATE ctx_users SET is_banned = 0 WHERE id = ?', [other.id]);
    check('chat.first-chats-result@1', await count(T, T + 7 * D));
    for (const [since, until] of [[null, T], [T, T], [T + 1, T], ['abc', T + D], [T, T + 401 * D]])
        await count(since, until, 400);
    const bad = await h.http('GET', `/internal/chat/first-chats?since=${T}&extra=1`, { token: token('chat.analysis.read') });
    assert.strictEqual(bad.status, 400, 'an unknown parameter is refused');
});

t('N4 moderation queues: pending IP messages, hidden relay users, TTS overrides', async () => {
    const run = (sql, p) => h.db.run(sql, p);
    const pend = async (channel, status, ms) => Number((await run(
        `INSERT INTO pending_ip_messages (channel_id, stream_id, ip_address, anon_id, username, message, status, created_at) VALUES (?, ?, '203.0.113.9', 'anon5', 'anon5', 'held', ?, ?)`,
        [channel, streamId, status, at(ms)])).lastInsertRowid);
    const later = await pend(channelId, 'pending', 20e3);
    const first = await pend(channelId, 'pending', 10e3);
    await pend(channelId, 'approved', 5e3);
    await pend(channelId + 100, 'pending', 1e3);
    const q = (path, status) => read(`/moderation/${path}`, 'chat.moderation.queue.read', 'chat.moderation-queue-result@1', status);
    const pending = (await q(`pending-ip?channel_id=${channelId}`)).pending_ip;
    assert.deepStrictEqual(pending.map((r) => r.id), [first, later]);
    assert.strictEqual(pending[0].ip_address, '203.0.113.9');
    assert.strictEqual((await q(`pending-ip?channel_id=${channelId}&limit=1`)).pending_ip.length, 1);

    const hide = async (channel, ms) => Number((await run(
        `INSERT INTO hidden_relay_users (channel_id, platform, external_username, action, reason, created_by, created_at) VALUES (?, 'twitch', 'spammer', 'hide', 'spam', ?, ?)`,
        [channel, streamer.id, at(ms)])).lastInsertRowid);
    const older = await hide(channelId, 1e3);
    const everywhere = await hide(null, 2e3);
    await hide(channelId + 100, 3e3);
    const relay = (await q(`relay-users?channel_id=${channelId}`)).relay_users;
    assert.deepStrictEqual(relay.map((r) => [r.id, r.channel_id]), [[everywhere, null], [older, channelId]]);
    assert.strictEqual(relay[0].created_by_username, streamer.username);
    assert.deepStrictEqual((await q(`relay-users/${older}`)).relay_user, { ...relay[1] });
    assert.deepStrictEqual(await q('relay-users/999999'), { ok: true, relay_user: null });

    await run(`INSERT INTO tts_voice_overrides (identity_key, voice, pitch, speed, gap, set_by) VALUES ('user:42', 'brian', 2, -1, 3, ?)`, [streamer.id]);
    const override = (await q('tts-override?identity_key=%20USER:42%20')).tts_override;
    assert.deepStrictEqual({ ...override, updated_at: null }, { identity_key: 'user:42', voice: 'brian', pitch: 2, speed: -1, gap: 3, voice_id: null, rate: 1, semitones: 0, set_by: streamer.id, updated_at: null });
    assert.deepStrictEqual(await q('tts-override?identity_key=user:43'), { ok: true, tts_override: null });
    // The admin voice editor's data (12-02): the voice now, every catalog voice and the bounds.
    const raw = await h.http('GET', '/internal/chat/moderation/tts-voice?identity_key=user:43', { token: token('chat.moderation.queue.read') });
    assert.strictEqual(raw.status, 200, raw.text);
    const editor = raw.body;
    assert.strictEqual(editor.is_override, false);
    assert.ok(editor.catalog.length > 20 && editor.catalog.every((v) => v.id && v.name && v.engine), 'every catalog voice');
    assert.deepStrictEqual(editor.bounds.rate, [0.5, 2]);
    assert.strictEqual(editor.params.rate, 1);

    for (const path of ['pending-ip', 'pending-ip?channel_id=x', 'relay-users', 'relay-users/abc', 'relay-users/0', 'tts-override', 'tts-override?identity_key=%20', `pending-ip?channel_id=${channelId}&status=denied`])
        check('chat.moderation-queue-result@1', await q(path, 400));
});

t('N5 sounds: count, pending assets, and an idempotent asset write-back', async () => {
    const sound = async (owner, command, asset = null) => Number((await h.db.run(
        `INSERT INTO channel_sounds (channel_owner_id, command, url, duration_seconds, created_by, created_by_name, media_url, media_asset_id) VALUES (?, ?, ?, 1.5, ?, 'uploader', ?, ?)`,
        [owner, command, `/sounds/${command}.mp3`, owner, asset && `https://media.test/a/${asset}`, asset])).lastInsertRowid);
    const honk = await sound(streamer.id, 'honk');
    await sound(streamer.id, 'beep', 7);
    const boom = await sound(other.id, 'boom');
    const s = (path, status) => read(`/sounds${path}`, 'chat.sounds.read', 'chat.sounds-result@1', status);
    assert.deepStrictEqual(await s(`?channel_owner_id=${streamer.id}`), { ok: true, count: 2 });
    assert.deepStrictEqual(await s(`/count?channel_owner_id=${other.id}`), { ok: true, count: 1 });
    assert.deepStrictEqual(await s(`?channel_owner_id=${host.id}`), { ok: true, count: 0 });
    const pending = (await s('?pending_asset=1')).sounds;
    assert.deepStrictEqual(pending.map((r) => r.id), [honk, boom]);
    assert.deepStrictEqual(pending[0], {
        id: honk, channel_owner_id: streamer.id, command: 'honk', url: '/sounds/honk.mp3', mime: 'audio/mpeg', duration_seconds: 1.5,
        created_by: streamer.id, created_by_name: 'uploader', media_url: null, media_asset_id: null,
    });
    assert.deepStrictEqual((await s(`?pending_asset=1&channel_owner_id=${other.id}`)).sounds.map((r) => r.id), [boom]);
    assert.deepStrictEqual((await s(`?pending_asset=1&after_id=${honk}&limit=1`)).sounds.map((r) => r.id), [boom]);

    const write = (body) => h.http('POST', '/internal/chat/sounds/asset', { body, token: token('chat.sounds.write') });
    const body = check('chat.sound-asset-request@1', { id: honk, media_url: 'https://media.test/a/11', media_asset_id: 11 });
    for (let i = 0; i < 2; i++) {
        const r = await write(body);
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(check('chat.ingress-ack@1', r.body), { ok: true });
    }
    assert.deepStrictEqual((await s('?pending_asset=1')).sounds.map((r) => r.id), [boom]);
    const row = await h.db.get('SELECT media_url, media_asset_id FROM channel_sounds WHERE id = ?', [honk]);
    assert.deepStrictEqual([row.media_url, Number(row.media_asset_id)], ['https://media.test/a/11', 11]);
    assert.strictEqual((await write({ ...body, id: 999999 })).status, 404);
    for (const bad of [{}, { ...body, id: 0 }, { ...body, media_url: '' }, { ...body, media_asset_id: '11' }, { ...body, extra: 1 }, { ...body, media_url: 'x'.repeat(2049) }]) {
        const r = await write(bad);
        assert.strictEqual(r.status, 400, JSON.stringify(bad));
        check('chat.ingress-ack@1', r.body);
    }
    for (const path of ['', '?channel_owner_id=abc', '?pending_asset=2', `?channel_owner_id=${streamer.id}&limit=5`]) await s(path, 400);
});

t('N5b sounds by command: the approved sound Live plays, or 404', async () => {
    const sound = async (owner, command, approved = 1, asset = null) => Number((await h.db.run(
        `INSERT INTO channel_sounds (channel_owner_id, command, url, duration_seconds, created_by, created_by_name, is_approved, media_url, media_asset_id) VALUES (?, ?, ?, 2, ?, 'uploader', ?, ?, ?)`,
        [owner, command, `/sounds/${command}.mp3`, owner, approved, asset && `https://media.test/a/${asset}`, asset])).lastInsertRowid);
    const a = await sound(host.id, 'honk', 1, 3);
    const b = await sound(host.id, 'honk');
    await sound(host.id, 'quiet', 0);
    const get = async (q, status = 200) => {
        const r = await h.http('GET', `/internal/chat/sounds/by-command?${q}`, { token: token('chat.sounds.read') });
        assert.strictEqual(r.status, status, `${q}: ${r.text}`);
        return r.body;
    };
    const found = (await get(`channel_id=${host.id}&command=HONK`)).sound;
    assert.ok([a, b].includes(found.id), 'one of the channel\'s approved honks');
    assert.deepStrictEqual(found, {
        id: found.id, channel_owner_id: host.id, command: 'honk', url: '/sounds/honk.mp3', mime: 'audio/mpeg',
        duration_seconds: 2, created_by: host.id, created_by_name: 'uploader',
        media_url: found.id === a ? 'https://media.test/a/3' : null, media_asset_id: found.id === a ? 3 : null,
    });
    assert.ok([a, b].includes((await get(`channel_id=${host.id}&command=%20!HONK%20`)).sound.id), 'trimmed, lowercased, ! stripped');
    assert.deepStrictEqual(await get(`channel_id=${other.id}&command=honk`, 404), { ok: false, error: 'Sound not found' }, 'another owner\'s command');
    assert.deepStrictEqual(await get(`channel_id=${host.id}&command=quiet`, 404), { ok: false, error: 'Sound not found' }, 'unapproved');
    for (const q of ['', `channel_id=${host.id}`, 'command=honk', `channel_id=abc&command=honk`, `channel_id=0&command=honk`,
        `channel_id=${host.id}&command=%20`, `channel_id=${host.id}&command=${'x'.repeat(121)}`, `channel_id=${host.id}&command=honk&extra=1`])
        await get(q, 400);
});

t('the message ingress answers first_chat: true once per chatter and channel', async () => {
    const send = async (key, extra) => {
        const r = await h.http('POST', '/internal/chat/messages', { body: { key, stream_id: hostStreamId, message: 'hello host', ...extra }, token: token('chat.message.send') });
        assert.strictEqual(r.status, 200, r.text);
        // first_chat is in chat.send-result from 1.2.0 (openvibe-contracts 0.95.0).
        const { first_chat, ...older } = r.body;
        check('chat.send-result@1', sendResultHasFirstChat ? r.body : older);
        return r.body;
    };
    const viewerLine = { user_id: viewer.id, username: viewer.username };
    assert.strictEqual((await send('reads:first:1', viewerLine)).first_chat, true);
    assert.strictEqual((await send('reads:first:2', viewerLine)).first_chat, false);
    assert.strictEqual((await send('reads:first:1', viewerLine)).first_chat, true, 'a retry answers what was saved');
    assert.strictEqual((await send('reads:first:3', { anon_id: 'anon88', username: 'anon88' })).first_chat, true);
    assert.strictEqual((await send('reads:first:4', { ...viewerLine, message_type: 'system' })).first_chat, false, 'only chat lines use up a welcome');
    const r = await h.http('POST', '/internal/chat/messages', { body: { key: 'reads:first:dm', user_id: viewer.id, username: viewer.username, message: 'dm', dm: { to_user_id: other.id } }, token: token('chat.message.send') });
    assert.strictEqual(r.status, 200, r.text);
    assert.ok(!('first_chat' in check('chat.send-result@1', r.body)));
});

t.run(async () => {
    if (unknownContracts.size) {
        console.log(`chat-internal-reads: schemas not validated (openvibe-contracts ${require('openvibe-contracts/package.json').version} lacks ${[...unknownContracts].join(', ')}; pin v0.95.0)`);
    }
    if (h) await h.close();
});
