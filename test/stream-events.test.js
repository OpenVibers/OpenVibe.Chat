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
    let badKey = 0;
    for (const bad of [
        { kind: 'nope', timestamp: '2026-12-17T10:05:00.000Z' },
        { kind: 'device', timestamp: '2026-12-17T10:05:00.000Z' },
        { kind: 'device', device: 'toaster', timestamp: '2026-12-17T10:05:00.000Z' },
        { kind: 'source', from_source: 'camera', to_source: 'camera', timestamp: '2026-12-17T10:05:00.000Z' },
        { kind: 'reconnect', gap_s: 0, timestamp: '2026-12-17T10:05:00.000Z' },
        { kind: 'reconnect', gap_s: 25, device: 'phone', timestamp: '2026-12-17T10:05:00.000Z' },
        { kind: 'device', device: 'phone', timestamp: 'nope' },
        { kind: 'device', device: 'phone' },
        { kind: 'device', device: 'phone', extra: 'x', timestamp: '2026-12-17T10:05:00.000Z' },
    ]) {
        // Valid keys, so each 400 comes from frame validation, not the key format.
        const r = await post(bad, `stream-ev:bad:${++badKey}`);
        assert.strictEqual(r.status, 400, `${JSON.stringify(bad)} → ${r.text}`);
        assert.strictEqual(r.body.error, 'Invalid stream event', `${JSON.stringify(bad)} → ${r.text}`);
    }
    // A timestamp-free frame is refused the same way on a retry (never a self-conflict 409).
    const noTs1 = await post({ kind: 'device', device: 'phone' }, 'stream-ev:no-ts');
    const noTs2 = await post({ kind: 'device', device: 'phone' }, 'stream-ev:no-ts');
    assert.strictEqual(noTs1.status, 400, noTs1.text);
    assert.strictEqual(noTs2.status, 400, noTs2.text);
    assert.strictEqual(noTs2.body.error, 'Invalid stream event');
    // The name is plain text even when an odd name arrives (including markup-looking names).
    const named = await post({ kind: 'reconnect', name: 'A <b> B', gap_s: 10, timestamp: '2026-12-17T10:04:00.000Z' }, 'stream-ev:name');
    assert.strictEqual(named.status, 200, named.text);
    assert.strictEqual(named.body.event.name, 'A b B');
    const script = await post({ kind: 'orientation', name: '<script>alert(1)</script>', orientation: 'portrait', timestamp: '2026-12-17T10:04:30.000Z' }, 'stream-ev:name-script');
    assert.strictEqual(script.status, 200, script.text);
    assert.ok(!/[<>]/.test(script.body.event.name), 'markup characters are stripped from the name');
});

t('history and replay carry the same events; some events are plain history rows too', async () => {
    await h.db.run("INSERT INTO chat_messages (stream_id, channel_user_id, user_id, username, message, message_type, timestamp) VALUES (?, ?, ?, ?, 'hello', 'chat', '2026-12-17 10:00:30')", [streamId, streamer.id, viewer.id, viewer.username]);
    const hist = await h.http('GET', `/api/chat/${streamId}/history?limit=50`);
    assert.strictEqual(hist.status, 200, hist.text);
    assert.deepStrictEqual(hist.body.events.map((e) => e.kind), ['device', 'source', 'orientation', 'reconnect', 'reconnect', 'orientation']);
    assert.ok(hist.body.messages.some((m) => m.message === 'hello'));
    const rep = await h.http('GET', `/api/chat/${streamId}/replay?from=2026-12-17T10:01:30.000Z&to=2026-12-17T10:03:30.000Z`);
    assert.strictEqual(rep.status, 200, rep.text);
    assert.deepStrictEqual(rep.body.events.map((e) => e.kind), ['orientation', 'reconnect']);
    const ev = await h.http('GET', `/api/chat/${streamId}/events`);
    assert.strictEqual(ev.status, 200, ev.text);
    assert.strictEqual(ev.body.events.length, 6);
    assert.strictEqual(ev.body.events[0].kind, 'device');
    assert.ok(ev.body.events.every((e) => /^\d{4}-\d{2}-\d{2}T/.test(e.timestamp)));
});

