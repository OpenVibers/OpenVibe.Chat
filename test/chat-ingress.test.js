'use strict';

const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('chat-ingress');
let h, streamer, viewer, streamId, channelId, room, globalRoom;
const CAPS = {
    messages: 'chat.message.send', events: 'chat.event.publish', moderation: 'chat.moderation.write',
    invalidate: 'chat.cache.invalidate', presence: 'chat.presence.read',
};
const post = (family, body, token = h.serviceToken([CAPS[family]]), headers) =>
    h.http('POST', `/internal/chat/${family}`, { body, token, headers });

t('boot', async () => {
    h = await boot();
    streamer = h.addUser('ingress-streamer', { role: 'streamer' });
    viewer = h.addUser('ingress_viewer');
    channelId = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channelId);
    await h.ctx.sync();
    room = await h.ws({ token: viewer.token, stream: streamId });
    room.sendJson({ type: 'join', streamId, token: viewer.token });
    await room.next((m) => m.type === 'auth');
    globalRoom = await h.ws();
    globalRoom.sendJson({ type: 'join' });
    await globalRoom.next((m) => m.type === 'auth');
});

t('each route requires its own service capability and loopback', async () => {
    for (const family of ['messages', 'events', 'moderation', 'invalidate']) {
        assert.strictEqual((await h.http('POST', `/internal/chat/${family}`, { body: {} })).status, 401);
        assert.strictEqual((await post(family, {}, h.serviceToken(['chat.presence.read']))).status, 403);
        assert.strictEqual((await post(family, {}, h.serviceToken([CAPS[family]], { aud: 'openvibe.live' }))).status, 401);
        assert.strictEqual((await post(family, {}, h.serviceToken([CAPS[family]]), { 'X-Forwarded-For': '1.2.3.4' })).status, 403);
    }
    assert.strictEqual((await h.http('GET', '/internal/chat/presence')).status, 401);
    assert.strictEqual((await h.http('GET', '/internal/chat/presence', { token: h.serviceToken(['chat.message.send']) })).status, 403);
    // A message sender cannot publish events, moderate or invalidate, nor a bridge writer use the narrow routes.
    for (const family of ['events', 'moderation', 'invalidate']) {
        assert.strictEqual((await post(family, {}, h.serviceToken(['chat.message.send']))).status, 403);
        assert.strictEqual((await post(family, {}, h.serviceToken(['chat.live_bridge.write']))).status, 403);
    }
    assert.strictEqual((await post('messages', {}, h.serviceToken(['chat.live_bridge.write']))).status, 403);
});

// 12-28, the owner, on links from another site's chat: "why isnt there previews / rich embed ... when people link youtube shit".
t('a relayed line gets its link card, and the same address again keeps its line without a second card', async () => {
    const previews = require('../server/chat/link-previews');
    previews._reset();
    previews._setLookup((host, options, callback) => callback(null, [{ address: '93.184.216.34', family: 4 }]));
    previews._setRequest(async (url) => (url.startsWith('https://www.youtube.com/oembed?')
        ? { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'You Wanna See My Hands', author_name: 'Viper', provider_name: 'YouTube' }) }
        : { status: 404, headers: {}, body: '' }));
    try {
        const line = (key, message, extra = {}) => post('messages', { key: `ingress:card:${key}`, stream_id: streamId, username: '[Twitch] Patrick', message, source_platform: 'twitch', ...extra });
        const first = await line(1, 'https://www.youtube.com/watch?v=GTt0jfKBz00');
        const card = await room.next((m) => m.type === 'chat_embeds' && m.id === first.body.id);
        assert.strictEqual(card.embeds[0].title, 'You Wanna See My Hands');
        assert.strictEqual(card.embeds[0].kind, 'video');
        const again = await line(2, 'play this https://www.youtube.com/watch?v=GTt0jfKBz00');
        const other = await line(3, 'and https://www.youtube.com/watch?v=ku9uWADOi5w');
        const filtered = await line(4, 'https://www.youtube.com/watch?v=wE3svJxtND0', { frame: { filtered: true } });
        await room.next((m) => m.type === 'chat_embeds' && m.id === other.body.id);
        await previews.idle();
        assert.deepStrictEqual(await previews.embedsOf('chat', again.body.id), [], 'one card for one address');
        assert.deepStrictEqual(await previews.embedsOf('chat', filtered.body.id), [], 'none for a filtered line');
        assert.ok(!room.all.some((m) => m.type === 'chat_embeds' && [again.body.id, filtered.body.id].includes(m.id) && m.embeds.length));
        const history = await h.http('GET', `/api/chat/${streamId}/history`, { token: viewer.token });
        assert.strictEqual(history.body.messages.find((m) => m.id === first.body.id).embeds[0].title, 'You Wanna See My Hands', 'and history has it');
    } finally { previews._reset(); }
});

