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

// A fresh broadcast root per test: streamId's own earlier rows are the first part of no chain here.
const newRoot = async () => {
    const root = h.addStream(streamer.id, channelId);
    await h.ctx.refreshStream(root);
    return root;
};
// Live joins a part to a chain (streams.broadcast_id = the first part's id) and Chat's projection learns it.
const chain = async (root, ...parts) => {
    for (const id of [root, ...parts]) { h.live.streams.get(id).broadcast_id = root; await h.ctx.refreshStream(id); }
};

t('the broadcast_id migration is numbered after main\'s 0133-0138, and no two migrations share a number', async () => {
    const fs = require('fs');
    const path = require('path');
    const files = fs.readdirSync(path.join(__dirname, '..', 'migrations')).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
    const seen = new Map();
    for (const f of files) {
        const n = f.slice(0, 4);
        assert.ok(!seen.has(n), `two migrations numbered ${n}: ${seen.get(n)} and ${f}`);
        seen.set(n, f);
    }
    // Main has 0133 (channel send receipts) and 0134-0138 (the Global timeline): a broadcast migration at or below them is
    // refused as older than applied.
    const mine = files.filter((f) => /_(?:ctx_streams_broadcast_id|chat_timeline_broadcast_idx|ctx_streams_broadcast_idx)\.sql$/.test(f));
    assert.strictEqual(mine.length, 3, 'the broadcast_id column and its two indexes');
    for (const f of mine) assert.ok(Number(f.slice(0, 4)) >= 139, `${f} is numbered after 0138`);
});

t('events attach to the broadcast chain: a resumed part replays the whole broadcast timeline', async () => {
    const se = require('../server/chat/stream-events');
    const root = await newRoot();
    const part2 = h.addStream(streamer.id, channelId);
    await h.ctx.refreshStream(part2);
    await se.record(root, { kind: 'device', device: 'desktop', timestamp: '2026-12-17T11:00:00.000Z' }, { broadcastId: root });
    await se.record(part2, { kind: 'reconnect', gap_s: 25, timestamp: '2026-12-17T11:05:00.000Z' }, { broadcastId: root });
    const own = await se.forStream(part2);
    assert.deepStrictEqual(own.map((e) => e.kind), ['reconnect'], 'without the chain key a part sees only its own events');
    const all = await se.forStream(part2, { broadcastId: root });
    assert.deepStrictEqual(all.map((e) => [e.kind, e.stream_id, e.broadcast_id]), [['device', root, root], ['reconnect', part2, root]], 'with the chain key both parts replay as one broadcast');
});

t('the chain key is an indexed column: exact, not a LIKE over detail', async () => {
    const idx = await h.db.get("SELECT indexdef FROM pg_indexes WHERE indexname = 'idx_chat_tl_broadcast'");
    assert.ok(idx && /broadcast_id/.test(idx.indexdef), 'chat_timeline_events has an index on broadcast_id');
    assert.ok(await h.db.get("SELECT 1 AS ok FROM pg_indexes WHERE indexname = 'idx_ctx_streams_broadcast'"), 'ctx_streams has an index on broadcast_id');
    const base = Date.parse('2026-12-17T13:00:00.000Z');
    const ins = async (bid, i, { column = true } = {}) => {
        const iso = new Date(base + i * 1000).toISOString();
        const detail = JSON.stringify({ kind: 'orientation', orientation: 'portrait', timestamp: iso, ...(column ? {} : { broadcast_id: bid }) });
        await h.db.run("INSERT INTO chat_timeline_events (scope, subject_id, ts, label, detail, kind, broadcast_id) VALUES ('stream', ?, ?, 'orientation', ?, 'stream-event', ?)",
            [streamId, iso.slice(0, 23).replace('T', ' '), detail, column ? bid : null]);
        return iso;
    };
    // Ten id-123 rows first would crowd a LIMIT-5 page for id 12 under a prefix match; a detail-only
    // "broadcast_id":12 text (no column) is not a stamp and is not matched either.
    for (let i = 0; i < 10; i++) await ins(123, i);
    await ins(12, 10, { column: false });
    const a = await ins(12, 11);
    const b = await ins(12, 12);
    const rows = await h.db.getStreamEventsByBroadcast(12, { limit: 5 });
    assert.deepStrictEqual(rows.map((r) => [Number(r.broadcast_id), JSON.parse(r.detail).timestamp]), [[12, a], [12, b]], 'only stamped id-12 rows, in ts order');
    const rows123 = await h.db.getStreamEventsByBroadcast(123, { limit: 5 });
    assert.strictEqual(rows123.length, 5);
    assert.ok(rows123.every((r) => Number(r.broadcast_id) === 123), 'id 123 still finds its own rows');
});

