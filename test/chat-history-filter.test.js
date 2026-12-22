'use strict';
// Task AB — GET /api/chat/:streamId/history drops is_filtered, deleted, expired and hidden-relay
// rows for every consumer itself, so Live's home preview and other callers need no local filter.
const assert = require('assert');
const { boot, suite } = require('./helpers');
const t = suite('chat-history-filter');
let h, streamer, viewer, other, staff, channelId, streamId;
const ids = {};

t('boot', async () => {
    h = await boot();
    streamer = h.addUser('hist-streamer', { role: 'streamer' });
    viewer = h.addUser('hist-viewer');
    other = h.addUser('hist-other');
    staff = h.addUser('hist-staff', { role: 'global_mod' });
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

t('serialized HTTP chat rows strip raw metadata internally and keep allowlisted public UI fields', async () => {
    const SUBJECT = 'usr_01J9CREAT0R0000000000000AA';
    const metadata = {
        thread_id: 'http-thread-secret', interaction_id: 'http-tip-secret', token: 'http-token-secret',
        credentials: { api_key: 'http-creds-secret' }, nested: { secret: 'http-nested-secret' },
        note: 'http-note-secret',
        translation: { from: 'ja', to: 'en', text: 'metaprobe translated', token: 'tr-token-secret' },
        vip_badge: { creator: SUBJECT, perk: 'subscriber-badge', name: 'VIP member', badge: 'subscriber', label: 'VIP', token: 'vip-token-secret' },
        sound: { command: 'honk', speed: 1.5, pitchShift: 2, pitch: 1, args: 'SOUND-ARGS-SECRET', secret: 'sound-secret' },
        soundboard: { soundId: '42', title: 'Board', sourceUrl: 'https://101soundboards.com/x', pitch: 1.1, speed: 1.2, secret: 'sb-secret' },
        clip_id: '77', title: 'Clip title', thumbnail_url: 'https://openvibe.media/t/c', duration: 12,
        creator: 'Clipper', creator_avatar: null, creator_color: '#ffffff', auto: false, clip_secret: 'clip-secret',
        rundown_episode: 9, url: 'https://openvibe.live/rundown/e/9',
    };
    const liveMeta = { kind: 'live_link', url: 'https://openvibe.live/@hist-streamer', name: 'Hist Streamer', username: 'hist-streamer',
        streamer_subject: SUBJECT, thumb: 'https://openvibe.live/api/thumbnails/first-500.jpg', title: 'Live now',
        thread_id: 'live-thread-secret', token: 'live-token-secret' };
    const donationMeta = { kind: 'donation', amount: 500, message: 'tip words', username: 'Tipper', user_id: viewer.id,
        avatar_url: 'https://openvibe.media/a', source: 'tips', interaction_id: 'global-tip-secret', paid_message: true,
        highlight_seconds: 4, test: true, thread_id: 'global-thread-secret', token: 'global-token-secret' };
    const goalMeta = { kind: 'goal-reached', goal_id: 12345, title: 'Goal', target: 1000, image: 'https://openvibe.media/g',
        media_type: 'image', by: 'Fan', token: 'goal-token-secret' };
    const deployMeta = { kind: 'deploy', deploys: 2, first_at: '2026-12-20T00:00:00.000Z', updated_at: '2026-12-20T01:00:00.000Z',
        commits: [{ hash: 'a'.repeat(40), short: 'aaaaaaa', date: '2026-12-20', subject: 'Safe change', secret: 'deploy-secret' }], token: 'deploy-token-secret' };
    const ts = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const insertProbe = async (message, meta, extra = {}) => {
        const cols = {
            stream_id: streamId, channel_user_id: streamer.id, user_id: viewer.id, username: viewer.username,
            message, message_type: 'chat', is_deleted: 0, is_filtered: 0, is_global: 0, metadata: JSON.stringify(meta), timestamp: ts, ...extra,
        };
        const keys = Object.keys(cols);
        const r = await h.db.run(`INSERT INTO chat_messages (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, keys.map((k) => cols[k]));
        return Number(r.lastInsertRowid);
    };
    const probeA = await insertProbe('metaprobe stream line', metadata);
    const probeB = await insertProbe('metaprobe global line', donationMeta, { stream_id: null, channel_user_id: null, user_id: null, username: 'Tipper', is_global: 1 });
    const probeC = await insertProbe('metaprobe live line', liveMeta, { message_type: 'system' });
    const probeD = await insertProbe('metaprobe goal line', goalMeta, { message_type: 'donation', user_id: null, username: 'Donation Goal', is_global: 1, stream_id: null, channel_user_id: null });
    const probeE = await insertProbe('metaprobe deploy line', deployMeta, { message_type: 'system', user_id: null, username: 'OpenVibe.Live', is_global: 1, stream_id: null, channel_user_id: null });
    const secrets = ['http-thread-secret', 'http-tip-secret', 'http-token-secret', 'http-creds-secret', 'http-nested-secret', 'http-note-secret',
        'tr-token-secret', 'vip-token-secret', 'SOUND-ARGS-SECRET', 'sound-secret', 'sb-secret', 'clip-secret',
        'live-thread-secret', 'live-token-secret', 'global-tip-secret', 'global-thread-secret', 'global-token-secret',
        'goal-token-secret', 'deploy-secret', 'deploy-token-secret', 'thread_id', 'interaction_id', 'credentials', 'api_key',
        'args', 'paid_message', 'highlight_seconds', 'recording_id'];
    const forbiddenKeys = new Set(['thread_id', 'interaction_id', 'token', 'credentials', 'api_key', 'secret', 'args', 'nested', 'note',
        'paid_message', 'highlight_seconds', 'test', 'source', 'goal_id', 'recording_id', 'parts', 'clip_secret', 'deploy_secret']);
    const checkWire = (label, body) => {
        const wire = JSON.stringify(body);
        for (const secret of secrets) assert.ok(!wire.includes(secret), `${label}: must not expose ${secret}`);
        const walk = (value) => {
            if (Array.isArray(value)) { for (const v of value) walk(v); return; }
            if (!value || typeof value !== 'object') return;
            if (typeof value.metadata === 'string') {
                const parsed = JSON.parse(value.metadata);
                const visit = (obj) => {
                    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
                    for (const key of Object.keys(obj)) {
                        assert.ok(!forbiddenKeys.has(key), `${label}: metadata key ${key} not allowlisted`);
                        visit(obj[key]);
                    }
                };
                visit(parsed);
            }
            for (const v of Object.values(value)) walk(v);
        };
        walk(body);
    };

    const routes = [
        ['/api/chat/search?q=metaprobe', { token: staff.token }, body => body.messages],
        [`/api/chat/user/${viewer.id}/history?limit=100`, { token: staff.token }, body => body.messages],
        ['/api/chat/global/history?limit=100', {}, body => body.messages],
        ['/api/chat/global/search?q=metaprobe', {}, body => body.messages],
        [`/api/chat/${streamId}/history?limit=100`, {}, body => body.messages],
        [`/api/chat/channel/${streamer.id}/history?limit=100`, {}, body => body.messages],
        [`/api/chat/${streamId}/replay`, {}, body => body.messages],
        [`/api/chat/admin/logs?streamId=${streamId}&limit=200`, { token: streamer.token }, body => body.rows],
        [`/api/chat/admin/logs/export?streamId=${streamId}&format=json`, { token: streamer.token }, body => body],
    ];
    const responses = {};
    for (const [path, opts, pick] of routes) {
        const r = await h.http('GET', path, opts);
        assert.strictEqual(r.status, 200, `${path}: ${r.text}`);
        checkWire(path, r.body);
        responses[path] = pick(r.body);
    }
    const findA = (rows) => rows.find((m) => Number(m.id) === probeA);
    const streamRow = findA(responses[`/api/chat/${streamId}/history?limit=100`]);
    assert.ok(streamRow, 'stream history includes the metadata probe row');
    const safeA = JSON.parse(streamRow.metadata);
    assert.deepStrictEqual(safeA.translation, { from: 'ja', to: 'en', text: 'metaprobe translated' });
    assert.deepStrictEqual(safeA.vip_badge, { creator: SUBJECT, perk: 'subscriber-badge', name: 'VIP member', badge: 'subscriber', label: 'VIP' });
    assert.deepStrictEqual(safeA.sound, { command: 'honk', speed: 1.5, pitchShift: 2, pitch: 1 });
    assert.deepStrictEqual(safeA.soundboard, { soundId: '42', title: 'Board', sourceUrl: 'https://101soundboards.com/x', pitch: 1.1, speed: 1.2 });
    assert.strictEqual(safeA.clip_id, '77');
    assert.strictEqual(safeA.title, 'Clip title');
    assert.strictEqual(safeA.rundown_episode, 9);
    assert.strictEqual(safeA.url, 'https://openvibe.live/rundown/e/9');
    const globalRowB = responses['/api/chat/global/history?limit=100'].find((m) => Number(m.id) === probeB);
    assert.deepStrictEqual(JSON.parse(globalRowB.metadata), {
        kind: 'donation', amount: 500, message: 'tip words', username: 'Tipper', user_id: viewer.id, avatar_url: 'https://openvibe.media/a',
    });
    const globalRowD = responses['/api/chat/global/history?limit=100'].find((m) => Number(m.id) === probeD);
    assert.deepStrictEqual(JSON.parse(globalRowD.metadata), {
        kind: 'goal-reached', title: 'Goal', target: 1000, image: 'https://openvibe.media/g', media_type: 'image', by: 'Fan',
    });
    const globalRowE = responses['/api/chat/global/history?limit=100'].find((m) => Number(m.id) === probeE);
    assert.deepStrictEqual(JSON.parse(globalRowE.metadata), {
        kind: 'deploy', commits: [{ hash: 'a'.repeat(40), short: 'aaaaaaa', date: '2026-12-20', subject: 'Safe change' }],
        deploys: 2, first_at: '2026-12-20T00:00:00.000Z', updated_at: '2026-12-20T01:00:00.000Z',
    });
    // The sanitized live card data is still usable by the Global card renderer.
    const { eventOf } = require('../server/web/event-cards');
    const liveRow = responses['/api/chat/global/history?limit=100'].find((m) => Number(m.id) === probeC);
    const card = eventOf(liveRow);
    assert.strictEqual(card && card.kind, 'live');
    assert.strictEqual(card.url, 'https://openvibe.live/@hist-streamer');
    assert.strictEqual(card.title, 'Hist Streamer is live');
    assert.strictEqual(card.sub, 'Live now');
    // Search/user-history rows are sanitized too (and carry the same allowlisted fields).
    assert.deepStrictEqual(JSON.parse(findA(responses['/api/chat/search?q=metaprobe']).metadata), safeA);
    assert.deepStrictEqual(JSON.parse(findA(responses[`/api/chat/user/${viewer.id}/history?limit=100`]).metadata), safeA);
    // No public metadata remains when a sidecar is absent or stripped, but mixed-version callers
    // still see a nullable field; nested decorations are sanitized the same way.
    const { sanitizePublicMetadata, publicRows } = require('../server/chat/public-rows');
    assert.strictEqual(sanitizePublicMetadata('{bad json'), null);
    assert.strictEqual(sanitizePublicMetadata(JSON.stringify({ thread_id: 'only-secret', token: 'tok-secret', note: 'x' })), null);
    const nullable = publicRows([
        { id: 10, metadata: null }, { id: 11, metadata: '{bad json' },
        { id: 12, metadata: JSON.stringify({ note: 'internal-only' }) },
        { id: 13 },
    ]);
    assert.deepStrictEqual(nullable, [
        { id: 10, metadata: null }, { id: 11, metadata: null }, { id: 12, metadata: null }, { id: 13 },
    ]);
    const decorated = publicRows([{ id: 1, metadata: JSON.stringify({ token: 'late-secret', sound: { command: 'ok', args: 'late-args' } }),
        reply_to: { id: 2, metadata: JSON.stringify({ thread_id: 'nested-thread', translation: { from: 'en', to: 'es', text: 'hola' } }) } }]);
    assert.deepStrictEqual(JSON.parse(decorated[0].metadata), { sound: { command: 'ok' } });
    assert.deepStrictEqual(JSON.parse(decorated[0].reply_to.metadata), { translation: { from: 'en', to: 'es', text: 'hola' } });
    const decoratedWire = JSON.stringify(decorated);
    assert.ok(!decoratedWire.includes('late-secret') && !decoratedWire.includes('late-args') && !decoratedWire.includes('nested-thread'));
    await h.db.run("DELETE FROM chat_messages WHERE message LIKE 'metaprobe %'");
});

t.run(async () => { if (h) await h.close(); });
