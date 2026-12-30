/**
 * history-store.js — the one place that answers "what happened in this chat room?".
 *
 * Rooms:  'global' | 'channel:<userId>'        (the stream route keeps its own scope logic)
 * Reads:
 *   page(room, { limit, before })      newest `limit` rows, newest→oldest — the first paint
 *   delta(room, { afterId, limit })    rows with id > afterId, oldest→newest — reopen, reconnect,
 *                                      tab focus. Cheap: a primary-key range scan, no reverse.
 *                                      Plus `deleted_ids` (deletedIds below): the rows at or under
 *                                      the cursor that are deleted now, so a reader that was away
 *                                      drops them too (reconnect convergence, roadmap D22).
 * Every answer carries `latest_id`, the cursor the client stores; `complete:false` on a delta
 * means the gap was bigger than `limit` and the client should take a fresh page instead.
 *
 * Backing store is Chat's SQLite through `db`; authors, streams and slots are joined from the
 * ctx_* projections of Live data that server/live-context.js keeps (moved from OpenVibe.Live, W6). `memo` collapses identical page reads inside a
 * short window (a burst of reconnects after a deploy used to run the five-table global join
 * once per socket). Swapping in a ring buffer or Redis later means replacing `readPage` /
 * `readDelta` and calling `invalidate(room)` from the write path — nothing in the routes changes.
 */
const relayVisibility = require('./relay-visibility');
const { publicRows } = require('./public-rows');
const db = require('../db/database');
const linkCards = require('./link-cards');
const linkPreviews = require('./link-previews');
const liveCards = require('./live-cards');
const { listedSql, isStreamListed } = require('../live-context');

const PAGE_MEMO_MS = 2000;
const MAX_LIMIT = 500;

const GLOBAL_TYPES = "('chat', 'system', 'channel-sound', 'soundboard', 'donation')";
const GLOBAL_SELECT = `SELECT cm.*, u.avatar_url, u.profile_color, u.role, u.display_name,
              u.username AS core_username, COALESCE(cm.subject_id, u.subject_id) AS subject,
              COALESCE(su.username, cu.username) AS stream_channel,
              COALESCE(su.subject_id, cu.subject_id) AS stream_channel_subject,
              COALESCE(su.display_name, cu.display_name, su.username, cu.username) AS stream_channel_name,
              s.is_live AS source_is_live,
              s.managed_stream_id AS source_managed_id,
              COALESCE(ms.title, s.title) AS source_stream_title,
              ms.slug AS source_slug
       FROM chat_messages cm
       LEFT JOIN ctx_users u ON cm.user_id = u.id
       LEFT JOIN ctx_streams s ON cm.stream_id = s.id
       LEFT JOIN ctx_users su ON s.user_id = su.id
       LEFT JOIN ctx_users cu ON cm.channel_user_id = cu.id
       LEFT JOIN ctx_managed_streams ms ON s.managed_stream_id = ms.id
       WHERE cm.is_deleted = 0 AND cm.message_type IN ${GLOBAL_TYPES}
         AND (cm.auto_delete_at IS NULL OR datetime(cm.auto_delete_at) > datetime('now'))
         AND ${listedSql('s', 'ms')}`;   // not a line said in an unlisted stream (Live #1884; chat-server forwardToGlobal)

const CHANNEL_SELECT = `SELECT cm.*, u.avatar_url, u.profile_color, u.role, u.display_name,
              u.username AS core_username, COALESCE(cm.subject_id, u.subject_id) AS subject,
              s.title AS source_stream_title, s.managed_stream_id AS source_managed_id,
              s.is_live AS source_is_live, ms.slug AS source_slug,
              COALESCE(bu.username, cu.username) AS source_channel
       FROM chat_messages cm
       LEFT JOIN ctx_users u ON cm.user_id = u.id
       LEFT JOIN ctx_streams s ON cm.stream_id = s.id
       LEFT JOIN ctx_managed_streams ms ON s.managed_stream_id = ms.id
       LEFT JOIN ctx_users bu ON s.user_id = bu.id
       LEFT JOIN ctx_users cu ON cm.channel_user_id = cu.id
       WHERE cm.channel_user_id = ? AND cm.is_deleted = 0 AND COALESCE(cm.is_filtered, 0) = 0
         AND (cm.auto_delete_at IS NULL OR datetime(cm.auto_delete_at) > datetime('now'))`;

