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
 *   ended    "<name> was live · 15 min". Its button leads to the recording when the channel's chat was told of one,
 *            else to the channel. A Global recording line said within JOIN_MS of the end joins the card.
 *   unknown  the stream is not in the copy, or a read failed: the card stays as Live posted it (never "ended" by error).
 *   hidden   its stream is unlisted (Live #1887; a card posted before its slot was made unlisted, or by an older Live):
 *            the card is left out of every Global read and delta, and open pages are told to take it down.
 */
const db = require('../db/database');
const { listedSql, isStreamListed, publicStreamStates } = require('../live-context');

const RESUME_MS = 30 * 60_000;
const JOIN_MS = 10 * 60_000;
const priorJoin = new WeakMap(); // keep an existing merged announcement merged during an incomplete recording read
const RECENT_MS = 24 * 3600_000;   // how far back a push looks for a channel's cards on open pages

const metaOf = (m) => { const v = m && m.metadata; if (!v) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
const httpsUrl = (u) => (typeof u === 'string' && /^https:\/\/[^\s"'<>]+$/.test(u) ? u : null);
// Public recording page aliases used by the old and new card writers; no arbitrary destination inspection.
const vodIdOf = (u) => Number(/^https:\/\/(?:openvibe\.live\/vod\/|openvibe\.video\/v\/)([1-9]\d*)$/.exec(String(u || ''))?.[1]) || null;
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
    const owners = await db.all(`SELECT s.id, s.user_id, CASE WHEN ${listedSql('s', 'ms')} THEN 1 ELSE 0 END AS listed FROM ctx_streams s
        LEFT JOIN ctx_managed_streams ms ON ms.id = s.managed_stream_id WHERE s.id IN (${marks(ids.length)})`, ids);
    const unlisted = new Set(owners.filter((r) => Number(r.listed) !== 1).map((r) => Number(r.id)));
    for (const c of list) if (unlisted.has(c.streamId)) out.set(c.id, { hidden: true, checked_at: now });
    const userOf = new Map(owners.filter((r) => r.user_id).map((r) => [Number(r.id), Number(r.user_id)]));
    const from = new Map();   // channel → its oldest card's stream
    for (const c of list) { const u = userOf.get(c.streamId); if (u) from.set(u, Math.min(from.get(u) || Infinity, c.streamId)); }
    const parts = new Map();
    for (const [u, first] of from) parts.set(u, await db.all('SELECT id, managed_stream_id, is_live, started_at, ended_at, COALESCE(unlisted, 0) AS unlisted FROM ctx_streams WHERE user_id = ? AND id >= ? ORDER BY id LIMIT 200', [u, first]));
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
    const ended = [], chains = new Map();
    for (const c of list) {
        if (out.has(c.id)) continue;
        const streams = parts.get(userOf.get(c.streamId)) || [];
        const at = streams.findIndex((s) => Number(s.id) === c.streamId);
        if (at < 0) { chains.set(c.id, [c.streamId]); continue; }
        const chain = [streams[at]];
        for (const s of streams.slice(at + 1)) {
            const prev = chain[chain.length - 1];
            if (Number(s.managed_stream_id || 0) !== Number(prev.managed_stream_id || 0) || !(msOf(s.started_at) - msOf(prev.ended_at) <= RESUME_MS)
                || Number(s.unlisted) === 1 || await ownCard(s)) break;
            chain.push(s);
        }
        chains.set(c.id, chain.map((s) => Number(s.id)));
        if (chain.some((s) => Number(s.is_live) === 1)) { out.set(c.id, { live: true, checked_at: now }); continue; }
        const end = msOf(chain[chain.length - 1].ended_at), start = msOf(chain[0].started_at);
        const st = { live: false, ended_at: Number.isFinite(end) ? new Date(end).toISOString() : null,
            seconds: Number.isFinite(end) && Number.isFinite(start) && end > start ? Math.round((end - start) / 1000) : null, url: null, checked_at: now };
        out.set(c.id, st);
        ended.push({ st, streams: chain.map((s) => Number(s.id)) });
    }
    // The recording: the line Live said in the channel's own chat (it has the stream; Global's copy does not).
    const all = ended.flatMap((e) => e.streams);
    if (all.length) {
        const said = await db.all(`SELECT stream_id, metadata FROM chat_messages WHERE stream_id IN (${marks(all.length)}) AND message_type = 'system'
            AND is_global = 0 AND is_deleted = 0 AND metadata LIKE '%vod_link%' AND (auto_delete_at IS NULL OR datetime(auto_delete_at) > ov_now())
            ORDER BY id DESC`, all);
        for (const e of ended) {
            const row = said.find((r) => e.streams.includes(Number(r.stream_id)) && kindOf(r) === 'vod_link' && httpsUrl(metaOf(r).url));
            if (!row) continue;
            const meta = metaOf(row);
            e.st.url = meta.url;
            if (httpsUrl(meta.thumbnail_url)) e.st.thumb = meta.thumbnail_url;
            if (Number(meta.duration) > 0) e.st.rec_seconds = Math.round(Number(meta.duration));
        }
    }
    // Fresh public playback answers complement the local channel chain. An unknown answer keeps the old
    // projection; a resumed stream is live if its current part is live, not because the original part ended.
    const newest = [...chains.values()].reverse();
    const fresh = await publicStreamStates([...newest.map((chain) => chain[chain.length - 1]), ...newest.flatMap((chain) => chain.slice(0, -1).reverse())]);
    mergePublicStates(out, chains, fresh, now);
    return out;
}

// Apply only the returned presentation facts. Missing rows are not a statement about the stream.
function mergePublicStates(out, chains, fresh, now) {
    for (const [id, chain] of chains) {
        const last = fresh.get(chain[chain.length - 1]);
        if (chain.some((sid) => fresh.get(sid)?.live === true)) { out.set(id, { live: true, checked_at: now, public_state: true }); continue; }
        if (!last) continue;
        const old = out.get(id);
        const replay = [...chain].reverse().map((sid) => fresh.get(sid)).find((st) => st && !st.live && st.vod_id);
        const state = old && old.live === false ? { ...old } : { live: false, checked_at: now };
        state.live = false; state.public_state = true;
        // Only a returned public recording is named by this fresh answer. Preserve the prior display
        // metadata when it describes the same recording; otherwise use the card's own first picture.
        const url = replay ? `https://openvibe.video/v/${replay.vod_id}` : null;
        if (state.url !== url && !(replay && vodIdOf(state.url) === replay.vod_id)) { delete state.thumb; delete state.rec_seconds; }
        state.settled = chain.every((sid) => fresh.get(sid)?.settled === true);
        if (!url && !state.settled && state.url) priorJoin.set(state, state.url);
        state.url = url;
        out.set(id, state);
    }
}

/** Does this Global recording line join an ended card's state? */
function joins(vod, st) {
    const meta = metaOf(vod), url = st && (st.url || priorJoin.get(st));
    if (!st || st.live || !url || !st.ended_at || !meta || meta.kind !== 'vod_link' || (meta.url !== url && !(vodIdOf(meta.url) && vodIdOf(meta.url) === vodIdOf(url)))) return false;
    const said = msOf(vod.timestamp);
    return Number.isFinite(said) && said - msOf(st.ended_at) <= JOIN_MS;
}

/** A Global read's rows (in place): each card gets its live_card, a recording that joined a card leaves the list. */
async function attach(messages) {
    const cards = messages.filter((m) => cardOf(m));
    if (!cards.length) return messages;
    let states;
    try { states = await statesOf(cards); } catch (err) { console.warn('[LiveCards] state read failed:', err.message); return messages; }
    for (const m of cards) if (states.has(Number(m.id))) m.live_card = states.get(Number(m.id));
    const ended = [...states.values()].filter((st) => !st.live && !st.hidden);
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m.live_card && m.live_card.hidden) messages.splice(i, 1);
        else if (isGlobalSystem(m) && kindOf(m) === 'vod_link' && ended.some((st) => joins(m, st))) messages.splice(i, 1);
    }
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
        return rows.filter((m) => states.has(Number(m.id)) && !states.get(Number(m.id)).hidden).map((m) => publicCard(m, states.get(Number(m.id))));
    } catch (err) { console.warn('[LiveCards] recent read failed:', err.message); return []; }
}

