'use strict';
// Task AB — GET /api/chat/:streamId/history drops is_filtered, deleted, expired and hidden-relay
// rows for every consumer itself, so Live's home preview and other callers need no local filter.
const assert = require('assert');
const { boot, suite } = require('./helpers');
const t = suite('chat-history-filter');
let h, streamer, viewer, other, channelId, streamId;
const ids = {};

t('boot', async () => {
    h = await boot();
    streamer = h.addUser('hist-streamer', { role: 'streamer' });
    viewer = h.addUser('hist-viewer');
    other = h.addUser('hist-other');
    channelId = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channelId);
    await h.ctx.sync();
    const now = Date.now();
    const ts = (ms) => new Date(now + ms).toISOString().slice(0, 19).replace('T', ' ');
    const add = async (key, extra = {}) => {
        const cols = {
            stream_id: streamId, channel_user_id: streamer.id, user_id: viewer.id, username: viewer.username,
            message: `line ${key}`, message_type: 'chat', is_deleted: 0, is_filtered: 0, timestamp: ts(Object.keys(ids).length * 1000),
            ...extra,
        };
        const keys = Object.keys(cols);
        const r = await h.db.run(`INSERT INTO chat_messages (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, keys.map((k) => cols[k]));
        ids[key] = Number(r.lastInsertRowid);
    };
    await add('kept');
    await add('filtered', { is_filtered: 1 });
    await add('deleted', { is_deleted: 1 });
    await add('expired', { auto_delete_at: ts(-60000) });
    await add('hidden', { user_id: null, username: '[Twitch] Ghost', source_platform: 'twitch' });
    await add('hidden2', { user_id: null, username: 'kick:rude', source_platform: null });
    await add('sitewide', { user_id: null, username: '[YouTube] GlobalBan', source_platform: 'youtube' });
    await add('visibleRelay', { user_id: null, username: '[Twitch] Keep', source_platform: 'twitch' });
    await add('native2', { user_id: other.id, username: other.username });
    await h.db.run("INSERT INTO hidden_relay_users (channel_id, platform, external_username, action, created_by) VALUES (?, 'twitch', 'Ghost', 'hide', ?)", [channelId, streamer.id]);
    await h.db.run("INSERT INTO hidden_relay_users (channel_id, platform, external_username, action, created_by) VALUES (?, 'kick', 'rude', 'ban', ?)", [channelId, streamer.id]);
    await h.db.run("INSERT INTO hidden_relay_users (channel_id, platform, external_username, action, created_by) VALUES (NULL, 'youtube', 'globalban', 'hide', ?)", [streamer.id]);
    // A hidden relay user in another channel does not hide this channel's copy.
    const otherChannel = h.addChannel(other.id);
    await h.db.run("INSERT INTO hidden_relay_users (channel_id, platform, external_username, action, created_by) VALUES (?, 'twitch', 'Keep', 'hide', ?)", [otherChannel, streamer.id]);
});

t('history itself drops filtered, deleted, expired and hidden-relay rows', async () => {
    const r = await h.http('GET', `/api/chat/${streamId}/history?limit=100`);
    assert.strictEqual(r.status, 200, r.text);
    const shown = r.body.messages.map((m) => m.id);
    assert.deepStrictEqual(shown, [ids.kept, ids.visibleRelay, ids.native2], `only clean public lines (${JSON.stringify(r.body.messages.map((m) => m.message))})`);
    for (const gone of ['filtered', 'deleted', 'expired', 'hidden', 'hidden2', 'sitewide']) {
        assert.ok(!shown.includes(ids[gone]), `${gone} row never leaves history`);
    }
    // Cursor read (after_id) uses the same clean history.
    const cursor = await h.http('GET', `/api/chat/${streamId}/history?after_id=${ids.kept}&limit=100`);
    assert.strictEqual(cursor.status, 200, cursor.text);
    assert.deepStrictEqual(cursor.body.messages.map((m) => m.id), [ids.visibleRelay, ids.native2]);
    // Replay for VOD/clip playback is the same clean public history.
    const replay = await h.http('GET', `/api/chat/${streamId}/replay`);
    assert.strictEqual(replay.status, 200, replay.text);
    assert.deepStrictEqual(replay.body.messages.map((m) => m.id), [ids.kept, ids.visibleRelay, ids.native2], 'replay drops filtered/deleted/expired and hidden-relay rows');
});

t('a hide/unhide takes effect on the next read', async () => {
    await h.db.run("INSERT INTO hidden_relay_users (channel_id, platform, external_username, action, created_by) VALUES (?, 'twitch', 'Keep', 'hide', ?)", [channelId, streamer.id]);
    const hidden = await h.http('GET', `/api/chat/${streamId}/history?limit=100`);
    assert.deepStrictEqual(hidden.body.messages.map((m) => m.id), [ids.kept, ids.native2]);
    await h.db.run("DELETE FROM hidden_relay_users WHERE channel_id = ? AND platform = 'twitch' AND external_username = 'Keep'", [channelId]);
    const back = await h.http('GET', `/api/chat/${streamId}/history?limit=100`);
    assert.deepStrictEqual(back.body.messages.map((m) => m.id), [ids.kept, ids.visibleRelay, ids.native2]);
    const replayBack = await h.http('GET', `/api/chat/${streamId}/replay`);
    assert.deepStrictEqual(replayBack.body.messages.map((m) => m.id), [ids.kept, ids.visibleRelay, ids.native2], 'replay follows the hide/unhide');
});

t('unverifiable hidden-relay policy fails closed for relays, keeping native lines', async () => {
    // 1. The hidden_relay_users query fails: native lines stay, every relay line is suppressed (not only hidden ones).
    const realAll = h.db.all;
    h.db.all = async (sql, params) => {
        if (/hidden_relay_users/.test(String(sql))) throw new Error('policy db down');
        return realAll(sql, params);
    };
    try {
        const r = await h.http('GET', `/api/chat/${streamId}/history?limit=100`);
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.body.messages.map((m) => m.id), [ids.kept, ids.native2],
            'policy query failure suppresses all relays and keeps native lines');
        const replay = await h.http('GET', `/api/chat/${streamId}/replay`);
        assert.deepStrictEqual(replay.body.messages.map((m) => m.id), [ids.kept, ids.native2],
            'replay also fails closed for relays and keeps native lines');
    } finally { h.db.all = realAll; }

    // 2. No channel_id and the channel lookup fails: still fail closed for relays, keep native lines.
    const realGetChannel = h.ctx.getChannelByUserId;
    await h.db.run('UPDATE ctx_streams SET channel_id = NULL WHERE id = ?', [streamId]);
    h.ctx.getChannelByUserId = async () => { throw new Error('channel lookup down'); };
    try {
        const r = await h.http('GET', `/api/chat/${streamId}/history?limit=100`);
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.body.messages.map((m) => m.id), [ids.kept, ids.native2],
            'failed channel lookup fails closed for relays instead of using site-wide rules alone');
    } finally {
        h.ctx.getChannelByUserId = realGetChannel;
        await h.db.run('UPDATE ctx_streams SET channel_id = ? WHERE id = ?', [channelId, streamId]);
    }
    // With the policy readable again, the clean public history is back.
    const back = await h.http('GET', `/api/chat/${streamId}/history?limit=100`);
    assert.deepStrictEqual(back.body.messages.map((m) => m.id), [ids.kept, ids.visibleRelay, ids.native2]);
});

t.run(async () => { if (h) await h.close(); });