/**
 * A channel's history spans all of its streams, and a line said in an unlisted stream stays with its link (Live #1887):
 * it is read only by a reader in that slot (`streamId`: the stream they read; `managedId`: its slot) or by `every`
 * (channel-history.js seesEverySlot: the channel's owner, its moderators, staff who moderate chat). Lines said off
 * stream and in listed streams are everybody's. The condition reads the joined `s` and `ms` of CHANNEL_SELECT.
 */
function slotLines(reader = {}) {
    if (reader && reader.every) return { sql: '', params: [] };
    return { sql: ` AND (${listedSql('s', 'ms')} OR cm.stream_id = ? OR s.managed_stream_id = ?)`,
        params: [Number(reader && reader.streamId) || 0, Number(reader && reader.managedId) || 0] };
}
const readerKey = (reader) => (reader && reader.every ? 'every' : `${Number(reader && reader.streamId) || 0}.${Number(reader && reader.managedId) || 0}`);

function clampLimit(v, dflt = 500) {
    const n = parseInt(v, 10);
    return Math.min(Number.isFinite(n) && n > 0 ? n : dflt, MAX_LIMIT);
}

function parseRoom(room) {
    if (room === 'global') return { kind: 'global' };
    const m = /^channel:(\d+)$/.exec(String(room || ''));
    if (m) return { kind: 'channel', userId: parseInt(m[1], 10) };
    throw new Error(`history-store: unknown room "${room}"`);
}

function baseSql(r, { channelUsername, reader } = {}) {
    if (r.kind === 'global') {
        const params = [];
        let sql = GLOBAL_SELECT;
        if (channelUsername) { sql += ` AND LOWER(COALESCE(su.username, cu.username)) = LOWER(?)`; params.push(channelUsername); }
        return { sql, params };
    }
    const slot = slotLines(reader);
    return { sql: CHANNEL_SELECT + slot.sql, params: [r.userId, ...slot.params] };
}

async function tipId() {
    try { const r = await db.get('SELECT MAX(id) AS id FROM chat_messages'); return (r && r.id) || 0; } catch { return Date.now(); }
}
const latestIdOf = (rows) => rows.reduce((m, x) => (x && x.id > m ? x.id : m), 0);

// ── reads ──────────────────────────────────────────────────────────────────────────────────────
const memo = new Map(); // key → { at, value }
function memoGet(key) {
    const hit = memo.get(key);
    if (hit && Date.now() - hit.at < PAGE_MEMO_MS) return hit.value;
    if (hit) memo.delete(key);
    return null;
}
function memoSet(key, value) {
    memo.set(key, { at: Date.now(), value });
    if (memo.size > 64) { const oldest = memo.keys().next().value; memo.delete(oldest); }
}

async function readPage(r, { limit, before, channelUsername, reader }) {
    const { sql, params } = baseSql(r, { channelUsername, reader });
    let q = sql;
    if (before) { q += ' AND cm.id < ?'; params.push(before); }
    // The page order is the primary key alone (plan T3 decision 2): ids are monotonic in insert order,
    // so this is the same order as before, and idx_chat_page_live serves it without a sort on PostgreSQL.
    q += ' ORDER BY cm.id DESC LIMIT ?'; params.push(limit + 1);
    const rows = await db.all(q, params);
    return { rows: rows.slice(0, limit), more: rows.length > limit };
}

async function readDelta(r, { afterId, limit, channelUsername, reader }) {
    const { sql, params } = baseSql(r, { channelUsername, reader });
    // One more than asked: if it comes back, the gap is bigger than the client can splice in.
    const q = `${sql} AND cm.id > ? ORDER BY cm.id ASC LIMIT ?`;
    params.push(afterId, limit + 1);
    return await db.all(q, params);
}