let messageId;
t('messages persist once, broadcast with the real id, and mirror', async () => {
    const body = { key: 'ingress:line:1', stream_id: streamId, user_id: viewer.id, username: viewer.username, message: 'owned ingress line', mirror: true };
    const r = await post('messages', body);
    assert.strictEqual(r.status, 200, r.text);
    messageId = r.body.id;
    assert.ok(messageId > 0);
    assert.strictEqual((await room.next((m) => m.type === 'chat' && m.message === body.message)).id, messageId);
    assert.strictEqual((await globalRoom.next((m) => m.type === 'chat' && m.message === body.message)).id, messageId);
    assert.strictEqual((await h.db.getChatMessageById(messageId)).message, body.message);
    const received = room.all.filter((m) => m.type === 'chat' && m.id === messageId).length;
    const retry = await post('messages', body);
    assert.strictEqual(retry.body.id, messageId);
    assert.strictEqual((await post('messages', { message: body.message, username: body.username, user_id: body.user_id, stream_id: body.stream_id, mirror: true, key: body.key })).body.id, messageId);
    assert.strictEqual((await h.db.get('SELECT COUNT(*) AS n FROM chat_messages WHERE message = ?', [body.message])).n, 1);
    await h.sleep(300);
    assert.strictEqual(room.all.filter((m) => m.type === 'chat' && m.id === messageId).length, received);
    assert.strictEqual((await post('messages', { ...body, message: 'changed' })).status, 409);
    assert.strictEqual((await post('messages', { ...body, key: 'ingress:bad:1', frame: { type: 'delete-messages' } })).status, 400);
    assert.strictEqual((await post('messages', { ...body, key: 'ingress:bad:2', frame: { profile_color: 'red;}' } })).status, 400);
    assert.strictEqual((await post('messages', { ...body, key: 'ingress:bad:3', frame: { role: 'superuser' } })).status, 400);
    assert.strictEqual((await post('messages', { ...body, key: 'ingress:bad:4', frame: { is_ai: 'yes' } })).status, 400);
});

t('relayed and AI lines keep their colour, role and threading', async () => {
    const body = { key: 'ingress:relay-line:1', stream_id: streamId, username: 'twitch:outside', message: 'relayed reply',
        source_platform: 'twitch', reply_to_id: messageId, is_global: false, auto_delete_at: new Date(Date.now() + 600e3).toISOString(),
        frame: { role: 'external', profile_color: '#33aaff', avatar_url: 'https://example.test/a.png', is_ai: false, filtered: false, core_username: 'outside' } };
    const r = await post('messages', body);
    assert.strictEqual(r.status, 200, r.text);
    const frame = await room.next((m) => m.type === 'chat' && m.id === r.body.id);
    assert.strictEqual(frame.role, 'external');
    assert.strictEqual(frame.profile_color, '#33aaff');
    assert.strictEqual(frame.reply_to_id, messageId);
    assert.strictEqual(frame.is_global, false);
    assert.strictEqual(frame.auto_delete_at, body.auto_delete_at);
    assert.strictEqual(frame.core_username, 'outside');
});

