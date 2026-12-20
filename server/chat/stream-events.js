'use strict';
/**
 * Broadcast timeline events for stream chat (Task AA): the facts the broadcaster's studio reports
 * (device class change, orientation, source switch, reconnect after a drop) stored in Chat's
 * existing chat_timeline_events log under scope 'stream' and subject_id = stream id. No parallel
 * store: the same rows are read by history/replay and pushed live over the room as `stream-event`.
 */
const db = require('../db/database');

const KINDS = new Set(['device', 'orientation', 'source', 'reconnect']);
const DEVICES = new Set(['desktop', 'phone', 'tablet']);
const ORIENTATIONS = new Set(['portrait', 'landscape']);
const SOURCES = new Set(['camera', 'screen', 'audio', 'app']);
const FRAME_FIELDS = ['type', 'kind', 'name', 'device', 'from_device', 'to_device', 'orientation', 'from_source', 'to_source', 'gap_s', 'timestamp'];
const MAX_NAME = 80;

const cleanText = (v, max = MAX_NAME) => {
    if (typeof v !== 'string') return null;
    const out = v.replace(/[\u0000-\u001f\u007f<>]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
    return out || null;
};
const isoFromTs = (ts) => {
    if (!ts) return null;
    const s = String(ts);
    const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z');
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
};
const sqlStamp = (iso) => new Date(iso || Date.now()).toISOString().slice(0, 23).replace('T', ' ');

/** Validate and normalize a studio frame's event fields; null when invalid. */
function normalizeFrame(f) {
    if (!f || typeof f !== 'object') return null;
    if (Object.keys(f).some((k) => !FRAME_FIELDS.includes(k))) return null;
    if (!KINDS.has(f.kind)) return null;
    const event = { kind: f.kind };
    if (f.name != null) { const n = cleanText(f.name); if (!n) return null; event.name = n; }
    // The timestamp is required: assigning one here (before the idempotency hash is compared) made a
    // timestamp-free retry hash differently and return 409 against its own first request.
    if (typeof f.timestamp !== 'string' || !Number.isFinite(Date.parse(f.timestamp))) return null;
    event.timestamp = new Date(f.timestamp).toISOString();
    const pick = (key, set, max = 24) => {
        if (f[key] == null) return null;
        if (typeof f[key] !== 'string' || f[key].length > max || !set.has(f[key])) return undefined;
        return f[key];
    };
    if (f.kind === 'device') {
        const device = pick('device', DEVICES);
        if (!device) return null;
        event.device = device;
        const from = pick('from_device', DEVICES);
        if (from === undefined) return null;
        if (from) event.from_device = from;
        const ori = pick('orientation', ORIENTATIONS);
        if (ori === undefined) return null;
        if (ori) event.orientation = ori;
        if (f.from_source != null || f.to_source != null || f.gap_s != null) return null;
    } else if (f.kind === 'orientation') {
        const ori = pick('orientation', ORIENTATIONS);
        if (!ori) return null;
        event.orientation = ori;
        if (f.device != null || f.from_device != null || f.to_device != null || f.from_source != null || f.to_source != null || f.gap_s != null) return null;
    } else if (f.kind === 'source') {
        const from = pick('from_source', SOURCES);
        const to = pick('to_source', SOURCES);
        if (!from || !to || from === to) return null;
        event.from_source = from;
        event.to_source = to;
        if (f.device != null || f.from_device != null || f.to_device != null || f.orientation != null || f.gap_s != null) return null;
    } else {
        if (!Number.isSafeInteger(f.gap_s) || f.gap_s < 1 || f.gap_s > 86400) return null;
        event.gap_s = f.gap_s;
        if (f.device != null || f.from_device != null || f.to_device != null || f.orientation != null || f.from_source != null || f.to_source != null) return null;
    }
    return event;
}

function publicEvent(row) {
    let d = {};
    try { d = typeof row.detail === 'string' ? JSON.parse(row.detail) : (row.detail || {}); } catch { d = {}; }
    const older = normalizeFrame({ kind: d.kind, name: d.name, device: d.device, from_device: d.from_device, to_device: d.to_device,
        orientation: d.orientation, from_source: d.from_source, to_source: d.to_source, gap_s: d.gap_s, timestamp: d.timestamp || isoFromTs(row.ts) });
    const kind = KINDS.has(d.kind) ? d.kind : null;
    if (!kind) return null;
    const out = { id: Number(row.id), stream_id: row.stream_id != null ? Number(row.stream_id) : undefined, kind };
    for (const k of ['name', 'device', 'from_device', 'to_device', 'orientation', 'from_source', 'to_source', 'gap_s']) {
        if (older && older[k] != null) out[k] = older[k];
    }
    out.timestamp = isoFromTs(d.timestamp || row.ts);
    if (Number.isSafeInteger(Number(d.broadcast_id)) && Number(d.broadcast_id) > 0) out.broadcast_id = Number(d.broadcast_id);
    return out;
}

async function record(streamId, event, { broadcastId = null } = {}) {
    const ts = sqlStamp(event.timestamp);
    // A resumed part stamps the broadcast chain key (the first part's stream id, as Live's
    // streams.broadcast_id holds it) so replay can merge every part's events into one timeline.
    const chainId = Number.isSafeInteger(Number(broadcastId)) && Number(broadcastId) > 0 ? Number(broadcastId) : null;
    const stamped = chainId ? { ...event, broadcast_id: chainId } : event;
    const detail = JSON.stringify(stamped);
    const id = await db.recordStreamEvent(streamId, { ts, kind: event.kind, detail });
    return { ...stamped, id: Number(id), stream_id: Number(streamId) };
}

const sqlStampFromMs = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 23).replace('T', ' ') : null);