/** Every open Global page hears the channel's cards as they are now. `joined`: a recording line that became part of one. */
async function push(chatServer, userId, joined = null) {
    if (!userId) return;
    const { rows, states } = await recentFor(userId);
    for (const m of rows) {
        const st = states.get(Number(m.id));
        if (!st) continue;
        if (st.hidden) { await chatServer.broadcastGlobal({ type: 'delete-messages', ids: [Number(m.id)] }); continue; }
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
 * A Global system line Live just said (internal-ingress.js deliverMessage), before it is sent. A go-live line: the
 * channel's older cards end where it begins, and the line is not sent when its stream is unlisted (true). A recording line that joins its ended card: the card changes, and the
 * line is not sent on its own (true).
 */
async function globalLine(chatServer, frame) {
    try {
        const kind = isGlobalSystem(frame) && kindOf(frame);
        if (kind === 'live_link') {
            // A card for an unlisted stream (an older Live posts them) is kept but never sent; reads leave it out too. A
            // check that fails sends nothing either (the next read shows a listed card).
            let listed = false;
            try { listed = await isStreamListed(cardOf(frame)); } catch (err) { console.warn('[LiveCards] unlisted check:', err.message); }
            await push(chatServer, await ownerOf(cardOf(frame)));
            return !listed;
        }
        if (kind !== 'vod_link' || !httpsUrl(metaOf(frame).url)) return false;
        const like = `%"url":${JSON.stringify(metaOf(frame).url).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
        const twin = await db.get(`SELECT stream_id FROM chat_messages WHERE id < ? AND stream_id IS NOT NULL AND is_global = 0 AND message_type = 'system'
            AND is_deleted = 0 AND metadata LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT 1`, [Number(frame.id), like]);
        const userId = twin && await ownerOf(Number(twin.stream_id));
        if (!userId) return false;
        const { states } = await recentFor(userId);
        if (![...states.values()].some((st) => joins(frame, st))) return false;
        await push(chatServer, userId, frame);
        return true;
    } catch (err) {
        console.warn('[LiveCards] global line:', err.message);
        return false;
    }
}

module.exports = { attach, recent, statesOf, streamChanged, globalLine, streamIdOf, RESUME_MS, JOIN_MS };