t('public live chat uses the history metadata shape in every ordinary room', async () => {
    const siblingId = h.addStream(streamer.id, channelId, { title: 'Second fixture slot' });
    await h.ctx.sync();
    const sibling = await h.ws({ stream: siblingId });
    const channel = await h.ws();
    sibling.sendJson({ type: 'join', streamId: siblingId });
    channel.sendJson({ type: 'join', channelUserId: streamer.id });
    await Promise.all([sibling.next(m => m.type === 'auth'), channel.next(m => m.type === 'auth')]);

    const receive = (socket, id, extra = () => true) => socket.next(m => m.type === 'chat' && m.id === id && extra(m));
    const soundMeta = {
        sound: { command: 'chime', speed: '1.25', pitchShift: '-2', emoteCode: 'bell' },
        soundboard: { soundId: 'bell-1', title: 'Bell', sourceUrl: 'https://example.test/bell', speed: '1.25' },
        roster_note: 'inert fixture annotation',
    };
    const soundPublic = {
        sound: { command: 'chime', speed: 1.25, pitchShift: -2, emoteCode: 'bell' },
        soundboard: { soundId: 'bell-1', title: 'Bell', sourceUrl: 'https://example.test/bell', speed: 1.25 },
    };
    const aiMeta = { translation: { from: 'fr', to: 'en', text: 'A quiet river' }, bot: 1, roster_note: 'fixture narrator' };
    const aiPublic = { translation: aiMeta.translation };
    const liveCard = { kind: 'live_link', title: 'Paper boats', name: 'Fixture', url: 'https://example.test/watch' };
    const offlineCard = { ...liveCard, title: 'One channel card', roster_note: 'inert fixture annotation' };
    const donation = { kind: 'donation', amount: '17', username: 'Fixture', message: 'Nice stream' };

    try {
        const live = await post('messages', {
            key: 'ingress:projection:ai', stream_id: streamId, channel_user_id: streamer.id, username: 'FixtureNarrator',
            message: 'A quiet river with paper boats', source_platform: 'ai', mirror: true,
            metadata: aiMeta, frame: { is_ai: true, is_bot: true, profile_color: '#335577' },
        });
        assert.strictEqual(live.status, 200, live.text);
        const liveFrames = await Promise.all([
            receive(room, live.body.id), receive(channel, live.body.id), receive(globalRoom, live.body.id),
            receive(sibling, live.body.id, m => m.cross_stream === true),
        ]);
        for (const frame of liveFrames) {
            assert.deepStrictEqual(frame.metadata, aiPublic, 'AI line carries exactly the public translation');
            assert.strictEqual(frame.is_ai, true);
            assert.strictEqual(frame.is_bot, true);
            assert.strictEqual(frame.source_platform, 'ai');
            assert.strictEqual(frame.profile_color, '#335577');
        }
        assert.strictEqual(liveFrames[2].source_stream_id, streamId, 'Global keeps its live source chip');
        assert.strictEqual(liveFrames[3].source_stream_id, streamId, 'the sibling forward keeps its source slot');
        const history = await h.http('GET', '/api/chat/global/history');
        const historyRow = history.body.messages.find(m => m.id === live.body.id);
        assert.deepStrictEqual(JSON.parse(historyRow.metadata), aiPublic, 'live and ordinary HTTP share the same projected fields');
        assert.strictEqual(historyRow.source_platform, 'ai', 'history keeps the public AI provenance label');
        const mark = require('openvibe-shared/chat-ai-mark');
        assert.ok(mark.isMessage(historyRow) && liveFrames.every(mark.isMessage), 'the released shared client recognizes both live and historical AI rows');
        const stored = await h.db.get('SELECT metadata FROM chat_messages WHERE id = ?', [live.body.id]);
        assert.deepStrictEqual(typeof stored.metadata === 'string' ? JSON.parse(stored.metadata) : stored.metadata, aiMeta, 'the normal private write is not changed');

        const offline = await post('messages', {
            key: 'ingress:projection:offline', channel_user_id: streamer.id, username: 'FixtureService',
            message: 'Fixture channel announcement', message_type: 'system', metadata: offlineCard, mirror: true,
        });
        assert.strictEqual(offline.status, 200, offline.text);
        const [channelFrame, mirrorFrame] = await Promise.all([receive(channel, offline.body.id), receive(globalRoom, offline.body.id)]);
        const cardPublic = { ...liveCard, title: 'One channel card' };
        assert.deepStrictEqual(channelFrame.metadata, cardPublic);
        assert.deepStrictEqual(mirrorFrame.metadata, cardPublic);
        assert.strictEqual(mirrorFrame.stream_channel, streamer.username, 'channel-only mirror keeps its source chip');
        const { eventOf, cardHtml } = require('../server/web/event-cards');
        const card = eventOf(mirrorFrame);
        assert.strictEqual(card.kind, 'live');
        assert.match(cardHtml(card), /One channel card/);

        const global = await post('messages', {
            key: 'ingress:projection:global', username: 'FixtureDonor', message: 'A fixture donation line',
            message_type: 'donation', metadata: donation,
        });
        assert.strictEqual(global.status, 200, global.text);
        const direct = await receive(globalRoom, global.body.id);
        assert.deepStrictEqual(direct.metadata, { ...donation, amount: 17 }, 'direct Global normalizes the public amount');
        assert.strictEqual(direct.message_type, 'donation');

        for (const message_type of ['channel-sound', 'soundboard']) {
            const sound = await post('messages', {
                key: 'ingress:projection:' + message_type, stream_id: streamId, username: 'FixtureSound',
                message: 'A short fixture sound', metadata: soundMeta, message_type, mirror: true,
            });
            assert.strictEqual(sound.status, 200, sound.text);
            for (const frame of await Promise.all([receive(room, sound.body.id), receive(globalRoom, sound.body.id)])) {
                assert.strictEqual(frame.message_type, message_type);
                assert.deepStrictEqual(frame.metadata, soundPublic);
            }
        }
    } finally {
        sibling.close();
        channel.close();
    }
});

t('public socket serializers keep a legacy metadata string and do not rewrite other protocols', async () => {
    const stored = JSON.stringify({ sound: { command: 'bell', speed: '1.25' }, note: 'inert fixture annotation' });
    const shape = { type: 'chat', id: 90004, message: 'A fixture sound', metadata: stored,
        reply_to: { id: 90003, metadata: { translation: { text: 'Previous line' }, note: 'inert fixture annotation' } } };
    const expected = { sound: { command: 'bell', speed: 1.25 } };
    await h.chatServer.broadcastToStream(streamId, shape);
    const latest = await room.next(m => m.id === shape.id);
    assert.strictEqual(typeof latest.metadata, 'string', 'legacy clients still receive string metadata on stored frames');
    assert.deepStrictEqual(JSON.parse(latest.metadata), expected);
    assert.deepStrictEqual(latest.reply_to.metadata, { translation: { text: 'Previous line' } });
    assert.strictEqual(shape.metadata, stored);
    assert.strictEqual(shape.reply_to.metadata.note, 'inert fixture annotation', 'serialization does not mutate a shared input frame');

    await h.chatServer.broadcastToOwnerStreams(streamer.id, { ...shape, id: 90005 });
    assert.deepStrictEqual(JSON.parse((await room.next(m => m.id === 90005)).metadata), expected);
    await h.chatServer.broadcastAll({ ...shape, id: 90006 });
    assert.deepStrictEqual(JSON.parse((await globalRoom.next(m => m.id === 90006)).metadata), expected);

    const unrelated = { type: 'vibe-coding', managed_stream_id: 31, event: { id: 'ordinary-stage', metadata: { display: 'fixture step' } } };
    await h.chatServer.broadcastToStream(streamId, unrelated);
    const { __taken, ...received } = await room.next(m => m.type === unrelated.type && m.event?.id === unrelated.event.id);
    assert.deepStrictEqual(received, unrelated);
});