t('a replay window beyond the first 600 events still finds its events', async () => {
    // 650 timeline rows fill the old oldest-600 page before a window near the end.
    const base = Date.parse('2026-12-17T11:00:00.000Z');
    for (let i = 0; i < 650; i++) {
        const iso = new Date(base + i * 1000).toISOString();
        const ts = iso.slice(0, 23).replace('T', ' ');
        const detail = JSON.stringify({ kind: 'orientation', orientation: i % 2 ? 'portrait' : 'landscape', timestamp: iso });
        await h.db.run("INSERT INTO chat_timeline_events (scope, subject_id, ts, label, detail, kind) VALUES ('stream', ?, ?, 'orientation', ?, 'stream-event')", [streamId, ts, detail]);
    }
    const from = new Date(base + 640_000).toISOString();
    const to = new Date(base + 645_000).toISOString();
    const rep = await h.http('GET', `/api/chat/${streamId}/replay?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
    assert.strictEqual(rep.status, 200, rep.text);
    assert.strictEqual(rep.body.events.length, 6, 'events in the late window are returned after LIMIT');
    assert.deepStrictEqual(rep.body.events.map((e) => e.timestamp), Array.from({ length: 6 }, (_, i) => new Date(base + (640 + i) * 1000).toISOString()));
    const ev = await h.http('GET', `/api/chat/${streamId}/events?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
    assert.strictEqual(ev.status, 200, ev.text);
    assert.strictEqual(ev.body.events.length, 6);
});

t('transient events do not persist; a stream-event needs a real stream', async () => {
    const before = (await h.db.get("SELECT COUNT(*) AS n FROM chat_timeline_events WHERE scope = 'stream'")).n;
    const sys = await h.http('POST', '/internal/chat/events', { body: { key: 'stream-ev:sys', target: { kind: 'stream', id: streamId }, frame: { type: 'system', message: 'plain notice' } }, token: cap() });
    assert.strictEqual(sys.status, 200, sys.text);
    const after = (await h.db.get("SELECT COUNT(*) AS n FROM chat_timeline_events WHERE scope = 'stream'")).n;
    assert.strictEqual(Number(after), Number(before));
    const unknown = await post({ kind: 'orientation', orientation: 'portrait', timestamp: '2026-12-17T12:00:00.000Z' }, 'stream-ev:unknown-stream', { kind: 'stream', id: 999999 });
    assert.strictEqual(unknown.status, 404, unknown.text);
    const wrongTarget = await post({ kind: 'orientation', orientation: 'portrait', timestamp: '2026-12-17T12:00:01.000Z' }, 'stream-ev:chan-target', { kind: 'channel', id: streamer.id });
    assert.strictEqual(wrongTarget.status, 400, wrongTarget.text);
});

t('events attach to the broadcast chain: a resumed part replays the whole broadcast timeline', async () => {
    const se = require('../server/chat/stream-events');
    const part2 = h.addStream(streamer.id, channelId);
    await h.ctx.sync();
    const root = streamId; // the first part is the chain root (Live's broadcast_id is the first stream id)
    await se.record(streamId, { kind: 'device', device: 'desktop', timestamp: '2026-12-17T11:00:00.000Z' }, { broadcastId: root });
    await se.record(part2, { kind: 'reconnect', gap_s: 25, timestamp: '2026-12-17T11:05:00.000Z' }, { broadcastId: root });
    const own = await se.forStream(part2);
    assert.deepStrictEqual(own.map((e) => e.kind), ['reconnect'], 'without the chain key a part sees only its own events');
    const chain = await se.forStream(part2, { broadcastId: root });
    assert.deepStrictEqual(chain.map((e) => e.kind), ['device', 'reconnect'], 'with the chain key both parts replay as one broadcast');
    assert.strictEqual(chain[0].broadcast_id, root);
    assert.strictEqual(chain[1].broadcast_id, root);
});

t('broadcast lookup is exact: id 12 never matches id 123 rows crowding the LIMIT', async () => {
    const base = Date.parse('2026-12-17T13:00:00.000Z');
    const ins = async (bid, i, broadcastIdFirst) => {
        const iso = new Date(base + i * 1000).toISOString();
        const ts = iso.slice(0, 23).replace('T', ' ');
        const detail = broadcastIdFirst
            ? JSON.stringify({ broadcast_id: bid, kind: 'orientation', orientation: 'portrait', timestamp: iso })
            : JSON.stringify({ kind: 'orientation', orientation: 'portrait', timestamp: iso, broadcast_id: bid });
        await h.db.run("INSERT INTO chat_timeline_events (scope, subject_id, ts, label, detail, kind) VALUES ('stream', ?, ?, 'orientation', ?, 'stream-event')", [streamId, ts, detail]);
        return iso;
    };
    // Ten id-123 rows first: under the old LIKE prefix match they fill a LIMIT-5 page for id 12
    // and crowd out the real event. One real id-12 row (broadcast_id not last, comma-delimited)
    // and one (broadcast_id last, brace-delimited) must both survive.
    for (let i = 0; i < 10; i++) await ins(123, i, false);
    const isoComma = await ins(12, 10, true);
    const isoBrace = await ins(12, 11, false);
    const rows = await h.db.getStreamEventsByBroadcast(12, { limit: 5 });
    assert.deepStrictEqual(rows.map((r) => JSON.parse(r.detail).broadcast_id), [12, 12], 'only exact id-12 rows, in ts order');
    assert.deepStrictEqual(rows.map((r) => JSON.parse(r.detail).timestamp), [isoComma, isoBrace]);
    const rows123 = await h.db.getStreamEventsByBroadcast(123, { limit: 5 });
    assert.strictEqual(rows123.length, 5);
    assert.ok(rows123.every((r) => JSON.parse(r.detail).broadcast_id === 123), 'id 123 still finds its own rows');
});

t('production ingress stamps Live broadcast chain and replay/history/events merge resumed parts', async () => {
    const root = streamId;
    const part2 = h.addStream(streamer.id, channelId, { broadcast_id: root });
    h.live.streams.get(root).broadcast_id = root;
    await h.ctx.refreshStream(root);
    await h.ctx.refreshStream(part2);
    assert.strictEqual(Number((await h.ctx.ensureStream(part2)).broadcast_id), root, 'Chat projection carries Live broadcast_id');

    // Production ingress path (no manual broadcastId option): the trusted stream projection supplies the chain.
    const r1 = await post({ kind: 'device', device: 'desktop', timestamp: '2026-12-17T14:00:00.000Z' }, 'stream-ev:prod:root', { kind: 'stream', id: root });
    assert.strictEqual(r1.status, 200, r1.text);
    assert.strictEqual(r1.body.event.broadcast_id, root, 'root production event stamped from stream projection');
    const r2 = await post({ kind: 'reconnect', gap_s: 12, timestamp: '2026-12-17T14:05:00.000Z' }, 'stream-ev:prod:part2', { kind: 'stream', id: part2 });
    assert.strictEqual(r2.status, 200, r2.text);
    assert.strictEqual(r2.body.event.broadcast_id, root, 'resumed part production event stamped with the broadcast chain');
    const stored = await h.db.get('SELECT detail FROM chat_timeline_events WHERE id = ?', [r2.body.id]);
    assert.strictEqual(JSON.parse(stored.detail).broadcast_id, root, 'persisted detail carries broadcast_id');

    // The three production reads (history, replay, events) request the chain and return both parts in order.
    const hist = await h.http('GET', `/api/chat/${part2}/history?limit=50`);
    assert.strictEqual(hist.status, 200, hist.text);
    assert.deepStrictEqual(hist.body.events.filter((e) => e.timestamp >= '2026-12-17T14:00:00.000Z').map((e) => [e.kind, e.broadcast_id]),
        [['device', root], ['reconnect', root]], 'history on part 2 includes part 1 event');
    const rep = await h.http('GET', `/api/chat/${part2}/replay?from=${encodeURIComponent('2026-12-17T14:00:00.000Z')}&to=${encodeURIComponent('2026-12-17T14:10:00.000Z')}`);
    assert.strictEqual(rep.status, 200, rep.text);
    assert.deepStrictEqual(rep.body.events.map((e) => [e.kind, e.broadcast_id]), [['device', root], ['reconnect', root]], 'replay on part 2 includes part 1 event');
    const ev = await h.http('GET', `/api/chat/${part2}/events`);
    assert.strictEqual(ev.status, 200, ev.text);
    assert.deepStrictEqual(ev.body.events.filter((e) => e.timestamp >= '2026-12-17T14:00:00.000Z').map((e) => [e.kind, e.broadcast_id]),
        [['device', root], ['reconnect', root]], 'events on part 2 includes part 1 event');
});

t.run(async () => {
    if (room) room.close();
    if (h) await h.close();
});
