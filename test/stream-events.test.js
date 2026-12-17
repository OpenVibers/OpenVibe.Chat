'use strict';
// Task AA — broadcast timeline events in Chat's existing chat_timeline_events log (scope 'stream'):
// internal ingress validates/persists/delivers them idempotently, the room receives `stream-event`,
// history and replay carry the same events, and GET /api/chat/:streamId/events filters by time.
const assert = require('assert');
const { boot, suite } = require('./helpers');
const t = suite('stream-events');
let h, streamer, viewer, channelId, streamId, room;
const cap = () => h.serviceToken(['chat.event.publish']);
const post = (frame, key = 'stream-ev:1', target = { kind: 'stream', id: streamId }) =>
    h.http('POST', '/internal/chat/events', { body: { key, target, frame: { type: 'stream-event', ...frame } }, token: cap() });

t('boot', async () => {
    h = await boot();
    streamer = h.addUser('ev-streamer', { role: 'streamer', display_name: 'Alex' });
    viewer = h.addUser('ev-viewer');
    channelId = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channelId);
    await h.ctx.sync();
    room = await h.ws({ token: viewer.token, stream: streamId });
    room.sendJson({ type: 'join', streamId, token: viewer.token });
    await room.next((m) => m.type === 'auth');
});

t('stream-event persists in chat_timeline_events, broadcasts once, and is idempotent', async () => {
    const frame = { kind: 'device', name: 'Alex', device: 'phone', from_device: 'desktop', orientation: 'portrait', timestamp: '2026-12-17T10:00:00.000Z' };
    const r = await post(frame);
    assert.strictEqual(r.status, 200, r.text);
    assert.ok(r.body.id > 0);
    const got = await room.next((m) => m.type === 'stream-event' && m.id === r.body.id);
    assert.deepStrictEqual({ kind: got.kind, name: got.name, device: got.device, from_device: got.from_device, orientation: got.orientation, timestamp: got.timestamp },
        { kind: 'device', name: 'Alex', device: 'phone', from_device: 'desktop', orientation: 'portrait', timestamp: '2026-12-17T10:00:00.000Z' });
    const row = await h.db.get("SELECT scope, subject_id, ts, label, detail FROM chat_timeline_events WHERE id = ?", [r.body.id]);
    assert.strictEqual(row.scope, 'stream');
    assert.strictEqual(Number(row.subject_id), streamId);
    assert.strictEqual(row.label, 'device');
    assert.strictEqual(JSON.parse(row.detail).device, 'phone');
    // A retried idempotency key returns the same event and does not broadcast again.
    const retry = await post(frame);
    assert.strictEqual(retry.status, 200);
    assert.strictEqual(retry.body.id, r.body.id);
    await h.sleep(250);
    assert.strictEqual(room.all.filter((m) => m.type === 'stream-event' && m.id === r.body.id).length, 1);
    assert.strictEqual(Number((await h.db.get("SELECT COUNT(*) AS n FROM chat_timeline_events WHERE scope = 'stream' AND subject_id = ?", [streamId])).n), 1);
});

