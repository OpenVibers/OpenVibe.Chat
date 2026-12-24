'use strict';
/**
 * Global's go-live cards turn into the past when the stream ends (12-23, the owner on openvibe.live/chat signed out:
 * "finditfixit is live · Live now 21:13" stood above "Saved broadcast 21:28" of the same stream an hour and more later).
 * Live posts the card once and never changes it (Live server/streaming/live-global.js). The line has no stream id; the
 * stream is the one its picture names (/api/thumbnails/first-<id>.jpg, or stream-<id>-<n>.jpg on older lines). The
 * card's state comes from Chat's copy of Live's streams (ctx_streams, live-context.js). It is read again on every Global
 * read, so old rows are right too, and it is pushed to open pages as a `live-card` frame when a stream ends or starts,
 * and when a go-live or recording line comes in:
 *   live     its stream is live, or a later stream of the same channel is. That later stream must be in the same
 *            slot, start within RESUME_MS of the last one's end, and have no card of its own. This is how Live joins a
 *            resumed part to its broadcast (Live's broadcastPath), and a resumed part gets no new card.
 *   ended    "<name> was live · 15 min". Its button leads to the recording when the channel's chat was told of one
 *            and Global was too (and its Global line still stands), else to the channel. A Global recording line said
 *            within JOIN_MS of the end joins the card.
 *   unknown  the stream is not in the copy, or a read failed: the card stays as Live posted it (never "ended" by error).
 */
const db = require('../db/database');

const RESUME_MS = 30 * 60_000;
const JOIN_MS = 10 * 60_000;
const RECENT_MS = 24 * 3600_000;   // how far back a push looks for a channel's cards on open pages