t('a filtered ingress frame persists is_filtered=1 while an ordinary line stays 0', async () => {
    const filtered = await post('messages', {
        key: 'ingress:filtered:1', stream_id: streamId, user_id: viewer.id, username: viewer.username,
        message: 'already ******** line', frame: { filtered: true },
    });
    assert.strictEqual(filtered.status, 200, filtered.text);
    const frame = await room.next((m) => m.type === 'chat' && m.id === filtered.body.id);
    assert.strictEqual(frame.filtered, true);
    assert.strictEqual(Number((await h.db.get('SELECT is_filtered FROM chat_messages WHERE id = ?', [filtered.body.id])).is_filtered), 1);
    const clean = await post('messages', {
        key: 'ingress:filtered:clean', stream_id: streamId, user_id: viewer.id, username: viewer.username,
        message: 'clean ingress line', frame: { filtered: false },
    });
    assert.strictEqual(clean.status, 200, clean.text);
    assert.strictEqual(Number((await h.db.get('SELECT is_filtered FROM chat_messages WHERE id = ?', [clean.body.id])).is_filtered), 0);
});

t('Twitch bans suppress live messages and every public history surface', async () => {
    const insert = async (scope, username) => h.db.run(
        "INSERT INTO hidden_relay_users (channel_id, platform, external_username, action, created_by) VALUES (?, 'twitch', ?, 'ban', ?)",
        [scope, username, streamer.id]);
    const unrelated = h.addUser('relay-other-channel');
    const otherChannel = h.addChannel(unrelated.id);
    await h.ctx.sync();
    await insert(null, 'relay-sitewide');
    await insert(channelId, 'relay-channel');
    await insert(otherChannel, 'relay-allowed');

    const send = async (key, name) => post('messages', {
        key: `ingress:relay-moderation:${key}`, stream_id: streamId, source_platform: 'twitch', mirror: true,
        username: `[Twitch] ${name}`, message: `relay fixture ${key}`, frame: { role: 'external' },
    });
    const hidden = [await send('sitewide', 'Relay-Sitewide'), await send('channel', 'Relay-Channel')];
    const allowed = await send('allowed', 'Relay-Allowed');
    for (const r of [...hidden, allowed]) assert.strictEqual(r.status, 200, r.text);
    for (const socket of [room, globalRoom]) {
        await socket.next(m => m.type === 'chat' && m.id === allowed.body.id);
        for (const r of hidden) assert.ok(!socket.all.some(m => m.type === 'chat' && m.id === r.body.id), 'banned relay is not delivered');
    }
    for (const path of [
        `/${streamId}/history`, `/channel/${streamer.id}/history`, '/global/history',
        `/${streamId}/replay`, '/global/search?q=relay%20fixture',
    ]) {
        const read = async (url) => {
            const response = await h.http('GET', `/api/chat${url}`);
            assert.strictEqual(response.status, 200, response.text);
            return response.body.messages.map(m => m.id);
        };
        for (const url of path.endsWith('/history') ? [path, `${path}?after_id=${hidden[0].body.id - 1}`] : [path]) {
            const ids = await read(url);
            assert.ok(ids.includes(allowed.body.id), `allowed control in ${url}`);
            for (const r of hidden) assert.ok(!ids.includes(r.body.id), `banned relay absent from ${url}`);
        }
    }
    // A moderation change must take effect without a new message invalidating the page memo.
    await insert(null, 'relay-allowed');
    for (const path of ['/api/chat/global/history', `/api/chat/channel/${streamer.id}/history`]) {
        const response = await h.http('GET', path);
        assert.strictEqual(response.status, 200, response.text);
        assert.ok(!response.body.messages.some(m => m.id === allowed.body.id), `warm page honors new ban in ${path}`);
    }
});

t('first-chat records use the keys the welcome checks read; only chat lines use one up', async () => {
    const keys = async () => (await h.db.all('SELECT chatter_key FROM stream_first_chats WHERE channel_user_id = ?', [streamer.id])).map((r) => r.chatter_key);
    assert.ok((await keys()).includes(`user:${viewer.id}`));
    assert.ok((await keys()).includes('ext:twitch:outside'));
    assert.strictEqual(await h.db.isFirstChatInChannel(`user:${viewer.id}`, streamer.id), false);
    const donor = h.addUser('ingress-donor');
    await h.ctx.sync();
    const donation = await post('messages', { key: 'ingress:first:donation', stream_id: streamId, user_id: donor.id, username: donor.username, message: 'donated 5', message_type: 'donation' });
    assert.strictEqual(donation.status, 200, donation.text);
    assert.ok(!(await keys()).includes(`user:${donor.id}`));
    const anon = await post('messages', { key: 'ingress:first:anon', stream_id: streamId, anon_id: 'anon-first-1', username: 'anon-first-1', message: 'hi' });
    assert.strictEqual(anon.status, 200, anon.text);
    assert.ok((await keys()).includes('anon:anon-first-1'));
    const explicit = await post('messages', { key: 'ingress:first:explicit', stream_id: streamId, username: 'Bot', message: 'hello', message_type: 'system', first_chat_key: 'ext:kick:someone' });
    assert.strictEqual(explicit.status, 200, explicit.text);
    assert.ok((await keys()).includes('ext:kick:someone'));
    assert.strictEqual((await post('messages', { key: 'ingress:first:bad', stream_id: streamId, username: 'Bot', message: 'x', first_chat_key: '42' })).status, 400);
});

