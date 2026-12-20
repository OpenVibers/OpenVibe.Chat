'use strict';
/**
 * Internal message read visibility (GET /internal/chat/messages, chat.messages.read):
 * fresh reads never return moderation-filtered (is_filtered), expired (auto_delete_at <= now) or
 * deleted rows, hidden relay identities are dropped by relay-visibility.filter, max_id/tail never
 * leak hidden rows, and a database error answers 503 instead of stale data.
 */

const assert = require('assert');
const { validate } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('chat-internal-message-visibility');
let h, streamer, viewer, other, channelId, streamId, otherChannelId, otherStreamId;
let token;
const ids = {};
const T = '2026-01-01 12:00:00';

async function insert(name, {
    stream = streamId, channel = streamer.id, user = viewer.id, username = viewer.username,
    type = 'chat', platform = null, deleted = 0, filtered = 0, autoDelete = null, timestamp = T,
} = {}) {
    const r = await h.db.run(
        `INSERT INTO chat_messages (stream_id, channel_user_id, user_id, username, message, message_type, source_platform, is_deleted, is_filtered, auto_delete_at, timestamp)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [stream, channel, user, username, `line ${name}`, type, platform, deleted, filtered, autoDelete, timestamp]);
    ids[name] = Number(r.lastInsertRowid);
    return ids[name];
}

async function read(path, status = 200) {
    const r = await h.http('GET', `/internal/chat${path}`, { token });
    assert.strictEqual(r.status, status, `${path}: ${r.text}`);
    if (status === 200) {
        const v = validate('chat.messages-page@1', r.body);
        assert.ok(v.valid, `chat.messages-page@1 invalid: ${JSON.stringify(v.errors)} (${JSON.stringify(r.body)})`);
    }
    return r.body;
}

t('boot', async () => {
    h = await boot();
    streamer = h.addUser('vis-streamer', { role: 'streamer' });
    viewer = h.addUser('vis-viewer');
    other = h.addUser('vis-other');
    channelId = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channelId);
    otherChannelId = h.addChannel(other.id);
    otherStreamId = h.addStream(other.id, otherChannelId);
    await h.ctx.sync();
    await h.ctx.ensureUsers([streamer.id, viewer.id, other.id]);
    token = h.serviceToken(['chat.messages.read']);

    await insert('v1');
    await insert('deleted', { deleted: 1 });
    await insert('v2');
    await insert('filtered', { filtered: 1 });
    await insert('expired_past', { autoDelete: '2000-01-01 00:00:00' });
    await insert('expired_future', { autoDelete: '2999-01-01 00:00:00' });
    await insert('null_filtered', { filtered: null });
    await insert('v3');
    // Newest row is a hidden relay identity: page and max_id/tail must both omit it.
    await h.db.run(
        `INSERT INTO hidden_relay_users (channel_id, platform, external_username, action, reason, created_by, created_at)
         VALUES (?, 'twitch', 'spammer', 'hide', 'spam', ?, ?)`,
        [channelId, streamer.id, T]);
    await insert('relay_hidden', { user: null, username: 'twitch:spammer', platform: 'twitch' });
    await insert('other_stream', { stream: otherStreamId, channel: otherChannelId, user: other.id, username: other.username });
});

t('messages omits deleted, expired, filtered and hidden relay rows and returns visible rows', async () => {
    const visibleNewest = [ids.v3, ids.null_filtered, ids.expired_future, ids.v2, ids.v1];
    const page = await read(`/messages?stream_id=${streamId}`);
    assert.deepStrictEqual(page.messages.map((m) => m.id), visibleNewest, 'only visible rows, newest first');
    assert.strictEqual(page.max_id, ids.v3, 'max_id ignores hidden relay/deleted/filtered/expired rows');
    assert.ok(page.max_id !== ids.relay_hidden && page.max_id !== ids.filtered && page.max_id !== ids.expired_past);
    assert.strictEqual(page.messages[0].message, 'line v3');
    assert.strictEqual(page.messages.find((m) => m.id === ids.expired_future).message, 'line expired_future', 'future auto_delete_at stays visible');

    assert.deepStrictEqual((await read(`/messages?channel_user_id=${streamer.id}`)).messages.map((m) => m.id), visibleNewest);
    assert.deepStrictEqual(await read(`/messages?stream_id=${streamId}&tail=1`), { ok: true, messages: [], max_id: ids.v3 });
    assert.deepStrictEqual((await read(`/messages?stream_id=${streamId}&types=chat`)).messages.map((m) => m.id), visibleNewest);

    // Cursors page only over visible rows.
    assert.deepStrictEqual(
        (await read(`/messages?stream_id=${streamId}&after_id=${ids.v2}`)).messages.map((m) => m.id),
        [ids.expired_future, ids.null_filtered, ids.v3],
        'after_id skips hidden/deleted/filtered/expired rows between visible rows');
    assert.deepStrictEqual(
        (await read(`/messages?stream_id=${streamId}&before_id=${ids.v3}`)).messages.map((m) => m.id),
        [ids.null_filtered, ids.expired_future, ids.v2, ids.v1],
        'before_id pages backward over visible rows only');

    // Point reads of hidden rows return nothing and no max_id.
    for (const hidden of ['deleted', 'filtered', 'expired_past', 'relay_hidden']) {
        assert.deepStrictEqual(await read(`/messages?id=${ids[hidden]}`), { ok: true, messages: [], max_id: null }, `hidden row ${hidden}`);
    }
    assert.deepStrictEqual((await read(`/messages?username=twitch%3Aspammer`)).messages, [], 'hidden relay username filter is empty');
    assert.strictEqual((await read(`/messages?username=twitch%3Aspammer`)).max_id, null, 'hidden relay username filter max_id is null');
    assert.deepStrictEqual((await read(`/messages?id=${ids.v3}`)).messages.map((m) => m.message), ['line v3']);

    // Another stream's row remains visible and its own max_id is unaffected.
    const otherPage = await read(`/messages?stream_id=${otherStreamId}`);
    assert.deepStrictEqual(otherPage.messages.map((m) => m.id), [ids.other_stream]);
    assert.strictEqual(otherPage.max_id, ids.other_stream);
});

t('a failed database read answers 503 and the next fresh read returns current visible rows', async () => {
    const originalAll = h.db.all;
    const originalError = console.error;
    console.error = () => {};
    try {
        h.db.all = async () => { throw new Error('db down'); };
        const r = await h.http('GET', `/internal/chat/messages?stream_id=${streamId}`, { token });
        assert.strictEqual(r.status, 503, r.text);
        assert.deepStrictEqual(r.body, { ok: false, error: 'Chat read unavailable' });
    } finally {
        h.db.all = originalAll;
        console.error = originalError;
    }
    const after = await read(`/messages?stream_id=${streamId}`);
    assert.deepStrictEqual(after.messages.map((m) => m.id), [ids.v3, ids.null_filtered, ids.expired_future, ids.v2, ids.v1]);
    assert.strictEqual(after.max_id, ids.v3);
});

t.run(async () => { if (h) await h.close(); });
