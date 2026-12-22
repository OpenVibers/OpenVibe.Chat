'use strict';
/**
 * Plan card 44 (CHAT-UX-02): relay continuity on the ordinary signed-in path. Live's bridge relays three Twitch lines into
 * a stream's chat (mirrored to Global): a real one, one from a name the channel hid, and one already past its expiry. A
 * signed-in member must see only the real line, labelled as a Twitch line said in that streamer's room, everywhere it
 * can show up: the live sockets (the stream room Live's chat uses, and Global), the Global page on openvibe.chat and in
 * Live's frame, and the history API (stream, channel, Global page and cursor read).
 *   node test/relay-history-continuity.test.js
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');
const t = suite('relay-history-continuity');

const RUN = `${process.pid}${Date.now() % 100000}`;
const TEXT = { native: `native line ${RUN}`, real: `real relay ${RUN}`, hidden: `hidden relay ${RUN}`, expired: `expired relay ${RUN}` };
const ours = (m) => m && typeof m.message === 'string' && m.message.endsWith(` ${RUN}`);
const which = (m) => Object.keys(TEXT).find((k) => TEXT[k] === m.message);
let h, viewer, streamer, channelId, streamId, globalRoom, streamRoom;
const ids = {};

const send = (key, body) => h.http('POST', '/internal/chat/messages', {
    body: { key: `p44-relay:${key}:${RUN}`, stream_id: streamId, mirror: true, message: TEXT[key], ...body },
    token: h.serviceToken(['chat.message.send']),
});
const page = (cookie) => fetch(`${h.base}/`, { redirect: 'manual', headers: { cookie } })
    .then(async (r) => ({ status: r.status, text: await r.text() }));

t('boot: a signed-in member in a stream room and in Global', async () => {
    h = await boot();
    viewer = h.addUser('p44viewer', { display_name: 'P44 Viewer' });
    streamer = h.addUser('p44streamer', { role: 'streamer', display_name: 'P44 Streamer' });
    for (const u of [streamer, viewer]) await h.ctx.upsertUser(h.live.users.get(u.id));
    channelId = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channelId, { title: 'Relay fixture' });
    await h.ctx.sync();
    await h.db.run("INSERT INTO hidden_relay_users (channel_id, platform, external_username, action, created_by) VALUES (?, 'twitch', 'HiddenGuy', 'hide', ?)", [channelId, streamer.id]);

    globalRoom = await h.ws({ token: viewer.token });
    globalRoom.sendJson({ type: 'join', token: viewer.token });
    await globalRoom.next((m) => m.type === 'auth');
    streamRoom = await h.ws({ token: viewer.token, stream: streamId });
    streamRoom.sendJson({ type: 'join', streamId, token: viewer.token });
    await streamRoom.next((m) => m.type === 'auth');

    // The controls first, so the real line arriving proves they had their turn.
    const past = new Date(Date.now() - 60000).toISOString();
    for (const [key, body] of [
        ['native', { user_id: viewer.id, username: viewer.username }],
        ['hidden', { username: '[Twitch] HiddenGuy', source_platform: 'twitch' }],
        ['expired', { username: '[Twitch] OldGuy', source_platform: 'twitch', auto_delete_at: past }],
        ['real', { username: '[Twitch] RealGuy', source_platform: 'twitch' }],
    ]) {
        const r = await send(key, body);
        assert.strictEqual(r.status, 200, `${key}: ${r.text}`);
        ids[key] = Number(r.body.id);
    }
});

t('live: only the real relay reaches the stream room and Global, with its Twitch label', async () => {
    const inRoom = await streamRoom.next((m) => m.type === 'chat' && m.message === TEXT.real);
    const inGlobal = await globalRoom.next((m) => m.type === 'chat' && m.message === TEXT.real);
    await h.settle(streamRoom, globalRoom);
    for (const [name, ws] of [['stream room', streamRoom], ['Global', globalRoom]]) {
        const got = ws.all.filter((m) => m.type === 'chat' && ours(m)).map(which);
        assert.deepStrictEqual(got, ['native', 'real'], `${name} gets the native and the real relay line only (${JSON.stringify(got)})`);
    }
    for (const frame of [inRoom, inGlobal]) {
        assert.strictEqual(frame.id, ids.real);
        assert.strictEqual(frame.source_platform, 'twitch');
        assert.strictEqual(frame.username, '[Twitch] RealGuy');
    }
    assert.strictEqual(inGlobal.stream_channel, streamer.username, 'the Global copy says whose room it was said in');
});

t('history API: stream, channel, Global page and cursor read carry only the real relay', async () => {
    const reads = [
        `/api/chat/${streamId}/history?limit=100`,
        `/api/chat/channel/${streamer.id}/history?limit=100`,
        '/api/chat/global/history?limit=100',
        `/api/chat/global/history?after_id=${ids.native - 1}&limit=100`,
        `/api/chat/${streamId}/history?after_id=${ids.native - 1}&limit=100`,
    ];
    for (const path of reads) {
        const r = await h.http('GET', path, { token: viewer.token });
        assert.strictEqual(r.status, 200, `${path}: ${r.text}`);
        const rows = r.body.messages.filter(ours);
        assert.deepStrictEqual(rows.map(which).sort(), ['native', 'real'], `${path}: ${JSON.stringify(rows.map(which))}`);
        const real = rows.find((m) => m.message === TEXT.real);
        assert.strictEqual(Number(real.id), ids.real, path);
        assert.strictEqual(real.source_platform, 'twitch', `${path}: the source label`);
        assert.strictEqual(real.username, '[Twitch] RealGuy', path);
        assert.strictEqual(real.stream_channel || real.source_channel, streamer.username, `${path}: the room it was said in`);
    }
});

t('Global page, on its own and in Live\'s frame: the real relay with its Twitch mark and room name only', async () => {
    const embed = `ov_embed=${encodeURIComponent('https://openvibe.live')}; `;
    for (const [name, cookie] of [['openvibe.chat', ''], ['Live frame', embed]]) {
        const r = await page(`${cookie}ov_token=${viewer.token}`);
        assert.strictEqual(r.status, 200, `${name}: ${r.text.slice(0, 200)}`);
        if (cookie) assert.ok(!r.text.includes('Sign in with OpenVibe</a> to chat'), 'the framed page is signed in');
        for (const gone of ['hidden', 'expired']) assert.ok(!r.text.includes(TEXT[gone]), `${name}: the ${gone} relay line is not drawn`);
        const row = r.text.split('<li class="oc-msg"').find((x) => x.includes(TEXT.real));
        assert.ok(row, `${name}: the real relay line is drawn`);
        assert.match(row, new RegExp(`^ data-id="${ids.real}"`), name);
        assert.match(row, /data-relay-id="twitch:realguy"/, `${name}: keyed as a Twitch relay`);
        assert.match(row, /title="From Twitch"/, `${name}: the Twitch mark`);
        // Global draws a run of one room's lines under that room's name ("in P44 Streamer’s room").
        const group = r.text.split('<li class="oc-global-room"').find((x) => x.includes(TEXT.real));
        assert.ok(group, `${name}: the real relay line sits in its room's group`);
        assert.match(group, /^ data-room-owner="[^"]*" data-room-subject="[^"]*" data-room-label="P44 Streamer">/, `${name}: the room it was said in`);
        assert.ok(group.includes('in P44 Streamer’s room</a>') || group.includes('in P44 Streamer’s room</span>'), `${name}: the room is named`);
    }
});

t.run(async () => {
    for (const ws of [globalRoom, streamRoom]) if (ws) ws.close();
    if (h) await h.close();
});