t('a retry while another process holds the delivery claim is told to retry', async () => {
    const body = { key: 'ingress:claim:1', stream_id: streamId, username: 'ClaimBot', message: 'claimed line' };
    const r = await post('messages', body);
    assert.strictEqual(r.status, 200, r.text);
    await h.db.run('UPDATE chat_ingress_applied SET delivered = 2, delivery_claimed_at = ? WHERE key = ?', [Date.now(), body.key]);
    assert.strictEqual((await post('messages', body)).status, 503);
    await h.db.run('UPDATE chat_ingress_applied SET delivery_claimed_at = ? WHERE key = ?', [Date.now() - 10 * 60_000, body.key]);
    const reclaimed = await post('messages', body);
    assert.strictEqual(reclaimed.status, 200, reclaimed.text);
    assert.strictEqual(reclaimed.body.id, r.body.id);
    await h.sleep(300);
    assert.strictEqual(room.all.filter((m) => m.type === 'chat' && m.id === r.body.id).length, 2);
    assert.strictEqual(Number((await h.db.get('SELECT delivered FROM chat_ingress_applied WHERE key = ?', [body.key])).delivered), 1);
});

t('DM mode persists and delivers to the recipient', async () => {
    const body = { key: 'ingress:dm:1', user_id: streamer.id, dm: { to_user_id: viewer.id }, username: streamer.username, message: 'private ingress line' };
    const r = await post('messages', body);
    assert.strictEqual(r.status, 200, r.text);
    const frame = await room.next((m) => m.type === 'dm' && m.message?.message === body.message);
    assert.strictEqual(frame.message.id, r.body.id);
    assert.strictEqual(frame.message.sender_id, streamer.id);
    assert.strictEqual(frame.message.username, streamer.username);
    assert.ok(frame.message.created_at);
    assert.ok('profile_color' in frame.message && !('sender_subject_id' in frame.message));
    assert.strictEqual((await post('messages', { ...body, key: 'ingress:dm:blank', message: '   ' })).status, 400);
    assert.strictEqual((await h.db.get('SELECT message FROM dm_messages WHERE id = ?', [r.body.id])).message, body.message);
    assert.strictEqual((await post('messages', body)).body.id, r.body.id);
    await h.db.run('INSERT INTO dm_blocks (blocker_id, blocked_id) VALUES (?, ?)', [viewer.id, streamer.id]);
    assert.strictEqual((await post('messages', { ...body, key: 'ingress:dm:blocked' })).status, 403);
    assert.strictEqual((await h.db.get('SELECT COUNT(*) AS n FROM dm_messages WHERE message = ?', [body.message])).n, 1);
    await h.db.run('DELETE FROM dm_blocks WHERE blocker_id = ? AND blocked_id = ?', [viewer.id, streamer.id]);
});