t('the other event kinds validate and render safely; bad frames are refused', async () => {
    const events = [
        { kind: 'source', name: 'Alex', from_source: 'camera', to_source: 'screen', timestamp: '2026-12-17T10:01:00.000Z' },
        { kind: 'orientation', name: 'Alex', orientation: 'landscape', timestamp: '2026-12-17T10:02:00.000Z' },
        { kind: 'reconnect', name: 'Alex', gap_s: 25, timestamp: '2026-12-17T10:03:00.000Z' },
    ];
    let i = 0;
    for (const ev of events) {
        const r = await post(ev, `stream-ev:kind:${++i}`);
        assert.strictEqual(r.status, 200, r.text);
        await room.next((m) => m.type === 'stream-event' && m.id === r.body.id && m.kind === ev.kind);
    }
    for (const bad of [
        { kind: 'nope' }, { kind: 'device' }, { kind: 'device', device: 'toaster' }, { kind: 'source', from_source: 'camera', to_source: 'camera' },
        { kind: 'reconnect', gap_s: 0 }, { kind: 'reconnect', gap_s: 25, device: 'phone' }, { kind: 'device', device: 'phone', timestamp: 'nope' },
        { kind: 'device', device: 'phone', extra: 'x' }, { kind: 'orientation', name: '<script>alert(1)</script>', orientation: 'portrait', timestamp: '2026-12-17T10:00:00.000Z' },
    ]) {
        const r = await post(bad, `stream-ev:bad:${JSON.stringify(bad)}`);
        assert.strictEqual(r.status, 400, `${JSON.stringify(bad)} → ${r.text}`);
    }
    // The name is plain text even when an odd name arrives.
    const named = await post({ kind: 'reconnect', name: 'A <b> B', gap_s: 10, timestamp: '2026-12-17T10:04:00.000Z' }, 'stream-ev:name');
    assert.strictEqual(named.status, 200, named.text);
    assert.strictEqual(named.body.event.name, 'A b B');
});

t('history and replay carry the same events; some events are plain history rows too', async () => {
    await h.db.run("INSERT INTO chat_messages (stream_id, channel_user_id, user_id, username, message, message_type, timestamp) VALUES (?, ?, ?, ?, 'hello', 'chat', '2026-12-17 10:00:30')", [streamId, streamer.id, viewer.id, viewer.username]);
    const hist = await h.http('GET', `/api/chat/${streamId}/history?limit=50`);
    assert.strictEqual(hist.status, 200, hist.text);
    assert.deepStrictEqual(hist.body.events.map((e) => e.kind), ['device', 'source', 'orientation', 'reconnect', 'reconnect']);
    assert.ok(hist.body.messages.some((m) => m.message === 'hello'));
    const rep = await h.http('GET', `/api/chat/${streamId}/replay?from=2026-12-17T10:01:30.000Z&to=2026-12-17T10:03:30.000Z`);
    assert.strictEqual(rep.status, 200, rep.text);
    assert.deepStrictEqual(rep.body.events.map((e) => e.kind), ['orientation', 'reconnect']);
    const ev = await h.http('GET', `/api/chat/${streamId}/events`);
    assert.strictEqual(ev.status, 200, ev.text);
    assert.strictEqual(ev.body.events.length, 5);
    assert.strictEqual(ev.body.events[0].kind, 'device');
    assert.ok(ev.body.events.every((e) => /^\d{4}-\d{2}-\d{2}T/.test(e.timestamp)));
});

t('transient events do not persist; a stream-event needs a real stream', async () => {
    const before = (await h.db.get("SELECT COUNT(*) AS n FROM chat_timeline_events WHERE scope = 'stream'")).n;
    const sys = await h.http('POST', '/internal/chat/events', { body: { key: 'stream-ev:sys', target: { kind: 'stream', id: streamId }, frame: { type: 'system', message: 'plain notice' } }, token: cap() });
    assert.strictEqual(sys.status, 200, sys.text);
    const after = (await h.db.get("SELECT COUNT(*) AS n FROM chat_timeline_events WHERE scope = 'stream'")).n;
    assert.strictEqual(Number(after), Number(before));
    const unknown = await post({ kind: 'orientation', orientation: 'portrait' }, 'stream-ev:unknown-stream', { kind: 'stream', id: 999999 });
    assert.strictEqual(unknown.status, 404, unknown.text);
    const wrongTarget = await post({ kind: 'orientation', orientation: 'portrait' }, 'stream-ev:chan-target', { kind: 'channel', id: streamer.id });
    assert.strictEqual(wrongTarget.status, 400, wrongTarget.text);
});

t.run(async () => {
    if (room) room.close();
    if (h) await h.close();
});
