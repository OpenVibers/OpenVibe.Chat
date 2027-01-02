'use strict';
/**
 * Global's go-live cards turn into the past when the stream ends (12-23, the owner on openvibe.live/chat signed out:
 * "finditfixit is live · Live now 21:13" stood above "Saved broadcast 21:28" of the same stream an hour and more later).
 * Live posts the card once and never changes it (Live server/streaming/live-global.js). The line has no stream id; the
 * stream is the one its picture names (/api/thumbnails/first-<id>.jpg, or stream-<id>-<n>.jpg on older lines). Older
 * pictureless lines can name it in the durable Live announcement receipt instead. The
 * card's state comes from Chat's copy of Live's streams (ctx_streams, live-context.js). It is read again on every Global
 * read, so old rows are right too, and it is pushed to open pages as a `live-card` frame when a stream ends or starts,
 * and when a go-live or recording line comes in:
 *   live     its stream is live, or a later stream of the same channel is. That later stream must be in the same
 *            slot, start within RESUME_MS of the last one's end, and be proved to have no card of its own (an old line
 *            whose receipt cannot be read, or names two streams, proves nothing: the broadcast stops before it). This is
 *            how Live joins a resumed part to its broadcast (Live's broadcastPath), and a resumed part gets no new card.
 *   ended    "<name> was live · 15 min". Its button leads to the recording when the channel's chat was told of one,
 *            else to the channel. A Global recording line said within JOIN_MS of the end joins the card.
 *   unknown  the stream is not in the copy, or a read failed: the card stays as Live posted it (never "ended" by error).
 *   hidden   its stream is unlisted (Live #1887; a card posted before its slot was made unlisted, or by an older Live):
 *            the card is left out of every Global read and delta, and open pages are told to take it down.
 */
const db = require('../db/database');
const { listedSql, isStreamListed } = require('../live-context');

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
const isLiveCard = (m) => isGlobalSystem(m) && kindOf(m) === 'live_link';
const cardOf = (m) => (isLiveCard(m) ? streamIdOf(metaOf(m)) : null);
const LEGACY_NO_PICTURE_BEFORE = Date.parse('2026-12-16T00:00:00Z');

/**
 * Resolve old lines from the receipt Live wrote with the message, never by guessing a channel or a time.
 * → { ids: Map(message id → stream id), unsure: Set(stream id) | null }. `unsure` is what an old line might name but was
 * not proved to: the streams of competing receipts, and null (anything) when the receipt read failed. A stream not in
 * `ids` is only known to have no card when `unsure` is a set without it.
 */
async function cardIds(cards) {
    const ids = new Map(), missing = new Set(), unsure = new Set();
    for (const m of cards) {
        if (!isLiveCard(m)) continue;
        const id = Number(m.id), streamId = cardOf(m);
        if (streamId && id) { ids.set(id, streamId); continue; }
        const thumb = metaOf(m)?.thumb;
        if (Number.isSafeInteger(id) && id > 0 && (thumb == null || thumb === '') && msOf(m.timestamp) < LEGACY_NO_PICTURE_BEFORE) missing.add(id);
    }
    if (!missing.size) return { ids, unsure };
    // The old Live producer's Global key named the stream exactly. Use the existing message-ID receipt index
    // (0103), only completed Live message receipts, and never return the receipt as public card metadata.
    const candidates = new Map();
    try {
        const rows = await db.all(`SELECT key, CASE WHEN result IS JSON OBJECT THEN result::jsonb ->> 'id' END AS message_id
            FROM chat_ingress_applied WHERE principal = 'svc:live' AND family = 'messages' AND delivered = 1
            AND (CASE WHEN result IS JSON OBJECT THEN result::jsonb ->> 'id' END) IN (${marks(missing.size)})
            AND key LIKE 'live:link:%:global'`, [...missing].map(String));
        for (const row of rows) {
            const id = Number(row.message_id);
            const match = /^live:link:([1-9]\d{0,11}):global$/.exec(row.key);
            if (!missing.has(id) || !match) continue;
            if (!candidates.has(id)) candidates.set(id, new Set());
            candidates.get(id).add(Number(match[1]));
        }
    } catch (err) {
        // The picture-backed cards still work when the legacy lookup is unavailable.
        console.warn('[LiveCards] legacy identity read failed');
        return { ids, unsure: null };
    }
    for (const [id, possible] of candidates) {
        if (possible.size === 1) ids.set(id, possible.values().next().value);
        else for (const streamId of possible) unsure.add(streamId);
    }
    return { ids, unsure };
}

/** card rows → Map(message id → state). A card left out is unknown. */
async function statesOf(cards, now = Date.now()) {
    const out = new Map();
    const { ids: resolved } = await cardIds(cards);
    const list = cards.map((m) => ({ m, id: Number(m.id), streamId: resolved.get(Number(m.id)) })).filter((c) => c.streamId && c.id);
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
    // true: it has one; false: proved it has none; null: an old line's receipt could not be read or names more than one
    // stream, so it may have one. Only a proved "none" joins it to the broadcast: an unknown one ends the chain, else a
    // broadcast that ended would turn live again on a later stream's failed read (and its Watch lead into the past).
    const carded = new Set(list.map((c) => c.streamId));
    const ownCard = async (s) => {
        if (carded.has(Number(s.id))) return true;
        const t = msOf(s.started_at);
        const rows = await db.all(`SELECT id, metadata, timestamp, is_global, message_type FROM chat_messages WHERE timestamp >= ? AND timestamp <= ? AND is_global = 1
            AND message_type = 'system' AND is_deleted = 0 AND metadata LIKE '%live_link%'`, [stamp(t - 60_000), stamp(t + 3600_000)]);
        const { ids: named, unsure } = await cardIds(rows);
        if ([...named.values()].includes(Number(s.id))) return true;
        return unsure && !unsure.has(Number(s.id)) ? false : null;
    };
    const ended = [];
    for (const c of list) {
        if (out.has(c.id)) continue;
        const streams = parts.get(userOf.get(c.streamId)) || [];
        const at = streams.findIndex((s) => Number(s.id) === c.streamId);
        if (at < 0) continue;
        const chain = [streams[at]];
        for (const s of streams.slice(at + 1)) {
            const prev = chain[chain.length - 1];
            if (Number(s.managed_stream_id || 0) !== Number(prev.managed_stream_id || 0) || !(msOf(s.started_at) - msOf(prev.ended_at) <= RESUME_MS)
                || Number(s.unlisted) === 1 || (await ownCard(s)) !== false) break;
            chain.push(s);
        }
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
    return out;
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
    const cards = messages.filter(isLiveCard);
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