t('optional TTS uses the persisted message id as its queue key', async () => {
    const original = h.chatServer.synthesizeAndBroadcastTTS;
    let args;
    h.chatServer.synthesizeAndBroadcastTTS = async (...received) => { args = received; };
    try {
        const r = await post('messages', { key: 'ingress:tts:1', stream_id: streamId, username: 'TTSBot', message: 'read this line', tts: { voice: 'en-US' } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(args[0], streamId);
        assert.strictEqual(args[2], 'read this line');
        assert.strictEqual(args[7], `m${r.body.id}`);
        assert.strictEqual((await post('messages', { key: 'ingress:tts:1', stream_id: streamId, username: 'TTSBot', message: 'read this line', tts: { voice: 'en-US' } })).body.id, r.body.id);
    } finally { h.chatServer.synthesizeAndBroadcastTTS = original; }
});

t('events validate targets and frame types, then publish once', async () => {
    const body = { key: 'ingress:event:1', target: { kind: 'stream', id: streamId }, frame: { type: 'system', message: 'ingress notice' } };
    assert.strictEqual((await post('events', body)).status, 200);
    await room.next((m) => m.type === 'system' && m.message === body.frame.message);
    const received = room.all.filter((m) => m.type === 'system' && m.message === body.frame.message).length;
    assert.strictEqual((await post('events', body)).status, 200);
    await h.sleep(300);
    assert.strictEqual(room.all.filter((m) => m.type === 'system' && m.message === body.frame.message).length, received);
    assert.strictEqual((await post('events', { ...body, key: 'ingress:event:bad', frame: { type: 'chat', message: 'injected' } })).status, 400);
    assert.strictEqual((await post('events', { ...body, key: 'ingress:event:bad2', target: { kind: 'stream' } })).status, 400);
});

t('the transient news card reaches a stream and is never saved', async () => {
    const frame = { type: 'chat', message_type: 'news', username: 'News', message: 'ingress headline', url: 'https://example.test/n',
        news_source: 'wire', timestamp: new Date().toISOString(), source_platform: 'news', system: true };
    const r = await post('events', { key: 'ingress:news:1', target: { kind: 'stream', id: streamId }, frame });
    assert.strictEqual(r.status, 200, r.text);
    const got = await room.next((m) => m.type === 'chat' && m.message === frame.message);
    assert.strictEqual(got.message_type, 'news');
    assert.strictEqual(got.url, frame.url);
    assert.strictEqual((await h.db.get('SELECT COUNT(*) AS n FROM chat_messages WHERE message = ?', [frame.message])).n, 0);
    for (const [key, bad] of [
        ['global', { target: { kind: 'global' }, frame }],
        ['type', { target: { kind: 'stream', id: streamId }, frame: { ...frame, message_type: 'chat' } }],
        ['url', { target: { kind: 'stream', id: streamId }, frame: { ...frame, url: 'x'.repeat(501) } }],
        ['extra', { target: { kind: 'stream', id: streamId }, frame: { ...frame, user_id: viewer.id } }],
        ['platform', { target: { kind: 'stream', id: streamId }, frame: { ...frame, source_platform: 'twitch' } }],
        ['time', { target: { kind: 'stream', id: streamId }, frame: { ...frame, timestamp: 'soon' } }],
    ]) assert.strictEqual((await post('events', { key: `ingress:news:bad:${key}`, ...bad })).status, 400, key);
});

t('bad input and missing rows are refused with a 4xx, never a retryable 503', async () => {
    assert.strictEqual((await post('events', { key: 'ingress:4xx:stream', target: { kind: 'stream', id: 987654 }, frame: { type: 'system', message: 'nobody' } })).status, 404);
    assert.strictEqual((await post('events', { key: 'ingress:4xx:alert', target: { kind: 'channel', id: streamer.id }, frame: { type: 'alert', streamerId: streamer.id, streamId: 'x', kind: 'goal' } })).status, 400);
    assert.strictEqual((await post('messages', { key: 'ingress:4xx:line', stream_id: 987654, username: 'Bot', message: 'nowhere' })).status, 404);
    assert.strictEqual((await post('moderation', { key: 'ingress:4xx:by', action: 'delete-message', id: 1, deleted_by: { id: 1 } })).status, 400);
    assert.strictEqual((await post('moderation', { key: 'ingress:4xx:noid', action: 'delete-message', deleted_by: 'mod' })).status, 400);
    assert.strictEqual((await post('moderation', { key: 'ingress:4xx:nouser', action: 'delete-user-messages', stream_id: streamId })).status, 400);
    assert.strictEqual((await post('moderation', { key: 'ingress:4xx:reason', action: 'relay-hide', channel_id: channelId, platform: 'twitch', external_username: 'x', reason: 5 })).status, 400);
    const dmBody = { key: 'ingress:4xx:dm', user_id: streamer.id, dm: { to_user_id: viewer.id }, username: streamer.username, message: 'soon gone' };
    const sent = await post('messages', dmBody);
    assert.strictEqual(sent.status, 200, sent.text);
    await h.db.run('UPDATE chat_ingress_applied SET delivered = 0 WHERE key = ?', [dmBody.key]);
    await h.db.run('DELETE FROM dm_messages WHERE id = ?', [sent.body.id]);
    const retry = await post('messages', dmBody);
    assert.strictEqual(retry.status, 200, retry.text);
    assert.strictEqual(retry.body.id, sent.body.id);
});

t('media and redemption frames reach their streams', async () => {
    const media = { key: 'ingress:media:1', target: { kind: 'owner-streams', id: streamer.id }, frame: { type: 'media_queue_update', state: { queue: [] }, timestamp: new Date().toISOString() } };
    assert.strictEqual((await post('events', media)).status, 200);
    await room.next((m) => m.type === 'media_queue_update' && Array.isArray(m.state.queue));
    assert.strictEqual((await post('events', { ...media, key: 'ingress:media:bad', target: { kind: 'stream', id: streamId } })).status, 400);
    assert.strictEqual((await post('events', { ...media, key: 'ingress:media:bad2', frame: { type: 'media_now_playing', request: 'x' } })).status, 400);
    const redemption = { key: 'ingress:redeem:1', target: { kind: 'stream', id: streamId }, frame: { type: 'redemption', username: viewer.username, reward_title: 'Hydrate', reward_icon: null, reward_color: '#fff', cost: 100, user_input: '' } };
    assert.strictEqual((await post('events', redemption)).status, 200);
    await room.next((m) => m.type === 'redemption' && m.reward_title === 'Hydrate');
});

t('Live\'s retired call and vibe-coding frames are refused and reach nobody', async () => {
    const seen = { room: room.all.length, global: globalRoom.all.length };
    const call = { channelId: 'room-abc', channelName: 'Call', fromUserId: streamer.id, fromUsername: streamer.username, fromDisplayName: 'Streamer', fromAvatarUrl: null, createdAt: Date.now() };
    const retired = [
        { key: 'ingress:retired:voice-channels', target: { kind: 'all' }, frame: { type: 'voice-channels', channels: [] } },
        { key: 'ingress:retired:vibe-coding', target: { kind: 'stream', id: streamId }, frame: { type: 'vibe-coding', managed_stream_id: 7, slot_slug: 'main', delay_ms: 0, event: { kind: 'edit', id: 'retired-step' } } },
        { key: 'ingress:retired:vc-call-invite', target: { kind: 'user', id: viewer.id }, frame: { type: 'vc-call-invite', ...call } },
        { key: 'ingress:retired:vc-call-response', target: { kind: 'user', id: viewer.id }, frame: { type: 'vc-call-response', ...call, status: 'accepted' } },
        // The same frames at another audience are refused too: the type itself is retired.
        { key: 'ingress:retired:invite-stream', target: { kind: 'stream', id: streamId }, frame: { type: 'vc-call-invite', ...call } },
        { key: 'ingress:retired:vibe-all', target: { kind: 'all' }, frame: { type: 'vibe-coding', managed_stream_id: 7, event: { kind: 'edit', id: 'retired-step' } } },
    ];
    for (const body of retired) {
        const r = await post('events', body);
        assert.strictEqual(r.status, 400, `${body.key}: ${r.text}`);
        assert.ok(!(await h.db.get('SELECT 1 AS hit FROM chat_ingress_applied WHERE key = ?', [body.key])), `${body.key} leaves no idempotency row`);
    }
    // A user target is gone with the call frames: no frame type reaches one user's sockets this way.
    assert.strictEqual((await post('events', { key: 'ingress:retired:user', target: { kind: 'user', id: viewer.id }, frame: { type: 'system', message: 'hi' } })).status, 400);
    await h.sleep(200);
    const leaked = (m) => ['voice-channels', 'vibe-coding', 'vc-call-invite', 'vc-call-response'].includes(m.type) || (m.type === 'system' && m.message === 'hi');
    assert.ok(!room.all.slice(seen.room).some(leaked), 'the stream room got none of them');
    assert.ok(!globalRoom.all.slice(seen.global).some(leaked), 'the global room got none of them');
});

t('sound events pass a typed stream client to the Chat sound queue', async () => {
    const original = h.chatServer.triggerChannelSound;
    let call;
    h.chatServer.triggerChannelSound = async (...args) => { call = args; };
    try {
        const frame = { type: 'channel-sound', streamId, command: 'honk', args: ['0.5'], relay: { username: 'external' } };
        const r = await post('events', { key: 'ingress:sound:1', target: { kind: 'stream', id: streamId }, frame });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(call[1].streamId, streamId);
        assert.strictEqual(call[2].id, streamId);
        assert.strictEqual(call[3], 'honk');
        assert.strictEqual(call[5].username, 'external');
        assert.strictEqual((await post('events', { key: 'ingress:sound:bad', target: { kind: 'all' }, frame })).status, 400);
    } finally { h.chatServer.triggerChannelSound = original; }
});

t('moderation deletes once, announces deleted ids, and writes a log', async () => {
    const body = { key: 'ingress:delete:1', action: 'delete-message', id: messageId, deleted_by: streamer.username };
    const r = await post('moderation', body);
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.body.ids, [messageId]);
    assert.strictEqual((await room.next((m) => m.type === 'delete-messages' && m.ids.includes(messageId))).type, 'delete-messages');
    assert.strictEqual((await h.db.getChatMessageById(messageId)).is_deleted, 1);
    const received = room.all.filter((m) => m.type === 'delete-messages' && m.ids.includes(messageId)).length;
    assert.deepStrictEqual((await post('moderation', body)).body.ids, [messageId]);
    await h.sleep(300);
    assert.strictEqual(room.all.filter((m) => m.type === 'delete-messages' && m.ids.includes(messageId)).length, received);
    const log = await post('moderation', { key: 'ingress:log:1', action: 'log', action_type: 'ingress_test', actor_user_id: streamer.id, details: { case: 'test' } });
    assert.strictEqual(log.status, 200, log.text);
    assert.ok((await h.db.get('SELECT id FROM moderation_actions WHERE id = ?', [log.body.id])).id);
});

t('moderation handles bulk deletes, pending IP decisions, relay identities and voice overrides', async () => {
    const a = await post('messages', { key: 'ingress:bulk:a', stream_id: streamId, user_id: viewer.id, username: viewer.username, message: 'bulk A' });
    const b = await post('messages', { key: 'ingress:bulk:b', stream_id: streamId, user_id: viewer.id, username: viewer.username, message: 'bulk B' });
    assert.strictEqual(a.status, 200, a.text);
    assert.strictEqual(b.status, 200, b.text);
    const gone = await post('moderation', { key: 'ingress:bulk:delete', action: 'delete-user-messages', user_id: viewer.id, stream_id: streamId, deleted_by: streamer.username });
    assert.strictEqual(gone.status, 200, gone.text);
    assert.ok(gone.body.ids.includes(a.body.id) && gone.body.ids.includes(b.body.id));
    await room.next((m) => m.type === 'delete-messages' && m.ids.includes(a.body.id));

    const ip = '198.51.100.80';
    const pending = await h.db.run('INSERT INTO pending_ip_messages (channel_id, stream_id, ip_address, username, message) VALUES (?, ?, ?, ?, ?)', [channelId, streamId, ip, 'waiting', 'let me in']);
    const review = await post('moderation', { key: 'ingress:review:1', action: 'review-pending-ip', id: Number(pending.lastInsertRowid), status: 'denied', channel_id: channelId, reviewed_by: streamer.id });
    assert.strictEqual(review.status, 200, review.text);
    assert.strictEqual((await h.db.get('SELECT status FROM pending_ip_messages WHERE id = ?', [pending.lastInsertRowid])).status, 'denied');
    const pending2 = await h.db.run('INSERT INTO pending_ip_messages (channel_id, stream_id, ip_address, username, message) VALUES (?, ?, ?, ?, ?)', [channelId, streamId, ip, 'waiting', 'try again']);
    assert.strictEqual((await post('moderation', { key: 'ingress:approve:1', action: 'approve-ip-messages', channel_id: channelId, ip, reviewed_by: streamer.id })).status, 200);
    assert.strictEqual((await h.db.get('SELECT status FROM pending_ip_messages WHERE id = ?', [pending2.lastInsertRowid])).status, 'approved');

    const hide = await post('moderation', { key: 'ingress:relay:hide', action: 'relay-hide', channel_id: channelId, platform: 'twitch', external_username: 'outside', created_by: streamer.id });
    assert.strictEqual(hide.status, 200, hide.text);
    assert.strictEqual((await h.db.get('SELECT COUNT(*) AS n FROM hidden_relay_users WHERE external_username = ?', ['outside'])).n, 1);
    assert.strictEqual((await post('moderation', { key: 'ingress:relay:unhide', action: 'relay-unhide', id: hide.body.id })).status, 200);
    assert.strictEqual((await h.db.get('SELECT COUNT(*) AS n FROM hidden_relay_users WHERE external_username = ?', ['outside'])).n, 0);
    // Real numbers (12-02: pitch and speed above 10 were refused, so no admin's voice was ever saved), and any catalog
    // voice slowed down and lowered.
    const voice = await post('moderation', { key: 'ingress:voice:set', action: 'tts-voice-override', identity_key: 'viewer', params: { voice: 'en-US', pitch: 99, speed: 120, gap: 0, voice_id: 'gc_wave_daddy', rate: 0.75, semitones: -3 }, set_by: streamer.id });
    assert.strictEqual(voice.status, 200, voice.text);
    const saved = await h.db.getTtsVoiceOverride('viewer');
    assert.deepStrictEqual([saved.voice, saved.pitch, saved.speed, saved.voice_id, saved.rate, saved.semitones], ['en-US', 99, 120, 'gc_wave_daddy', 0.75, -3]);
    const clamped = await post('moderation', { key: 'ingress:voice:clamp', action: 'tts-voice-override', identity_key: 'viewer', params: { voice: 'en', pitch: 500, speed: 5, voice_id: 'no-such-voice', rate: 9, semitones: -40 }, set_by: streamer.id });
    assert.strictEqual(clamped.status, 200, clamped.text);
    const c = await h.db.getTtsVoiceOverride('viewer');
    assert.deepStrictEqual([c.pitch, c.speed, c.voice_id, c.rate, c.semitones], [99, 80, null, 2, -12], 'clamped to what a voice can do');
    assert.strictEqual((await post('moderation', { key: 'ingress:voice:clear', action: 'tts-voice-override', identity_key: 'viewer' })).status, 200);
    assert.strictEqual(await h.db.getTtsVoiceOverride('viewer'), null);
});

t('invalidate accepts typed hints; presence is the connection snapshot; the retired bridge is gone', async () => {
    const hint = { key: 'ingress:hint:1', user: viewer.id, approvals: channelId, bans: true };
    assert.strictEqual((await post('invalidate', hint)).status, 200);
    assert.strictEqual((await post('invalidate', hint)).status, 200);
    const capitalized = viewer.username.toUpperCase();
    const changed = await post('invalidate', { key: 'ingress:hint:user-update', user: viewer.id,
        user_data: { id: viewer.id, username: viewer.username, display_name: capitalized } });
    assert.strictEqual(changed.status, 200, changed.text);
    assert.strictEqual((await room.next((m) => m.type === 'user-updated' && m.user.display_name === capitalized)).user.id, viewer.id);
    assert.strictEqual((await h.db.get('SELECT username FROM chat_messages WHERE id = ?', [messageId])).username, capitalized);
    assert.strictEqual((await post('invalidate', { key: 'ingress:hint:bad', nonsense: true })).status, 400);
    const r = await h.http('GET', '/internal/chat/presence', { token: h.serviceToken(['chat.presence.read']) });
    assert.strictEqual(r.status, 200, r.text);
    assert.ok(r.body.total >= 2);
    assert.strictEqual(r.body.streams[streamId], 1);
    assert.ok(r.body.users.some((u) => u.user_id === viewer.id));
    assert.strictEqual((await h.http('GET', '/internal/live/presence', { token: h.serviceToken(['chat.presence.read']) })).status, 404);
    assert.strictEqual((await h.http('POST', '/internal/live/calls', { token: h.serviceToken(['chat.live_bridge.write']), body: { boot: 'b', ops: [] } })).status, 404);
});

t('moderation disconnect closes only the selected user socket', async () => {
    const closed = new Promise((resolve) => room.on('close', resolve));
    const r = await post('moderation', { key: 'ingress:disconnect:1', action: 'disconnect', user_id: viewer.id, stream_id: streamId });
    assert.strictEqual(r.status, 200, r.text);
    await Promise.race([closed, h.sleep(3000).then(() => { throw new Error('socket stayed open'); })]);
    assert.strictEqual(globalRoom.readyState, 1);
});

t.run(async () => {
    if (room) room.close();
    if (globalRoom) globalRoom.close();
    if (h) await h.close();
});