const metaOf = (m) => { const v = m && m.metadata; if (!v) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
const httpsUrl = (u) => (typeof u === 'string' && /^https:\/\/[^\s"'<>]+$/.test(u) ? u : null);
const msOf = (s) => { if (!s) return NaN; const t = String(s); return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : `${t.replace(' ', 'T')}Z`); };
const stamp = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const marks = (n) => Array(n).fill('?').join(', ');
const isGlobalSystem = (m) => !!m && m.message_type === 'system' && (m.is_global === true || Number(m.is_global) === 1);
const kindOf = (m) => (metaOf(m) || {}).kind;

/** The stream a go-live line is about, from its picture; null when it names none. */
function streamIdOf(meta) {
    const m = /\/api\/thumbnails\/(?:first-(\d{1,12})\.jpg|stream-(\d{1,12})-\d+\.jpg)$/.exec(String((meta && meta.thumb) || ''));
    const id = m ? Number(m[1] || m[2]) : 0;
    return Number.isSafeInteger(id) && id > 0 ? id : null;
}
const cardOf = (m) => (isGlobalSystem(m) && kindOf(m) === 'live_link' ? streamIdOf(metaOf(m)) : null);

/** card rows → Map(message id → state). A card left out is unknown. */
async function statesOf(cards, now = Date.now()) {
    const out = new Map();
    const list = cards.map((m) => ({ m, id: Number(m.id), streamId: cardOf(m) })).filter((c) => c.streamId && c.id);
    if (!list.length) return out;
    const ids = [...new Set(list.map((c) => c.streamId))];
    const owners = await db.all(`SELECT id, user_id FROM ctx_streams WHERE id IN (${marks(ids.length)})`, ids);
    const userOf = new Map(owners.filter((r) => r.user_id).map((r) => [Number(r.id), Number(r.user_id)]));
    const from = new Map();   // channel → its oldest card's stream
    for (const c of list) { const u = userOf.get(c.streamId); if (u) from.set(u, Math.min(from.get(u) || Infinity, c.streamId)); }
    const parts = new Map();
    for (const [u, first] of from) parts.set(u, await db.all('SELECT id, managed_stream_id, is_live, started_at, ended_at FROM ctx_streams WHERE user_id = ? AND id >= ? ORDER BY id LIMIT 200', [u, first]));
    // A later stream with a Global card of its own starts a broadcast of its own. Live says it about a minute after the
    // stream starts, so only the lines of that hour are read (the timestamp index), and only for a stream that follows.
    const carded = new Set(list.map((c) => c.streamId));
    const ownCard = async (s) => {
        if (carded.has(Number(s.id))) return true;
        const t = msOf(s.started_at);
        const rows = await db.all(`SELECT metadata FROM chat_messages WHERE timestamp >= ? AND timestamp <= ? AND is_global = 1
            AND message_type = 'system' AND is_deleted = 0 AND metadata LIKE '%live_link%'`, [stamp(t - 60_000), stamp(t + 3600_000)]);
        return rows.some((r) => streamIdOf(metaOf(r)) === Number(s.id));
    };
    const ended = [];
    for (const c of list) {
        const streams = parts.get(userOf.get(c.streamId)) || [];
        const at = streams.findIndex((s) => Number(s.id) === c.streamId);
        if (at < 0) continue;
        const chain = [streams[at]];
        for (const s of streams.slice(at + 1)) {
            const prev = chain[chain.length - 1];
            if (Number(s.managed_stream_id || 0) !== Number(prev.managed_stream_id || 0) || !(msOf(s.started_at) - msOf(prev.ended_at) <= RESUME_MS) || await ownCard(s)) break;
            chain.push(s);
        }
        if (chain.some((s) => Number(s.is_live) === 1)) { out.set(c.id, { live: true, checked_at: now }); continue; }
        const end = msOf(chain[chain.length - 1].ended_at), start = msOf(chain[0].started_at);
        const st = { live: false, ended_at: Number.isFinite(end) ? new Date(end).toISOString() : null,
            seconds: Number.isFinite(end) && Number.isFinite(start) && end > start ? Math.round((end - start) / 1000) : null, url: null, checked_at: now };
        out.set(c.id, st);
        ended.push({ st, streams: chain.map((s) => Number(s.id)) });
    }
    // The recording: the line Live said in the channel's own chat (it has the stream; Global's copy does not). Only one
    // Live said in Global too, and that still stands there: Live keeps an 18+ stream's recording out of Global
    // (vod-notify.js), and a Global line a moderator removed is not brought back by its card.
    const all = ended.flatMap((e) => e.streams);
    if (all.length) {
        const said = await db.all(`SELECT stream_id, metadata, timestamp FROM chat_messages WHERE stream_id IN (${marks(all.length)}) AND message_type = 'system'
            AND is_global = 0 AND is_deleted = 0 AND metadata LIKE '%vod_link%' AND (auto_delete_at IS NULL OR datetime(auto_delete_at) > ov_now())
            ORDER BY id DESC`, all);
        for (const e of ended) {
            const row = said.find((r) => e.streams.includes(Number(r.stream_id)) && kindOf(r) === 'vod_link' && httpsUrl(metaOf(r).url));
            if (!row || !(await saidInGlobal(row))) continue;
            const meta = metaOf(row);
            e.st.url = meta.url;
            if (httpsUrl(meta.thumbnail_url)) e.st.thumb = meta.thumbnail_url;
            if (Number(meta.duration) > 0) e.st.rec_seconds = Math.round(Number(meta.duration));
        }
    }
    return out;
}

/** Is a channel's recording line also said in Global, and not removed there? Live says both in one go (vod-notify.js). */
async function saidInGlobal(row) {
    const at = msOf(row.timestamp), url = metaOf(row).url;
    if (!Number.isFinite(at)) return false;
    const rows = await db.all(`SELECT metadata FROM chat_messages WHERE timestamp >= ? AND timestamp <= ? AND is_global = 1 AND message_type = 'system'
        AND is_deleted = 0 AND metadata LIKE '%vod_link%' AND (auto_delete_at IS NULL OR datetime(auto_delete_at) > ov_now())`, [stamp(at - 60_000), stamp(at + JOIN_MS)]);
    return rows.some((r) => kindOf(r) === 'vod_link' && metaOf(r).url === url);
}

/** Does this Global recording line join an ended card's state? */
function joins(vod, st) {
    const meta = metaOf(vod);
    if (!st || st.live || !st.url || !st.ended_at || !meta || meta.kind !== 'vod_link' || meta.url !== st.url) return false;
    const said = msOf(vod.timestamp);
    return Number.isFinite(said) && said - msOf(st.ended_at) <= JOIN_MS;
}

/** A Global read's rows (in place): each card gets its live_card, a recording that joined a card leaves the list. */
async function attach(messages) {
    const cards = messages.filter((m) => cardOf(m));
    const vods = messages.filter((m) => isGlobalSystem(m) && kindOf(m) === 'vod_link');
    if (!cards.length && !vods.length) return messages;
    let states = new Map();
    if (cards.length) {
        try { states = await statesOf(cards); } catch (err) { console.warn('[LiveCards] state read failed:', err.message); return messages; }
    }
    for (const m of cards) if (states.has(Number(m.id))) m.live_card = states.get(Number(m.id));
    const ended = [...states.values()].filter((st) => !st.live);
    const joined = new Set();
    for (const m of vods) {
        const url = (metaOf(m) || {}).url;
        // Its card is in this read: it decides. Else (a delta after the card, a page that ends between them) the
        // channel's own cards do, as when the line came in (globalLine): one card, whichever way the page reads it.
        if (ended.some((st) => st.url === url)) { if (ended.some((st) => joins(m, st))) joined.add(m); continue; }
        try { if ((await cardJoinedBy(m)).joined) joined.add(m); } catch (err) { console.warn('[LiveCards] recording read failed:', err.message); }
    }
    for (let i = messages.length - 1; i >= 0; i--) if (joined.has(messages[i])) messages.splice(i, 1);
    return messages;
}

const CARD_COLUMNS = 'id, user_id, username, message, message_type, metadata, is_global, timestamp';
/** The cards of the last RECENT_MS (one channel's, or with userId null everyone's), and their states. */
async function recentFor(userId, now = Date.now()) {
    const recent = await db.all(`SELECT ${CARD_COLUMNS} FROM chat_messages WHERE timestamp >= ? AND is_global = 1 AND message_type = 'system'
        AND is_deleted = 0 AND metadata LIKE '%live_link%' AND (auto_delete_at IS NULL OR datetime(auto_delete_at) > ov_now()) ORDER BY id`, [stamp(now - RECENT_MS)]);
    const ids = [...new Set(recent.map(cardOf).filter(Boolean))];
    if (userId !== null) {
        const mine = ids.length && userId ? new Set((await db.all(`SELECT id FROM ctx_streams WHERE user_id = ? AND id IN (${marks(ids.length)})`, [userId, ...ids])).map((r) => Number(r.id))) : new Set();
        for (let i = recent.length - 1; i >= 0; i--) if (!mine.has(cardOf(recent[i]))) recent.splice(i, 1);
    }
    return { rows: recent, states: await statesOf(recent, now) };
}
// A card as a public row with its state (public-rows.js: the frame's own sanitizer passes a non-chat frame's rows as they are).
const publicCard = (m, st) => require('./public-rows').publicRows([{ ...m, is_global: true, live_card: st }])[0];

/** The recent cards with their states, for a Global delta: a page that missed a live-card frame (its socket was away) hears it. */
async function recent() {
    try {
        const { rows, states } = await recentFor(null);
        return rows.filter((m) => states.has(Number(m.id))).map((m) => publicCard(m, states.get(Number(m.id))));
    } catch (err) { console.warn('[LiveCards] recent read failed:', err.message); return []; }
}

/** Every open Global page hears the channel's cards as they are now. `joined`: a recording line that became part of one. */
async function push(chatServer, userId, joined = null) {
    if (!userId) return;
    const { rows, states } = await recentFor(userId);
    for (const m of rows) {
        const st = states.get(Number(m.id));
        if (!st) continue;
        const frame = { type: 'live-card', message: publicCard(m, st) };
        if (joined && joins(joined, st)) frame.joined = [Number(joined.id)];
        await chatServer.broadcastGlobal(frame);
    }
}

const ownerOf = async (streamId) => (streamId ? Number((await db.get('SELECT user_id FROM ctx_streams WHERE id = ?', [streamId]))?.user_id) || null : null);

/** A stream ended or went live: its channel's cards. */
async function streamChanged(chatServer, streamId) {
    try { await push(chatServer, await ownerOf(Number(streamId))); } catch (err) { console.warn('[LiveCards] push failed:', err.message); }
}

/**
 * A Global recording line: the channel it is of (the channel's own line of it, which Live says just before) and whether
 * it joins one of that channel's ended cards.
 */
async function cardJoinedBy(vod) {
    const url = httpsUrl((metaOf(vod) || {}).url), said = msOf(vod.timestamp);
    if (!url || kindOf(vod) !== 'vod_link' || !Number.isFinite(said)) return { userId: null, joined: false };
    const like = `%"url":${JSON.stringify(url).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const twin = await db.get(`SELECT stream_id FROM chat_messages WHERE id < ? AND timestamp >= ? AND stream_id IS NOT NULL AND is_global = 0
        AND message_type = 'system' AND is_deleted = 0 AND metadata LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT 1`, [Number(vod.id), stamp(said - JOIN_MS), like]);
    const userId = twin && await ownerOf(Number(twin.stream_id));
    if (!userId) return { userId: null, joined: false };
    const { states } = await recentFor(userId, said);
    return { userId, joined: [...states.values()].some((st) => joins(vod, st)) };
}

/**
 * A Global system line Live just said (internal-ingress.js deliverMessage), before it is sent. A go-live line: the
 * channel's older cards end where it begins. A recording line that joins its ended card: the card changes, and the
 * line is not sent on its own (true).
 */
async function globalLine(chatServer, frame) {
    try {
        const kind = isGlobalSystem(frame) && kindOf(frame);
        if (kind === 'live_link') { await push(chatServer, await ownerOf(cardOf(frame))); return false; }
        const { userId, joined } = await cardJoinedBy(frame);
        if (!joined) return false;
        await push(chatServer, userId, frame);
        return true;
    } catch (err) {
        console.warn('[LiveCards] global line:', err.message);
        return false;
    }
}

module.exports = { attach, recent, statesOf, streamChanged, globalLine, streamIdOf, RESUME_MS, JOIN_MS };