/** publicRows, but `held` stays for the global room's rules (global-standard.js), which take their turn after it. The routes run publicRows once more on what they send. */
const guests = new WeakMap();   // row → the guest number publicRows takes away (guest-labels.js)
const guestOf = (row) => guests.get(row) || row.anon_id || null;
function publicKeepingHeld(messages) {
    const held = messages.map((m) => m.held);
    for (const m of messages) if (m.anon_id) guests.set(m, m.anon_id);
    publicRows(messages);
    messages.forEach((m, i) => { if (held[i] != null) m.held = held[i]; });
    return messages;
}

/**
 * Newest rows of a room, newest→oldest. `before` is an exclusive message id cursor. `reader`: who reads a channel's
 * history, for its unlisted streams' lines (slotLines); none reads only the listed ones.
 * @returns {{ messages: object[], latest_id: number, more: boolean, next_before?: number }}
 */
async function page(room, { limit, before, channelUsername, decorate, fresh, reader } = {}) {
    const r = parseRoom(room);
    const lim = clampLimit(limit);
    // The newest row id is part of the memo key, so a memoised page can never miss a message:
    // one primary-key lookup instead of the five-table join for every repeat reader in the window.
    const key = !before && !fresh ? `${room}|${lim}|${channelUsername || ''}|${r.kind === 'channel' ? readerKey(reader) : ''}|${await tipId()}` : null;
    let page = key ? memoGet(key) : null;
    if (!page) {
        page = await readPage(r, { limit: lim, before, channelUsername, reader });
        if (key) memoSet(key, page);
    }
    // Copies: the page memo holds the rows, and a refreshed card must not change what the next reader sees.
    const rows = page.rows;
    const visible = (await relayVisibility.filter(rows)).map((x) => ({ ...x }));
    const messages = decorate ? decorate(visible) : visible;
    if (r.kind === 'global') await require('./global-attachments').hydrate(messages);
    // Go-live cards as they are now (ended, joined by their recording), not as they were posted (live-cards.js).
    if (r.kind === 'global') await liveCards.attach(messages);
    await linkCards.hydrate(messages, 'chat_messages');
    await linkPreviews.attach(messages, 'chat');
    for (const message of messages) delete message.edit_history;
    await require('./reply-ref').hydrateRows(messages, { global: r.kind === 'global' });
    (r.kind === 'global' ? publicKeepingHeld : publicRows)(messages);
    return { messages, latest_id: latestIdOf(rows), more: page.more,
        ...(r.kind === 'global' && rows.length ? { next_before: rows.at(-1).id } : {}) };
}

/**
 * Everything after a cursor, oldest→newest. `complete:false` = more than `limit` rows were
 * missing; take a fresh page instead of splicing.
 * @returns {{ messages: object[], latest_id: number, complete: boolean }}
 */
async function delta(room, { afterId, limit, channelUsername, decorate, withLiveCards = false, reader } = {}) {
    const r = parseRoom(room);
    const lim = clampLimit(limit, 200);
    const after = Math.max(0, parseInt(afterId, 10) || 0);
    let rows = await readDelta(r, { afterId: after, limit: lim, channelUsername, reader });
    const complete = rows.length <= lim;
    if (!complete) rows = rows.slice(0, lim);
    const visible = (await relayVisibility.filter(rows)).map((x) => ({ ...x }));
    const messages = decorate ? decorate(visible) : visible;
    if (r.kind === 'global') await require('./global-attachments').hydrate(messages);
    if (r.kind === 'global') await liveCards.attach(messages);
    await linkCards.hydrate(messages, 'chat_messages');
    await linkPreviews.attach(messages, 'chat');
    for (const message of messages) delete message.edit_history;
    await require('./reply-ref').hydrateRows(messages, { global: r.kind === 'global' });
    (r.kind === 'global' ? publicKeepingHeld : publicRows)(messages);
    const out = { messages, latest_id: latestIdOf(rows) || after, complete, deleted_ids: await deletedIds(room, after, { reader }) };
    // And the recent cards' states: a reader whose socket was away when a stream ended hears it here.
    if (r.kind === 'global' && after && withLiveCards) out.live_cards = await liveCards.recent();
    return out;
}