t('rows stored before the stamp still join the chain: the first part before Live set the id, a part before the sync', async () => {
    const root = await newRoot();
    const part2 = h.addStream(streamer.id, channelId);
    await h.ctx.refreshStream(part2);
    // Neither part carries broadcast_id yet: the root's device event and part 2's reconnect are stored unstamped.
    const r1 = await post({ kind: 'device', device: 'phone', timestamp: '2026-12-17T15:00:00.000Z' }, 'stream-ev:early:root', { kind: 'stream', id: root });
    assert.strictEqual(r1.status, 200, r1.text);
    const r2 = await post({ kind: 'reconnect', gap_s: 9, timestamp: '2026-12-17T15:05:00.000Z' }, 'stream-ev:early:part2', { kind: 'stream', id: part2 });
    assert.strictEqual(r2.status, 200, r2.text);
    assert.strictEqual(r1.body.event.broadcast_id, undefined, 'nothing stamped before Live sets the chain');
    // Live now chains the parts and a third part resumes; Chat's projection learns it.
    const part3 = h.addStream(streamer.id, channelId);
    await chain(root, part2, part3);
    const r3 = await post({ kind: 'orientation', orientation: 'landscape', timestamp: '2026-12-17T15:10:00.000Z' }, 'stream-ev:early:part3', { kind: 'stream', id: part3 });
    assert.strictEqual(r3.status, 200, r3.text);
    assert.strictEqual(r3.body.event.broadcast_id, root);
    const want = [['device', root], ['reconnect', part2], ['orientation', part3]];
    const hist = await h.http('GET', `/api/chat/${part3}/history?limit=50`);
    assert.strictEqual(hist.status, 200, hist.text);
    assert.deepStrictEqual(hist.body.events.map((e) => [e.kind, e.stream_id]), want, 'history on part 3 has every part, stamped or not');
    const rep = await h.http('GET', `/api/chat/${part3}/replay?from=${encodeURIComponent('2026-12-17T15:00:00.000Z')}&to=${encodeURIComponent('2026-12-17T15:20:00.000Z')}`);
    assert.strictEqual(rep.status, 200, rep.text);
    assert.deepStrictEqual(rep.body.events.map((e) => [e.kind, e.stream_id]), want, 'replay on part 3 too');
    const ev = await h.http('GET', `/api/chat/${part3}/events`);
    assert.strictEqual(ev.status, 200, ev.text);
    assert.deepStrictEqual(ev.body.events.map((e) => [e.kind, e.stream_id]), want, 'events on part 3 too');
    // Another broadcast's part never joins: a stream outside the chain keeps its own timeline.
    const other = await newRoot();
    const lone = await h.http('GET', `/api/chat/${other}/events`);
    assert.deepStrictEqual(lone.body.events, []);
});

t('a retry under a new key reports the stored row, never a stamp it did not write', async () => {
    const root = await newRoot();
    const part2 = h.addStream(streamer.id, channelId);
    await h.ctx.refreshStream(part2);
    const frame = { kind: 'reconnect', gap_s: 30, timestamp: '2026-12-17T16:00:00.000Z' };
    const first = await post(frame, 'stream-ev:retry:a', { kind: 'stream', id: part2 });
    assert.strictEqual(first.status, 200, first.text);
    await chain(root, part2);
    // Same time and kind, new key, now with a chain: it lands on the first (unstamped) row.
    const again = await post(frame, 'stream-ev:retry:b', { kind: 'stream', id: part2 });
    assert.strictEqual(again.status, 200, again.text);
    assert.strictEqual(again.body.id, first.body.id, 'the same stored row');
    assert.strictEqual(again.body.event.broadcast_id, undefined, 'the reply (and the frame delivered from it) carries no broadcast_id');
    const stored = await h.db.get('SELECT broadcast_id FROM chat_timeline_events WHERE id = ?', [again.body.id]);
    assert.strictEqual(stored.broadcast_id, null, 'because the stored row was never stamped');
});