async function forStream(streamId, { from = null, to = null, limit = 500, broadcastId = null } = {}) {
    const fromMs = from ? Date.parse(from) : null;
    const toMs = to ? Date.parse(to) : null;
    const chainId = Number.isSafeInteger(Number(broadcastId)) && Number(broadcastId) > 0 ? Number(broadcastId) : null;
    // The time window is applied in SQL before LIMIT: filtering the oldest page in memory made a late
    // replay window empty on streams with more than the page's rows before it.
    let rows = await db.getStreamEvents(streamId, {
        limit: limit + 100,
        from: sqlStampFromMs(fromMs),
        to: sqlStampFromMs(toMs),
    });
    if (chainId) {
        // One broadcast across parts: merge in the other parts' stamped events, deduped and ordered.
        const extra = await db.getStreamEventsByBroadcast(chainId, {
            limit: limit + 100,
            from: sqlStampFromMs(fromMs),
            to: sqlStampFromMs(toMs),
        });
        const byId = new Map(rows.map((r) => [Number(r.id), r]));
        for (const r of extra) if (!byId.has(Number(r.id))) byId.set(Number(r.id), r);
        rows = [...byId.values()].sort((a, b) => String(a.ts).localeCompare(String(b.ts)) || (Number(a.id) - Number(b.id)));
    }
    const out = [];
    for (const row of rows) {
        const ev = publicEvent(row);
        if (!ev) continue;
        if (chainId && ev.stream_id !== Number(streamId) && ev.broadcast_id !== chainId) continue;
        const t = Date.parse(ev.timestamp || '');
        if (fromMs != null && Number.isFinite(fromMs) && Number.isFinite(t) && t < fromMs) continue;
        if (toMs != null && Number.isFinite(toMs) && Number.isFinite(t) && t > toMs) continue;
        out.push(ev);
        if (out.length >= limit) break;
    }
    return out;
}

module.exports = { KINDS, DEVICES, ORIENTATIONS, SOURCES, FRAME_FIELDS, normalizeFrame, publicEvent, record, forStream, isoFromTs, sqlStamp };