/**
 * What a reader holding rows up to `afterId` may still show but a fresh page no longer would: the
 * ids at or under the cursor, among the room's newest DELETED_WINDOW rows (a page shows at most
 * MAX_LIMIT), that are deleted or past their auto-delete time. Ids only; one the reader never had
 * is a no-op for it. Rooms: 'global', 'channel:<userId>', 'stream:<streamId>'. A channel's `reader` (slotLines) also
 * drops the lines of an unlisted stream it does not read.
 * @returns {number[]} oldest→newest
 */
const DELETED_WINDOW = 2 * MAX_LIMIT;
async function deletedIds(room, afterId, { reader } = {}) {
    const after = Math.max(0, parseInt(afterId, 10) || 0);
    if (!after) return [];
    const m = /^stream:(\d+)$/.exec(String(room || ''));
    const r = m ? { kind: 'stream', streamId: parseInt(m[1], 10) } : parseRoom(room);
    const scope = r.kind === 'global' ? { where: `message_type IN ${GLOBAL_TYPES}`, params: [] }
        : r.kind === 'channel' ? { where: 'channel_user_id = ?', params: [r.userId] }
            : { where: 'stream_id = ?', params: [r.streamId] };
    // Global also leaves out the lines of a stream unlisted since the reader had them (GLOBAL_SELECT).
    // A channel: the lines of an unlisted stream this reader is not in (slotLines).
    const inSlot = r.kind === 'channel' && !(reader && reader.every)
        ? { sql: ' OR s.id = ? OR s.managed_stream_id = ?', params: [Number(reader && reader.streamId) || 0, Number(reader && reader.managedId) || 0] } : null;
    const unlisted = r.kind === 'global' || inSlot ? `OR EXISTS (SELECT 1 FROM ctx_streams s LEFT JOIN ctx_managed_streams ms ON ms.id = s.managed_stream_id
            WHERE s.id = recent.stream_id AND NOT (${listedSql('s', 'ms')}${inSlot ? inSlot.sql : ''}))` : '';
    // Visible = what page()/delta() return; everything else in the window is reported.
    return (await db.all(`SELECT id FROM (
            SELECT id, is_deleted, is_filtered, auto_delete_at, stream_id FROM chat_messages
            WHERE ${scope.where} AND id <= ? ORDER BY id DESC LIMIT ?) AS recent
        WHERE NOT (is_deleted = 0 AND ${r.kind === 'channel' ? 'COALESCE(is_filtered, 0) = 0 AND' : ''}
            (auto_delete_at IS NULL OR COALESCE(datetime(auto_delete_at) > datetime('now'), false))) ${unlisted}
        ORDER BY id`, [...scope.params, after, DELETED_WINDOW, ...(inSlot ? inSlot.params : [])])).map((x) => x.id);
}

/**
 * Whether Global's feed shows message `id` (page()/delta() plus the global room's own rules, global-standard.js), so a
 * reply said in Global quotes only a line its readers can read there: not a deleted, expired or legacy is_deleted NULL
 * row, not a type Global leaves out (a command, a TTS line, a clip), not a hidden relay user's line, and not a mirrored
 * channel line Global hides (a wall, a line with no words, a recording line, a short line of a slur spelled across the
 * sender's lines). Answers the row (the columns the quote needs) or null.
 */
const NEIGHBOURS = 24;   // global-standard's run guard keeps a sender's last 24 short lines
const FEED_COLUMNS = 'id, held, user_id, anon_id, username, message, message_type, metadata, source_platform, timestamp, stream_id, channel_user_id, is_global, card, is_filtered';
const FEED_LIVE = `is_deleted = 0 AND message_type IN ${GLOBAL_TYPES}
         AND (auto_delete_at IS NULL OR datetime(auto_delete_at) > datetime('now'))`;
