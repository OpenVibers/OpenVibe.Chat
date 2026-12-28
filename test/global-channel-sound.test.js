'use strict';
/**
 * Task CN (the owner, two screenshots): a viewer's channel !sound command ("played !sustina") is relayed to Global
 * with the same channel chip ("Alex · Overhead") and drawn as the same pill, not dropped as a non-chat row or shown
 * as raw text. Global never plays the sound itself.
 *   node test/global-channel-sound.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, suite } = require('./helpers');

const t = suite('global channel sound');
let h, streamer, viewer, channelId, streamId, soundPath;

t('boot: alex is live, with a channel sound and a Global socket', async () => {
    h = await boot();
    streamer = h.addUser('alex', { role: 'streamer', display_name: 'Alex' });
    viewer = h.addUser('GraveGateKeeper', { display_name: 'GraveGateKeeper' });
    for (const u of [streamer, viewer]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
    channelId = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channelId, { title: 'Overhead' });
    await h.ctx.sync();
    soundPath = path.join(h.tmp, 'sounds', 'sustina.mp3');
    fs.writeFileSync(soundPath, Buffer.alloc(256, 0));
    await h.db.createChannelSound({ channel_owner_id: streamer.id, command: 'sustina', url: soundPath, mime: 'audio/mpeg', duration_seconds: 1, created_by: viewer.id, created_by_name: viewer.display_name });
});

t('!sustina in the channel arrives in Global with the chip and the played pill', async () => {
    const globalRoom = await h.ws();
    globalRoom.sendJson({ type: 'join' });
    await globalRoom.next((m) => m.type === 'auth');
    const streamRoom = await h.ws({ token: viewer.token, stream: streamId });
    streamRoom.sendJson({ type: 'join', streamId, token: viewer.token });
    await streamRoom.next((m) => m.type === 'auth');
    streamRoom.sendJson({ type: 'chat', message: '!sustina' });
    const ann = await streamRoom.next((m) => m.type === 'chat' && m.message_type === 'channel-sound');
    assert.strictEqual(ann.message, 'played !sustina');
    const frame = await globalRoom.next((m) => m.type === 'chat' && m.message_type === 'channel-sound');
    assert.strictEqual(frame.message, 'played !sustina');
    assert.strictEqual(frame.stream_channel, 'alex');
    assert.strictEqual(frame.stream_channel_name, 'Alex');
    assert.strictEqual(frame.source_stream_title, 'Overhead');
    assert.strictEqual(frame.sound && frame.sound.command, 'sustina', 'the live frame carries its sound payload');
    assert.ok(!frame.audio && frame.type !== 'soundboard-audio', 'no sound plays in Global');

    // Reloading Global reads the same row from history with the chip fields and the sound payload.
    const hist = await h.http('GET', '/api/chat/global/history?limit=50');
    assert.strictEqual(hist.status, 200, hist.text);
    const row = (hist.body.messages || []).find((m) => m.message_type === 'channel-sound' && m.message === 'played !sustina');
    assert.ok(row, 'history includes the channel sound line');
    assert.strictEqual(row.stream_channel, 'alex');
    assert.strictEqual(row.stream_channel_name, 'Alex');
    assert.strictEqual(row.source_stream_title, 'Overhead');
    assert.ok(JSON.stringify(row.metadata || {}).includes('sustina') || (row.sound && row.sound.command === 'sustina'), 'history keeps the sound payload');

    const delta = await h.http('GET', '/api/chat/global/history?after_id=' + (Number(row.id) - 1) + '&limit=100');
    assert.strictEqual(delta.status, 200, delta.text);
    const recovered = delta.body.messages.find((m) => Number(m.id) === Number(row.id));
    assert.ok(recovered, 'the authoritative reconnect delta keeps the exact sound row');
    assert.strictEqual(recovered.message_type, 'channel-sound');
    assert.strictEqual(recovered.stream_channel_name, 'Alex');
    assert.strictEqual(recovered.source_stream_title, 'Overhead');

    // The server-rendered Global page draws the pill and the channel chip together.
    const page = await h.http('GET', '/');
    assert.strictEqual(page.status, 200, page.text.slice(0, 200));
    // The pill's speaker is drawn in the response (Shared frame.inlineIcons, Chat#1179), not left empty for the browser.
    assert.match(page.text, /<span class="channel-sound-pill"><i\s+class="fa-solid fa-volume-high"[^>]*\bdata-ov-drawn="fa:volume-high"[^>]*><svg\b[^>]*>(?:(?!<\/i>)[\s\S])*?<\/svg><\/i> played !sustina<\/span>/, 'SSR draws the played pill with its speaker');
    assert.match(page.text, /<a class="oc-where is-live"[^>]*><span class="oc-where-ic"[^>]*>.*?<\/span><b class="oc-where-n">Alex<\/b><span class="oc-where-t">Overhead<\/span><\/a>/, 'with the channel chip');
    const rowHtml = page.text.split('<li class="oc-msg"').find((x) => x.includes('played !sustina')) || '';
    assert.ok(rowHtml.includes('oc-where') && rowHtml.includes('channel-sound-pill'), 'the pill row carries the chip');
    globalRoom.close(); streamRoom.close();
});

t('the live Global renderer and its catch-up keep the line and draw the same pill and chip', async () => {
    const client = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.js'), 'utf8');
    const item = client.slice(client.indexOf('function channelSoundOf(m)'), client.indexOf('function removeIds('));
    assert.ok(/channel-sound-pill/.test(item), 'globalItem builds the played pill');
    assert.ok(/m\.stream_channel\)[^}]*whereChip\(m\)/.test(item) || /whereChip\(m\)/.test(item), 'globalItem still draws the channel chip');
    // The browser room-card fixture drives the actual reconnect renderer; the route delta is checked above.
    const { globalMessage } = require('../server/web/pages');
    const baked = globalMessage({ id: 99, timestamp: '2026-12-18T00:00:00Z', message_type: 'channel-sound', username: 'GraveGateKeeper', message: 'played !sustina', stream_channel: 'alex', stream_channel_name: 'Alex', source_stream_title: 'Overhead',
        sound: { command: 'sustina', args: 'SECRET-RAW <script>x</script>', speed: 1.5, pitchShift: 2 } });
    assert.ok(baked.includes('played !sustina') && baked.includes('1.50x') && baked.includes('+2'), 'canonical command and parsed modifiers are shown');
    assert.ok(!baked.includes('SECRET-RAW') && !baked.includes('<script>'), 'raw user sound arguments are never echoed');
    const pillSrc = client.slice(client.indexOf('function channelSoundPill(m)'), client.indexOf('function globalItem(m)'));
    assert.ok(!/\.args\b/.test(pillSrc), 'the live Global pill does not read raw sound arguments');
    assert.ok(!/soundboard/.test(client.slice(client.indexOf('function channelSoundOf(m)'), client.indexOf('function globalItem(m)'))), 'soundboard stays out of Global scope');
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.css'), 'utf8');
    assert.match(css, /\.channel-sound-pill \{ display: inline-flex;/);
    const pages = fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'pages.js'), 'utf8');
    assert.ok(/m\.message_type === 'channel-sound'/.test(pages), 'the SSR filter keeps channel-sound rows');
    console.log('global-channel-sound: channel !sound relayed with chip, rendered as played pill in live, SSR and history');
});

t.run(async () => { if (h && h.close) await h.close(); });