t('production ingress stamps Live broadcast chain and replay/history/events merge resumed parts', async () => {
    const root = await newRoot();
    const part2 = h.addStream(streamer.id, channelId, { broadcast_id: root });
    await chain(root, part2);
    assert.strictEqual(Number((await h.ctx.ensureStream(part2)).broadcast_id), root, 'Chat projection carries Live broadcast_id');

    // Production ingress path (no manual broadcastId option): the trusted stream projection supplies the chain.
    const r1 = await post({ kind: 'device', device: 'desktop', timestamp: '2026-12-17T14:00:00.000Z' }, 'stream-ev:prod:root', { kind: 'stream', id: root });
    assert.strictEqual(r1.status, 200, r1.text);
    assert.strictEqual(r1.body.event.broadcast_id, root, 'root production event stamped from stream projection');
    const r2 = await post({ kind: 'reconnect', gap_s: 12, timestamp: '2026-12-17T14:05:00.000Z' }, 'stream-ev:prod:part2', { kind: 'stream', id: part2 });
    assert.strictEqual(r2.status, 200, r2.text);
    assert.strictEqual(r2.body.event.broadcast_id, root, 'resumed part production event stamped with the broadcast chain');
    const stored = await h.db.get('SELECT broadcast_id FROM chat_timeline_events WHERE id = ?', [r2.body.id]);
    assert.strictEqual(Number(stored.broadcast_id), root, 'the stored row carries broadcast_id');

    // The three production reads (history, replay, events) request the chain and return both parts in order.
    const want = [['device', root], ['reconnect', root]];
    const hist = await h.http('GET', `/api/chat/${part2}/history?limit=50`);
    assert.strictEqual(hist.status, 200, hist.text);
    assert.deepStrictEqual(hist.body.events.map((e) => [e.kind, e.broadcast_id]), want, 'history on part 2 includes part 1 event');
    const rep = await h.http('GET', `/api/chat/${part2}/replay?from=${encodeURIComponent('2026-12-17T14:00:00.000Z')}&to=${encodeURIComponent('2026-12-17T14:10:00.000Z')}`);
    assert.strictEqual(rep.status, 200, rep.text);
    assert.deepStrictEqual(rep.body.events.map((e) => [e.kind, e.broadcast_id]), want, 'replay on part 2 includes part 1 event');
    const ev = await h.http('GET', `/api/chat/${part2}/events`);
    assert.strictEqual(ev.status, 200, ev.text);
    assert.deepStrictEqual(ev.body.events.map((e) => [e.kind, e.broadcast_id]), want, 'events on part 2 includes part 1 event');
});

t('a frame may carry the broadcast chain key: it persists, delivers, and bad keys are refused', async () => {
    const frame = { kind: 'device', name: 'Alex', device: 'phone', from_device: 'desktop', timestamp: '2026-12-17T12:30:00.000Z', broadcast_id: streamId };
    const r = await post(frame, 'stream-ev:chain:1');
    assert.strictEqual(r.status, 200, r.text);
    const got = await room.next((m) => m.type === 'stream-event' && m.id === r.body.id);
    assert.strictEqual(got.broadcast_id, streamId, 'the delivered event carries the chain key');
    const row = await h.db.get('SELECT detail FROM chat_timeline_events WHERE id = ?', [r.body.id]);
    assert.strictEqual(JSON.parse(row.detail).broadcast_id, streamId, 'the stored detail carries the chain key');
    let n = 0;
    for (const bad of ['x', -3, 1.5]) {
        const refused = await post({ ...frame, broadcast_id: bad, timestamp: '2026-12-17T12:31:00.000Z' }, `stream-ev:chain:bad:${++n}`);
        assert.strictEqual(refused.status, 400, `broadcast_id ${bad} refused`);
    }
});

t('a chain key in the frame stamps the row: a part Chat has not synced yet still joins its broadcast', async () => {
    const root = await newRoot();
    await chain(root);
    // Part 2 is new to Chat's projection (no broadcast_id there yet); Live's frame names the chain.
    const part2 = h.addStream(streamer.id, channelId);
    await h.ctx.refreshStream(part2);
    const r0 = await post({ kind: 'device', device: 'desktop', timestamp: '2026-12-17T17:00:00.000Z' }, 'stream-ev:frame:root', { kind: 'stream', id: root });
    assert.strictEqual(r0.status, 200, r0.text);
    const r = await post({ kind: 'reconnect', gap_s: 7, timestamp: '2026-12-17T17:05:00.000Z', broadcast_id: root }, 'stream-ev:frame:part2', { kind: 'stream', id: part2 });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.event.broadcast_id, root, 'the reply (and the frame delivered from it) carries the frame\'s key');
    const stored = await h.db.get('SELECT broadcast_id, detail FROM chat_timeline_events WHERE id = ?', [r.body.id]);
    assert.strictEqual(Number(stored.broadcast_id), root, 'the column is stamped, not only the detail');
    assert.strictEqual(JSON.parse(stored.detail).broadcast_id, root);
    const ev = await h.http('GET', `/api/chat/${root}/events`);
    assert.strictEqual(ev.status, 200, ev.text);
    assert.deepStrictEqual(ev.body.events.map((e) => [e.kind, e.stream_id]), [['device', root], ['reconnect', part2]], 'the broadcast\'s timeline has part 2');
});

t.run(async () => {
    if (room) room.close();
    if (h) await h.close();
});