async function shownInGlobal(id) {
    const n = Number(id);
    if (!Number.isSafeInteger(n) || n < 1) return null;
    const row = await db.get(`SELECT ${FEED_COLUMNS} FROM chat_messages WHERE id = ? AND ${FEED_LIVE}`, [n]);
    if (!row || !(await relayVisibility.filter([row])).length) return null;
    if (row.stream_id && !(await isStreamListed(row.stream_id))) return null;   // said in an unlisted stream (GLOBAL_SELECT)
    const standard = require('./global-standard');
    let feed = [row];
    if ((row.message_type || 'chat') === 'chat' && standard.isShort(row.message)) {
        // A short line can be one piece of a slur spelled across the sender's lines: read it with its neighbours.
        const who = row.user_id ? ['user_id = ?', row.user_id]
            : row.anon_id ? ['user_id IS NULL AND anon_id = ?', row.anon_id]
                : ['user_id IS NULL AND anon_id IS NULL AND username = ?', row.username];
        const near = (cmp, order) => db.all(`SELECT ${FEED_COLUMNS} FROM chat_messages
            WHERE ${who[0]} AND id ${cmp} ? AND ${FEED_LIVE} ORDER BY id ${order} LIMIT ?`, [who[1], n, NEIGHBOURS]);
        const [before, after] = await Promise.all([near('<', 'DESC'), near('>', 'ASC')]);
        feed = [...before, row, ...after];
    }
    return standard.filterFeed(feed).includes(row) ? row : null;
}

const RUN_BACK = 6;   // how many NEIGHBOURS × RUN_MS spans roomPeopleSince follows a run of short lines back
const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const atMs = (s) => { s = String(s || ''); const t = Date.parse(s.includes('T') ? s : s.replace(' ', 'T') + 'Z'); return Number.isFinite(t) ? t : 0; };
/**
 * Ask 53 (Global's AI-room fold): the people's lines Global shows from rooms (stream and channel chat mirrored there) said
 * at or after `since` ('YYYY-MM-DD HH:MM:SS', UTC), newest first, at most `limit`, every room, not only the rooms of the
 * first page, or only `rooms` ({ owners: channel owner ids, subjects: room subjects }) when given. Global's own rules, as
 * page()/delta() and the front page apply them: not deleted or expired, not said in an unlisted stream (GLOBAL_SELECT),
 * not a hidden relay user's line (relay-visibility), not a line the global room does not show (global-standard), not an
 * AI viewer's line, not a line of the people in `hidden` (the reader's blocks).
 * global-standard hides a slur spelled across one sender's short lines wherever they were said, Global included, so a
 * short line is checked with that sender's other lines (any room, Global's own), back to where its run of short lines
 * began, however long before `since` (the page hides a whole run it holds, #1079 review); a short line whose run goes
 * back further than RUN_BACK reads, or whose sender has more lines in one read than it takes, is `unsure` (its room is
 * not known), never counted.
 * Senders are told apart as the page tells them apart: by the public identity its rows carry (publicRows), so with
 * CHAT_GUEST_LABELS=1 a guest is its label for that room and UTC day, not its anon id (a guest's long line in one room
 * does not split its run of short lines in another, which the page hides whole). An old anon-numbered name the page
 * reads as a plain "Guest" (one sender for all of them) cannot be followed by name: such short lines are `unsure`.
 * Nor can a guest's label (it comes from the anon id): a label-named short line (a relay's) with no guest anon id of that
 * label among the short lines to look up is `unsure`.
 * Newest first by id, as page() reads (plan T3 decision 2; global-standard's runs go by id too); the time window bounds
 * each read (idx_chat_timestamp).
 * `more`: there were more lines than `limit`, so a room with none here is not known to be quiet.
 * @returns {{ rows: object[], unsure: object[], more: boolean }}
 */
async function roomPeopleSince({ since, hidden = [], limit = 500, rooms = null } = {}) {
    const standard = require('./global-standard');
    const { publicGuest, isLabel, enabled: labelsOn } = require('./guest-labels');
    // The sender as the page's filterFeed sees it (its rows are publicRows'), and a row in that form for filterFeed.
    const pub = new Map();
    const publicOf = (r) => { if (!pub.has(r)) pub.set(r, publicGuest(r)); return pub.get(r); };
    const senderOf = (r) => standard.senderOf(publicOf(r));
    const n = Math.min(Math.max(1, parseInt(limit, 10) || 500), MAX_LIMIT);
    const blocked = [...hidden].map(Number);
    const scope = rooms ? ' AND (cm.channel_user_id = ANY(?) OR COALESCE(su.subject_id, cu.subject_id) = ANY(?))' : '';
    const scoped = rooms ? [[...new Set(rooms.owners || [])].map(Number).filter(Number.isSafeInteger), [...new Set(rooms.subjects || [])].map(String)] : [];
    const rows = await db.all(`${GLOBAL_SELECT} AND cm.message_type = 'chat' AND COALESCE(cm.is_global, 0) = 0
             AND COALESCE(cm.source_platform, '') <> 'ai' AND NOT (COALESCE(cm.user_id, 0) = ANY(?))${scope}
             AND cm.timestamp >= ? AND ov_ts(cm.timestamp) >= ov_ts(?)
           ORDER BY cm.id DESC LIMIT ?`, [blocked, ...scoped, String(since), String(since), n + 1]);
    const visible = await relayVisibility.filter(rows.slice(0, n));
    const short = visible.filter((r) => standard.isShort(r.message));
    const context = new Map();   // id → a line of a short line's sender, Global's rules applied
    const unsureOf = new Set();  // senders whose short lines this read could not check
    if (short.length) {
        // The senders of the short lines, as global-standard tells senders apart (user, else guest, else name).
        let open = new Set(short.map(senderOf));
        // The page's plain "Guest" (old anon-numbered names, labels on) is one sender no name read can gather.
        if (labelsOn() && open.delete('n:Guest')) unsureOf.add('n:Guest');
        // A guest's label is worked out from its anon id, room and day (guest-labels), so a name read cannot find the
        // guest's lines under it: a line named like a label (a relay's) whose sender has no guest anon id among these
        // short lines to look up may be one guest's run the page hides whole, and this read cannot gather it (#1079 review).
        if (labelsOn()) {
            const looked = new Set(short.filter((r) => !r.user_id && r.anon_id).map(senderOf));
            for (const k of [...open]) if (k.startsWith('n:') && isLabel(k.slice(2)) && !looked.has(k)) { open.delete(k); unsureOf.add(k); }
        }
        const sinceMs = Date.parse(String(since).replace(' ', 'T') + (String(since).includes('T') ? '' : 'Z'));
        const span = NEIGHBOURS * standard.RUN_MS;
        let lo = (Number.isFinite(sinceMs) ? sinceMs : Date.now()) - span, hi = null;
        // A run of short lines has no length limit (consecutive lines at most RUN_MS apart), so one that started before
        // `lo` is followed back, a span at a time, while a sender's oldest line read may still be part of it; a run longer
        // than RUN_BACK spans, or a span with more lines than one read takes, leaves its sender's short lines unsure.
        for (let round = 0; open.size; round++) {
            const of = (pick) => short.filter((r) => open.has(senderOf(r)) && pick(r));
            const users = [...new Set(of((r) => r.user_id).map((r) => Number(r.user_id)))];
            const guests = [...new Set(of((r) => !r.user_id && r.anon_id).map((r) => String(r.anon_id)))];
            // A name-only sender, and a labelled guest's label: a name-only line under the same name is the same sender
            // on the page.
            const names = [...new Set(of((r) => !r.user_id).map((r) => String(publicOf(r).username || '')))];
            const from = sqlTime(lo);
            const got = await db.all(`${GLOBAL_SELECT} AND cm.message_type = 'chat'
                     AND (cm.user_id = ANY(?) OR (cm.user_id IS NULL AND cm.anon_id = ANY(?))
                          OR (cm.user_id IS NULL AND cm.anon_id IS NULL AND COALESCE(cm.username, '') = ANY(?)))
                     AND cm.timestamp >= ? AND ov_ts(cm.timestamp) >= ov_ts(?)${hi === null ? '' : ' AND ov_ts(cm.timestamp) < ov_ts(?)'}
                   ORDER BY cm.id DESC LIMIT ?`, [users, guests, names, from, from, ...(hi === null ? [] : [sqlTime(hi)]), MAX_LIMIT + 1]);
            if (got.length > MAX_LIMIT) { open.forEach((k) => unsureOf.add(k)); break; }
            for (const r of await relayVisibility.filter(got)) context.set(Number(r.id), r);
            // Each open sender's oldest line read (global-standard runs go by id): short and within RUN_MS of `lo`, the
            // run may go on before it.
            const oldest = new Map();
            for (const r of [...context.values(), ...short]) {
                const k = senderOf(r);
                if (open.has(k) && (!oldest.has(k) || Number(r.id) < Number(oldest.get(k).id))) oldest.set(k, r);
            }
            open = new Set([...open].filter((k) => { const r = oldest.get(k); return r && standard.isShort(r.message) && atMs(r.timestamp) - lo <= standard.RUN_MS; }));
            if (open.size && round + 1 >= RUN_BACK) { open.forEach((k) => unsureOf.add(k)); break; }
            hi = lo; lo -= span;
        }
    }
    const byId = new Map(context);
    for (const r of visible) byId.set(Number(r.id), r);
    const kept = new Set(standard.filterFeed([...byId.values()].map(publicOf)));
    const shown = visible.filter((r) => kept.has(publicOf(r)));
    const unsure = shown.filter((r) => standard.isShort(r.message) && unsureOf.has(senderOf(r)));
    return { rows: shown.filter((r) => !unsure.includes(r)), unsure, more: rows.length > n };
}

/** Drop memoised pages for a room (or all rooms). Call from write paths when a tier is added. */
function invalidate(room) {
    if (!room) { memo.clear(); return; }
    for (const k of memo.keys()) if (k.startsWith(`${room}|`)) memo.delete(k);
}

// ── search (12-16, Global's search: "timeline features, search"): the lines that say q, newest first, in the latest
// SEARCH_WINDOW messages only (a primary-key range, so a rare word never scans the whole table).
const SEARCH_WINDOW = 200000;
const likeOf = (q) => `%${String(q).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
async function search(room, { q, before, limit = 30 } = {}) {
    const r = parseRoom(room);
    const { sql, params } = baseSql(r);
    const tip = await tipId();
    let s = `${sql} AND cm.message_type = 'chat' AND cm.message ILIKE ? ESCAPE '\\' AND cm.id > ?`;
    params.push(likeOf(q), Math.max(0, tip - SEARCH_WINDOW));
    if (before) { s += ' AND cm.id < ?'; params.push(before); }
    const n = Math.min(Math.max(1, parseInt(limit, 10) || 30), 50);
    s += ' ORDER BY cm.id DESC LIMIT ?'; params.push(n + 1);
    const rows = await db.all(s, params);
    const scanned = rows.slice(0, n);
    return { messages: publicKeepingHeld(await require('./reply-ref').hydrateRows(await relayVisibility.filter(scanned), { global: r.kind === 'global' })), more: rows.length > n,
        ...(scanned.length ? { next_before: scanned.at(-1).id } : {}) };
}

/** Rows finished as page() finishes them. */
async function finished(rows) {
    const messages = (await relayVisibility.filter(rows)).map((x) => ({ ...x }));
    await require('./global-attachments').hydrate(messages);
    await linkCards.hydrate(messages, 'chat_messages');
    await linkPreviews.attach(messages, 'chat');
    for (const message of messages) delete message.edit_history;
    return publicKeepingHeld(await require('./reply-ref').hydrateRows(messages, { global: true }));
}
/** Lines said in Global and held back (server/chat/held-lines.js, which writes `where` itself), newest first. */
async function heldTyped(where, params, limit) {
    const sql = GLOBAL_SELECT.replace('cm.is_deleted = 0', `cm.is_deleted = 1 AND ${where}`);
    return await finished(await db.all(`${sql} ORDER BY cm.id DESC LIMIT ?`, [...params, limit]));
}
/** One line as Global's history gives it. */
async function globalRow(id) { return (await finished(await db.all(`${GLOBAL_SELECT} AND cm.id = ?`, [id])))[0] || null; }

module.exports = { page, delta, slotLines, heldTyped, globalRow, guestOf, deletedIds, shownInGlobal, roomPeopleSince, invalidate, clampLimit, search, likeOf, SEARCH_WINDOW, PAGE_MEMO_MS, DELETED_WINDOW };
