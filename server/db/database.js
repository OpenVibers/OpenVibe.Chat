/**
 * OpenVibe.Chat — database access (PostgreSQL through openvibe-sdk/db; every helper is async).
 *
 * The chat functions below are OpenVibe.Live's (server/db/database.js) moved as they were:
 * same names, same arguments, same SQL, so Live's forwarded calls (server/bridge/) and the moved
 * chat modules behave exactly as before. What changed:
 *   - Live-owned rows (users, streams) are read from the ctx_* projections that
 *     server/live-context.js maintains, never from Live's database.
 *   - New rows record the author's Network subject (subject_id columns) next to the Live id.
 *   - Writes that are events (a chat message, a DM, a moderation action) add their envelope to
 *     service_outbox in the same transaction (server/events/service-outbox.js).
 */
'use strict';

const path = require('path');
const fs = require('fs');
const { createDb } = require('openvibe-sdk/db');
const config = require('../config');
const { publicArchiveChat } = require('../archive/chat-eligibility');

const MIGRATIONS = path.join(__dirname, '..', '..', 'migrations');
const DEV_PGLITE = path.join(__dirname, '..', '..', 'data', 'pglite');

let db = null;
let _dbReady = false;
let _initPromise = null;
let _idTables = null;   // tables with an `id` column: an INSERT into one returns it (lastInsertRowid)
const _stmts = new Map();

// Tables Chat writes from the cutover on; Live reads them through Chat's internal read API.
const CHAT_TABLES = {
    chat_messages: ['id'],
    dm_conversations: ['id'],
    dm_participants: ['id'],
    dm_messages: ['id'],
    dm_blocks: ['id'],
    tts_voice_overrides: ['identity_key'],
    channel_sounds: ['id'],
    relay_users: ['id'],
    hidden_relay_users: ['id'],
    pending_ip_messages: ['id'],
    stream_first_chats: ['chatter_key', 'channel_user_id'],
    moderation_actions: ['id'],
};

/**
 * The serving handle (ADR-035): DATABASE_URL through PgBouncer (the runtime role, DML only); migrations run
 * first as the owner on DATABASE_DIRECT_URL. Outside production without DATABASE_URL: an embedded PGlite
 * database in data/pglite (CHAT_PGLITE_DIR overrides it; one process). Timestamps stay SQLite-format text
 * (ov_now(), datetime() in migrations/0001_initial.sql).
 */
async function openDb(cfg = config, { log = console } = {}) {
    if (!cfg.db.url) {
        if (cfg.nodeEnv === 'production') throw new Error('DATABASE_URL is not set: production serves from PostgreSQL (OpenVibe.Host roles/data add-service.sh chat)');
        const dir = process.env.CHAT_PGLITE_DIR || DEV_PGLITE;
        if (cfg.nodeEnv !== 'test') log.warn(`[DB] DATABASE_URL unset: embedded PGlite database in ${dir} (development only, one process)`);
        fs.mkdirSync(dir, { recursive: true });
        const d = createDb({ pglite: dir, service: 'chat', log });
        await d.migrate({ dir: MIGRATIONS, log: quiet(log) });
        return d;
    }
    if (!cfg.db.directUrl) throw new Error('DATABASE_DIRECT_URL is not set: migrations run with the owner role on a direct connection');
    const owner = createDb({ url: cfg.db.directUrl, service: 'chat-migrate', max: 1, log });
    try { await owner.migrate({ dir: MIGRATIONS, log: quiet(log) }); } finally { await owner.close(); }
    return createDb({ url: cfg.db.url, service: 'chat', max: cfg.db.max, log });
}
function quiet(log) { return { log() {}, info() {}, warn: (...a) => log.warn(...a), error: (...a) => log.error(...a) }; }

/** Open the process-wide database once, at boot (server/index.js, scripts). */
async function initDb(cfg = config, opts) {
    if (_dbReady && db && _idTables) return db;
    if (_initPromise) return _initPromise;
    const opening = (async () => {
        let opened = db;
        if (!opened && (globalThis.__ovChatTestDbReady || globalThis.__ovChatTestDb)) {
            const ready = globalThis.__ovChatTestDbReady;   // tests (test/helpers/pg-preload.mjs)
            if (typeof ready === 'function') await ready();
            opened = globalThis.__ovChatTestDb;
        }
        if (!opened) opened = await openDb(cfg, opts);
        if (!_idTables) {
            const rows = await opened.many(`SELECT table_name FROM information_schema.columns
                                            WHERE table_schema = current_schema() AND column_name = 'id'`);
            _idTables = new Set(rows.map((r) => r.table_name));
        }
        db = opened;
        _dbReady = true;
        return db;
    })();
    _initPromise = opening;
    try { return await opening; }
    finally { if (_initPromise === opening) _initPromise = null; }
}

/** The process-wide database (openvibe-sdk/db) initDb() opened. */
function getDb() {
    if (!_dbReady || !db) throw new Error('the database is not open: await initDb() at boot');
    return db;
}

/** Tests and tools: use this handle as the process-wide database (null forgets it). */
function setDb(handle) { db = handle; _dbReady = !!handle; _idTables = null; _stmts.clear(); _initPromise = null; }

// An INSERT into a table with an `id` column returns it, preserving the run() result shape.
const INSERT_INTO = /^\s*INSERT\s+INTO\s+([a-z_]+)/i;
function withReturning(sql) {
    if (/\bRETURNING\b/i.test(sql)) return sql;
    const m = INSERT_INTO.exec(sql);
    return m && _idTables && _idTables.has(m[1].toLowerCase()) ? `${sql} RETURNING id` : sql;
}

function stmt(sql) {
    let s = _stmts.get(sql);
    if (!s) {
        s = getDb().prepare(withReturning(sql));
        if (_stmts.size > 500) _stmts.clear();
        _stmts.set(sql, s);
    }
    return s;
}

/** → { changes, lastInsertRowid } (callers pass it on, some into answers). */
async function run(sql, params = []) {
    const r = await stmt(sql).run(...(Array.isArray(params) ? params : [params]));
    return { changes: r.changes, lastInsertRowid: r.lastInsertRowid };
}

async function get(sql, params = []) {
    return stmt(sql).get(...(Array.isArray(params) ? params : [params]));
}

async function all(sql, params = []) {
    return stmt(sql).all(...(Array.isArray(params) ? params : [params]));
}

/** fn runs in one transaction; db calls inside it join it (openvibe-sdk/db ambient transactions). */
async function transaction(fn, opts) {
    return await getDb().tx(async () => await fn(), opts);
}

async function close() {
    const d = db;
    db = null;
    _stmts.clear();
    if (d && d !== globalThis.__ovChatTestDb) { try { await d.close(); } catch { /* */ } }
}

// ── Subjects ──────────────────────────────────────────────────
// Live user id → Network subject (usr_…) from the ctx_users projection. New rows carry it so a
// later wave can drop Live ids.
async function subjectFor(userId) {
    if (!userId) return null;
    try { return (await get('SELECT subject_id FROM ctx_users WHERE id = ?', [userId]))?.subject_id || null; } catch { return null; }
}

function _outbox() { return require('../events/service-outbox'); }
function _ctx() { return require('../live-context'); }
function _expiry() { return require('../chat/expiry'); }

// Ids per chat.message.deleted event (OpenVibe.Events takes up to 1000 per redaction directive).
const DELETED_EVENT_IDS = 500;

/**
 * Announce deleted messages: one chat.message.deleted per DELETED_EVENT_IDS ids, in the caller's
 * transaction. Public like chat.message.created, and it carries only ids (never the text, the
 * author or who deleted it). payload.redacts asks OpenVibe.Events to turn the stored
 * chat.message.created of each id into a tombstone, so the text stops being replayable there.
 */
async function _announceDeleted(ids) {
    const list = [...new Set((ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    // A line One chat everywhere handed out is taken back there too (server/chat/one-chat-out.js flush).
    if (list.length) await run('UPDATE one_chat_out SET deleted_at = ? WHERE message_id = ANY(?) AND deleted_at IS NULL', [Date.now(), list]);
    for (let i = 0; i < list.length; i += DELETED_EVENT_IDS) {
        const part = list.slice(i, i + DELETED_EVENT_IDS);
        await _outbox().emit({
            event_type: 'chat.message.deleted',
            visibility: 'public',
            subject: { type: 'chat_message', id: String(part[0]) },
            payload: {
                message_ids: part,
                redacts: { subject_type: 'chat_message', subject_ids: part.map(String) },
            },
        });
    }
}

// ── Chat messages ─────────────────────────────────────────────

// The welcome identity a save records, keyed the way the first-chat read checks it: an explicit
// ingress key wins, only chat lines otherwise count, and relayed lines live under ext:<username>.
function firstChatKey({ message_type, source_platform, user_id, anon_id, username, first_chat_key }) {
    if (first_chat_key) return first_chat_key;
    if ((message_type || 'chat') !== 'chat') return null;
    if (source_platform) return `ext:${username}`;
    if (user_id) return `user:${user_id}`;
    return anon_id ? `anon:${anon_id}` : null;
}

/** chat.message.created for a line everybody may see: when it is saved, or when a held one is let through. */
async function _announceCreated({ id, stream_id, channel_user_id, message_type, user_id, subject, anon_id, username, message, source_platform, reply_to_id }) {
    await _outbox().emit({
        event_type: 'chat.message.created',
        visibility: 'public',
        actorSubject: subject,
        subject: { type: 'chat_message', id: String(id) },
        payload: {
            message_id: Number(id),
            room: stream_id || channel_user_id ? { type: 'channel', channel_user_id: channel_user_id || null, stream_id: stream_id || null } : { type: 'global' },
            message_type: message_type || 'chat',
            user_id: user_id || null,
            user_subject: subject,
            anon_id: anon_id || null,
            username: username || null,
            text: String(message || '').slice(0, 2000),
            source_platform: source_platform || null,
            reply_to_id: reply_to_id || null,
        },
    });
}
async function saveChatMessage({ stream_id, channel_user_id, user_id, anon_id, username, message, message_type, is_global, is_filtered, filtered, reply_to_id, reply_ref, source_platform, auto_delete_at, metadata, card, first_chat_key, mentions, globalFiles, channelSendId, held }) {
    // channel_user_id = the broadcaster's user id — set for all channel/stream
    // messages so a streamer's chat history survives across sessions AND offline
    // periods (independent of the live-session stream row's lifetime).
    let chanUid = channel_user_id || null;
    if (!chanUid && stream_id) { try { chanUid = (await _ctx().getStreamById(stream_id))?.user_id || null; } catch { /* ignore */ } }
    const replyIdentity = require('../chat/reply-ref').stored(reply_ref);
    const metaStr = metadata == null ? null : (typeof metadata === 'string' ? metadata : JSON.stringify(metadata));
    // The link card resolved when the message was sent (server/chat/link-cards.js), as JSON text.
    const cardStr = card == null ? null : (typeof card === 'string' ? card : JSON.stringify(card));
    const subject = await subjectFor(user_id);
    // Persist a writer's filter/scrub decision (REST send/edit); anything else defaults to 0.
    const rawFiltered = is_filtered !== undefined ? is_filtered : filtered;
    const filteredFlag = rawFiltered === true || rawFiltered === 1 || rawFiltered === '1'
        || (typeof rawFiltered === 'string' && rawFiltered.trim().toLowerCase() === 'true') ? 1 : 0;
    // Every save path records the chatter's first chat in the resolved channel here, so a
    // channel-only line (a PowerChat or offline room with no stream) counts too. Only chat lines
    // take a welcome (see firstChatKey); the record joins the row's transaction.
    const chatterKey = firstChatKey({ message_type, source_platform, user_id, anon_id, username, first_chat_key });
    // One expiry for every reader: stored as the UTC ISO instant (server/chat/expiry.js). A line already past it
    // (a late relay retry) is never shown, so nothing of what it said is kept: the row is born retired and holds only
    // what the caller's settlement needs (its id and room, as the sweep keeps below). No text, name, author, metadata, card,
    // mentions or files; no first-chat welcome; no chat.message.created, so nothing of it reaches Events either.
    const expiresAt = _expiry().normalize(auto_delete_at);
    if (_expiry().expired(expiresAt)) {
        const res = await run(
            `INSERT INTO chat_messages (stream_id, channel_user_id, message, message_type, is_global, auto_delete_at, is_deleted, deleted_at)
             VALUES (?, ?, '', ?, ?, ?, 1, ov_now())`,
            [stream_id, chanUid, message_type || 'chat', is_global ? 1 : 0, expiresAt]
        );
        return Object.assign(res, { auto_delete_at: expiresAt, expired: true, first_chat: false });
    }
    // Held back by its room (server/chat/held-lines.js): { why, hide }. Kept as a deleted line, so no reader shows it by mistake,
    // and announced to nobody. A caller that did not judge the line (a relay, a sound) passes nothing and it is judged here.
    const back = held !== undefined ? held : await require('../chat/held-lines').judge({ message, message_type, username, user_id, channelUserId: chanUid });
    const hide = !!(back && back.hide);
    try { return await _saveChatRow(); }
    catch (err) {
        // A file Media would not keep took the line back: what it already kept, and the rest, are owed to Media now.
        if (err && err.oweFiles) {
            const deletes = require('../media/attachment-deletes');
            try { await deletes.settle(await deletes.owe(err.oweFiles)); }
            catch (e) { console.warn('[Chat] could not owe the files of a refused Global line:', e && e.message); }
        }
        throw err;
    }
    async function _saveChatRow() { return await transaction(async () => {
        const res = await run(
            `INSERT INTO chat_messages (stream_id, channel_user_id, user_id, anon_id, username, message, message_type, is_global, is_filtered, reply_to_id, reply_ref, source_platform, auto_delete_at, metadata, subject_id, card, mentions, held, is_deleted)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?, ?, ?, ?, ?::jsonb, ?, ?)`,
            [stream_id, chanUid, user_id || null, anon_id || null, username, message, message_type || 'chat', is_global ? 1 : 0, filteredFlag, reply_to_id || null, replyIdentity ? JSON.stringify(replyIdentity) : null, source_platform || null, expiresAt, metaStr, subject, cardStr, mentions?.length ? JSON.stringify(mentions) : null, hide ? back.why : null, hide ? 1 : 0]
        );
        if (channelSendId) {
            // A losing simultaneous retry rolls its message back with the receipt; the original
            // then supplies its acknowledgement. No second public delivery or Live reactions.
            const receipt = await run(`INSERT INTO channel_send_receipts (channel_user_id, user_id, send_id, message_id)
                VALUES (?, ?, ?, ?) ON CONFLICT (channel_user_id, user_id, send_id) DO NOTHING`,
                [chanUid, user_id, channelSendId, res.lastInsertRowid]);
            if (receipt.changes !== 1) throw Object.assign(new Error('This channel send is already recorded'), { code: 'CHAT_SEND_DUPLICATE' });
        }
        if (globalFiles?.length) res.media_attachments = await require('../chat/global-attachments').persist(Number(res.lastInsertRowid), globalFiles, subject);
        res.auto_delete_at = expiresAt;
        res.expired = false;
        res.held = hide ? { why: back.why, user_id: user_id || null, anon_id: user_id ? null : anon_id || null } : null;
        res.first_chat = !hide && !!(chatterKey && chanUid) && await recordFirstChat(chatterKey, chanUid);
        if (hide) return res;
        await _announceCreated({ id: res.lastInsertRowid, stream_id, channel_user_id: chanUid, message_type, user_id, subject, anon_id, username, message, source_platform, reply_to_id });
        return res;
    }); }
}

async function searchChatMessages({ query, userId, anonId, username, streamId, limit = 50, offset = 0 }) {
    let sql = `SELECT cm.*, u.display_name, u.username as u_username, u.role, u.avatar_url, u.profile_color
               FROM chat_messages cm
               LEFT JOIN ctx_users u ON cm.user_id = u.id
               WHERE cm.is_deleted = 0
                 AND (cm.auto_delete_at IS NULL OR datetime(cm.auto_delete_at) > ov_now())`;
    const params = [];

    if (query) {
        sql += ` AND cm.message ILIKE ?`;
        params.push(`%${query}%`);
    }
    if (userId) {
        sql += ` AND cm.user_id = ?`;
        params.push(userId);
    }
    if (anonId) {
        sql += ` AND cm.anon_id = ?`;
        params.push(anonId);
    }
    if (username) {
        sql += ` AND LOWER(u.username) ILIKE ?`;
        params.push(`%${username.toLowerCase()}%`);
    }
    if (streamId) {
        sql += ` AND cm.stream_id = ?`;
        params.push(streamId);
    }

    const countSql = sql.replace(/SELECT cm\.\*.*FROM/, 'SELECT COUNT(*) as c FROM');
    const total = (await get(countSql, params))?.c || 0;

    sql += ` ORDER BY cm.timestamp DESC LIMIT ? OFFSET ?`;
    params.push(limit, offset);

    return { messages: await all(sql, params), total };
}

async function getUserChatHistory(userId, limit = 50, offset = 0) {
    const sql = `SELECT cm.*, s.title as stream_title
                 FROM chat_messages cm
                 LEFT JOIN ctx_streams s ON cm.stream_id = s.id
                 WHERE cm.user_id = ? AND cm.is_deleted = 0
                   AND (cm.auto_delete_at IS NULL OR datetime(cm.auto_delete_at) > ov_now())
                 ORDER BY cm.timestamp DESC LIMIT ? OFFSET ?`;
    const messages = await all(sql, [userId, limit, offset]);
    const total = (await get(
        `SELECT COUNT(*) as c FROM chat_messages
         WHERE user_id = ? AND is_deleted = 0
           AND (auto_delete_at IS NULL OR datetime(auto_delete_at) > ov_now())`,
        [userId]
    ))?.c || 0;
    return { messages, total };
}

async function getChatReplay(streamId, fromTime, toTime) {
    let sql = `SELECT cm.*, u.avatar_url, u.profile_color, u.role, u.display_name
               FROM chat_messages cm
               LEFT JOIN ctx_users u ON cm.user_id = u.id
               WHERE cm.stream_id = ? AND cm.is_deleted = 0 AND COALESCE(cm.is_filtered, 0) = 0 AND cm.message_type = 'chat'
                 AND (cm.auto_delete_at IS NULL OR datetime(cm.auto_delete_at) > ov_now())`;
    const params = [streamId];
    if (fromTime) { sql += ` AND cm.timestamp >= ?`; params.push(fromTime); }
    if (toTime) { sql += ` AND cm.timestamp <= ?`; params.push(toTime); }
    sql += ` ORDER BY cm.timestamp ASC`;
    return await all(sql, params);
}

/**
 * Get a single chat message by ID.
 */
async function getChatMessageById(id) {
    return chatMessageRow(await get('SELECT * FROM chat_messages WHERE id = ?', [id]));
}

/** Shallow-merge a JSON patch into chat_messages.metadata (e.g. an async translation). */
async function mergeChatMessageMetadata(id, patch) {
    if (!id || !patch || typeof patch !== 'object') return;
    const row = await get('SELECT metadata FROM chat_messages WHERE id = ?', [id]);
    if (!row) return;
    let meta = {};
    try { meta = row.metadata ? JSON.parse(row.metadata) : {}; } catch { meta = {}; }
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) meta = {};
    return await run('UPDATE chat_messages SET metadata = ? WHERE id = ?', [JSON.stringify({ ...meta, ...patch }), id]);
}

/**
 * A line's translation came (chat-server _maybeTranslate): kept only while the line still says what was translated and
 * nobody deleted or held it meanwhile. The row is locked, so an edit or a delete waits for it or comes first. Answers
 * whether it was kept; the caller sends it only then.
 */
async function keepTranslation(id, said, translation) {
    return await transaction(async () => {
        const row = await get('SELECT message, is_deleted, metadata FROM chat_messages WHERE id = ? FOR UPDATE', [id]);
        if (!row || Number(row.is_deleted) !== 0 || String(row.message) !== String(said)) return false;
        let meta = {};
        try { meta = row.metadata ? JSON.parse(row.metadata) : {}; } catch { meta = {}; }
        if (!meta || typeof meta !== 'object' || Array.isArray(meta)) meta = {};
        await run('UPDATE chat_messages SET metadata = ? WHERE id = ?', [JSON.stringify({ ...meta, translation }), id]);
        return true;
    });
}
/** The metadata an edited line keeps: not the translation of the words it no longer says. */
function withoutTranslation(metadata) {
    if (!metadata) return metadata == null ? null : metadata;
    let meta;
    try { meta = JSON.parse(metadata); } catch { return metadata; }
    if (!meta || typeof meta !== 'object' || Array.isArray(meta) || !('translation' in meta)) return metadata;
    delete meta.translation;
    return Object.keys(meta).length ? JSON.stringify(meta) : null;
}

/**
 * Soft-delete a chat message by ID. Sets is_deleted=1 and records who deleted it. Every delete below
 * also announces chat.message.deleted in the same transaction (_announceDeleted). A line already
 * deleted (a second click, a second moderator, a line its expiry retired) is left as it is:
 * `changes` is 0, the first deleter stays on record and nothing is announced twice. A legacy row whose
 * is_deleted is NULL (the column allows it, and a reader testing `!is_deleted` shows it) is deleted like a live one.
 */
/** Lines that are held from now on (server/chat/held-lines.js): gone for every reader, announced as deleted. */
async function holdLines(ids, why) {
    return await transaction(async () => {
        const gone = (await all('UPDATE chat_messages SET held = ?, is_deleted = 1 WHERE id = ANY(?) AND COALESCE(is_deleted, 0) = 0 RETURNING id', [why, ids])).map((r) => r.id);
        await _announceDeleted(gone);
        return gone;
    });
}
/**
 * A held line is let through ('ok'). Only while it is as it was read
 * (`was`: held, is_deleted, message): one deleted, edited or let through by a second click meanwhile is left alone.
 * One nobody had yet is announced now. → true when this call let it through.
 */
async function releaseHeldLine(id, as, was) {
    return await transaction(async () => {
        const row = (await all(`UPDATE chat_messages SET held = ?, is_deleted = 0
            WHERE id = ? AND held IS NOT DISTINCT FROM ? AND COALESCE(is_deleted, 0) = ? AND deleted_at IS NULL AND message IS NOT DISTINCT FROM ? RETURNING *`,
            [as, id, was.held == null ? null : String(was.held), Number(was.is_deleted) ? 1 : 0, was.message == null ? null : String(was.message)]))[0];
        if (!row) return false;
        if (Number(was.is_deleted)) await _announceCreated({ ...row, subject: row.subject_id || await subjectFor(row.user_id) });
        return true;
    });
}

// A line automod holds back (server/chat/held-lines.js): deleted for every other reader, `held` says why, and deleted by
// nobody. Every delete sets deleted_at, the previous release's too, which knows nothing of `held` and leaves it there.
const LET_THROUGH = "('ok', 'room', 'room-sender')";
const heldSql = (a = '') => `(${a}is_deleted = 1 AND ${a}held IS NOT NULL AND ${a}held NOT IN ${LET_THROUGH} AND ${a}deleted_at IS NULL)`;
const isHeldRow = (r) => !!r && Number(r.is_deleted) === 1 && !!r.held && !['ok', 'room', 'room-sender'].includes(r.held) && r.deleted_at == null;
// What its writer still sees: a live line, and one the global room holds back.
const LIVE_OR_HELD = `(is_deleted = 0 OR ${heldSql()})`;
/**
 * The Global files of lines gone for good (every delete below and the expiry sweep), owed to Media in the delete's
 * transaction and asked once it commits (server/media/attachment-deletes.js). Called after the write, so the lines going
 * no longer count as carrying them; a file another standing line carries stays. Holding a line back owes nothing.
 */
async function _oweGlobalFiles(ids) {
    const list = [...new Set((ids || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
    if (!list.length) return;
    const rows = await all('SELECT attachment_id, owner_subject FROM global_message_attachments WHERE message_id = ANY(?) ORDER BY message_id, position', [list]);
    if (rows.length) await require('../media/attachment-deletes').oweAfterCommit(rows);
}
/**
 * The words of lines deleted for good (a moderator's delete, a purge by time or by person, a writer's own delete) leave
 * the global and channel AI summaries that quote them and their timeline events, in the delete's transaction, as a line
 * taken out of the public log does (server/ai/forget-words.js), and so do the AI notes about the person who wrote them
 * (an account's, a relayed name's, an anon's). The lines are stamped ai_forgotten_at, so the job's write
 * drops what the AI answered of one deleted while it was answering. A forget that fails fails the delete: nothing is shown
 * gone while a summary still quotes it. Holding a line back and the expiry sweep (its words are cleared) forget nothing.
 */
async function _forgetDeleted(ids) {
    const list = [...new Set((ids || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
    if (!list.length) return;
    // The writers' own AI notes were made from these lines and go with them, as with a line taken out of the log on request
    // (server/archive/removal.js), in the same order of locks: a relayed name's notes, the summaries, an account's notes.
    // An anon's profile goes under its summary lock, which its write takes too (server/ai/chat-ai.js _refreshAnon).
    const authors = await all(`SELECT DISTINCT user_id, CASE WHEN user_id IS NULL THEN anon_id END AS anon_id,
        CASE WHEN user_id IS NULL THEN source_platform END AS platform, CASE WHEN user_id IS NULL AND source_platform IS NOT NULL THEN username END AS username
        FROM chat_messages WHERE id = ANY(?)`, [list]);
    const relayed = new Set(), accounts = new Set(), anons = new Set();
    for (const a of authors) {
        if (a.user_id != null) accounts.add(Number(a.user_id));
        else if (a.platform) relayed.add(`${String(a.platform).toLowerCase()}\n${String(a.username || '').replace(/^\s*\[[A-Za-z]+\]\s*/, '').toLowerCase()}`);
        else if (anonSubjectId(a.anon_id)) anons.add(anonSubjectId(a.anon_id));
    }
    for (const k of [...relayed].sort()) { const [platform, name] = k.split('\n'); await forgetRelayNotes(platform, name); }
    const forgetWords = require('../ai/forget-words');
    await forgetWords.lines(module.exports, { chat: list });
    for (const uid of [...accounts].sort((a, b) => a - b)) await require('../ai/person-memory').forgetRemovedLine(uid);
    for (const sid of [...anons].sort((a, b) => a - b)) {
        await forgetWords.lock(module.exports, 'anon', sid);
        await run("DELETE FROM chat_ai_summaries WHERE scope = 'anon' AND subject_id = ?", [sid]);
        await run("DELETE FROM chat_timeline_events WHERE scope = 'anon' AND subject_id = ?", [sid]);
    }
}
async function deleteChatMessage(id, deletedBy = null) {
    return await transaction(async () => {
        const res = await run(
            `UPDATE chat_messages SET is_deleted = 1, held = NULL, deleted_by = ?, deleted_at = ov_now() WHERE id = ? AND (COALESCE(is_deleted, 0) = 0 OR ${heldSql()})`,
            [deletedBy, id]
        );
        if (res.changes) {
            await _oweGlobalFiles([id]);
            await _forgetDeleted([id]);
            await _announceDeleted([id]);
        }
        return res;
    });
}

/**
 * Soft-delete ALL chat messages from a specific user, optionally scoped to a stream.
 * Returns the list of deleted message IDs for real-time broadcast.
 */
async function deleteUserChatMessages(userId, { streamId = null, deletedBy = null } = {}) {
    const condition = streamId
        ? `user_id = ? AND stream_id = ? AND ${LIVE_OR_HELD}`
        : `user_id = ? AND ${LIVE_OR_HELD}`;
    const params = streamId ? [userId, streamId] : [userId];
    return await transaction(async () => {
        const ids = (await all(`SELECT id FROM chat_messages WHERE ${condition} ORDER BY id`, params)).map(m => m.id);
        if (ids.length === 0) return [];
        await _softDeleteIds(ids, deletedBy);
        return ids;
    });
}

/**
 * Soft-delete ALL chat messages from a specific anon_id, optionally scoped to stream.
 */
async function deleteAnonChatMessages(anonId, { streamId = null, deletedBy = null } = {}) {
    const condition = streamId
        ? `anon_id = ? AND stream_id = ? AND ${LIVE_OR_HELD}`
        : `anon_id = ? AND ${LIVE_OR_HELD}`;
    const params = streamId ? [anonId, streamId] : [anonId];
    return await transaction(async () => {
        const ids = (await all(`SELECT id FROM chat_messages WHERE ${condition} ORDER BY id`, params)).map(m => m.id);
        if (ids.length === 0) return [];
        await _softDeleteIds(ids, deletedBy);
        return ids;
    });
}

/**
 * Soft-delete ALL messages from a relayed external username (e.g. "[Twitch] foobar")
 */
async function deleteRelayUserMessages(username, { streamId = null, deletedBy = null } = {}) {
    const condition = streamId
        ? `username = ? AND stream_id = ? AND ${LIVE_OR_HELD}`
        : `username = ? AND ${LIVE_OR_HELD}`;
    const params = streamId ? [username, streamId] : [username];
    return await transaction(async () => {
        const ids = (await all(`SELECT id FROM chat_messages WHERE ${condition} ORDER BY id`, params)).map(m => m.id);
        if (ids.length === 0) return [];
        await _softDeleteIds(ids, deletedBy);
        return ids;
    });
}

/** Mark `ids` deleted (in chunks, under SQLite's variable limit) and announce them. In a transaction. */
async function _softDeleteIds(ids, deletedBy) {
    for (let i = 0; i < ids.length; i += DELETED_EVENT_IDS) {
        const part = ids.slice(i, i + DELETED_EVENT_IDS);
        await run(
            `UPDATE chat_messages SET is_deleted = 1, held = NULL, deleted_by = ?, deleted_at = ov_now() WHERE id IN (${part.map(() => '?').join(',')})`,
            [deletedBy, ...part]
        );
    }
    await _oweGlobalFiles(ids);
    await _forgetDeleted(ids);
    await _announceDeleted(ids);
}

// A line retired by its expiry was meant to be gone, unlike a moderator's delete (kept for the staff log), so the
// sweep keeps only what the settlement and the delete fanout need: the id (an ingress retry answers it, a reply
// and a history tombstone point at it), the room (stream_id, channel_user_id, is_global), message_type, timestamp,
// auto_delete_at and the deletion itself. Everything that says who said what is cleared, and the line's Global
// files (global_message_attachments) go with it: their rows here, and the files in Media (owed, then asked).
const RETIRED_SCRUB = "message = '', username = NULL, user_id = NULL, anon_id = NULL, subject_id = NULL, metadata = NULL, "
    + "card = NULL, mentions = NULL, edit_history = '[]'::jsonb, edited_at = NULL, reply_to_id = NULL, reply_ref = NULL, source_platform = NULL, deleted_by = NULL";

async function deleteExpiredChatMessages(limit = 500) {
    const rows = await all(
        `SELECT id, stream_id
         FROM chat_messages
         WHERE ${LIVE_OR_HELD}
           AND auto_delete_at IS NOT NULL
           -- The raw comparison keeps the index on auto_delete_at usable (this sweep runs every
           -- 30 seconds against the biggest table on the site). Expiries are stored as the UTC ISO
           -- instant ('…T…Z', server/chat/expiry.js); older rows may hold 'YYYY-MM-DD HH:MM:SS'.
           -- Against ov_now_iso() both shapes that are due sort at or before it (' ' sorts before
           -- 'T'), so the range never misses one; datetime() then reads the few candidates exactly,
           -- as every history read does, so a later time today is not retired early.
           AND auto_delete_at <= ov_now_iso()
           AND datetime(auto_delete_at) <= ov_now()
         ORDER BY auto_delete_at ASC
         LIMIT ?`,
        [Math.max(1, Number(limit) || 500)]
    );
    if (!rows.length) return [];

    const ids = rows.map(row => row.id);
    const placeholders = ids.map(() => '?').join(',');
    await transaction(async () => {
        await run(
            `UPDATE chat_messages
             SET is_deleted = 1, held = NULL, deleted_at = ov_now(), ${RETIRED_SCRUB}
             WHERE id IN (${placeholders})`,
            ids
        );
        await _oweGlobalFiles(ids);
        await run(`DELETE FROM global_message_attachments WHERE message_id IN (${placeholders})`, ids);
        await _announceDeleted(ids);
    });
    return rows;
}

// Time ranges (purge, its preview, the log filter): the dashboard sends ISO instants ('…T…Z') and
// rows keep SQLite's 'YYYY-MM-DD HH:MM:SS'. Compared as TEXT, 'T' sorts after ' ', so a range
// matched nothing on its first day and all of its last; datetime(?) reads both forms as UTC.
async function deleteChatMessagesByTimeRange(streamId, fromTime, toTime, deletedBy) {
    // Global chat is is_global = 1. The ids are read first, in the same transaction, to announce them.
    const where = streamId
        ? 'stream_id = ? AND timestamp >= datetime(?) AND timestamp <= datetime(?) AND ' + LIVE_OR_HELD
        : 'is_global = 1 AND timestamp >= datetime(?) AND timestamp <= datetime(?) AND ' + LIVE_OR_HELD;
    const params = streamId ? [streamId, fromTime, toTime] : [fromTime, toTime];
    return await transaction(async () => {
        const ids = (await all(`SELECT id FROM chat_messages WHERE ${where} ORDER BY id`, params)).map(m => m.id);
        const res = await run(
            `UPDATE chat_messages SET is_deleted = 1, held = NULL, deleted_by = ?, deleted_at = ov_now() WHERE ${where}`,
            [deletedBy, ...params]
        );
        await _oweGlobalFiles(ids);
        await _forgetDeleted(ids);
        await _announceDeleted(ids);
        // The ids too, so the purge reaches every surface that showed them (not only the stream's sockets).
        return Object.assign(res, { ids });
    });
}

async function countChatMessagesByTimeRange(streamId, fromTime, toTime) {
    let row;
    if (streamId) {
        row = await get(
            `SELECT COUNT(*) as cnt FROM chat_messages
             WHERE stream_id = ? AND timestamp >= datetime(?) AND timestamp <= datetime(?) AND is_deleted = 0`,
            [streamId, fromTime, toTime]
        );
    } else {
        row = await get(
            `SELECT COUNT(*) as cnt FROM chat_messages
             WHERE is_global = 1 AND timestamp >= datetime(?) AND timestamp <= datetime(?) AND is_deleted = 0`,
            [fromTime, toTime]
        );
    }
    return row?.cnt || 0;
}

async function getChatLogs({ streamId, username, search, from, to, messageType, page = 1, limit = 50, includeDeleted = false } = {}) {
    const conditions = [];
    const params = [];

    if (streamId) { conditions.push('stream_id = ?'); params.push(streamId); }
    if (username) { conditions.push('username ILIKE ?'); params.push(`%${username}%`); }
    if (search) { conditions.push('message ILIKE ?'); params.push(`%${search}%`); }
    if (from) { conditions.push('timestamp >= datetime(?)'); params.push(from); }
    if (to) { conditions.push('timestamp <= datetime(?)'); params.push(to); }
    if (messageType) { conditions.push('message_type = ?'); params.push(messageType); }
    if (!includeDeleted) { conditions.push('is_deleted = 0'); }

    const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
    const offset = (page - 1) * limit;

    const countRow = await get(`SELECT COUNT(*) as total FROM chat_messages ${where}`, params);
    const total = countRow?.total || 0;
    const rows = (await all(
        `SELECT * FROM chat_messages ${where} ORDER BY timestamp DESC LIMIT ? OFFSET ?`,
        [...params, limit, offset]
    )).map(chatMessageRow);

    return { rows, total, page, limit, totalPages: Math.ceil(total / limit) };
}

async function getRecentChatActivity(streamId, minutes) {
    const cutoff = new Date(Date.now() - minutes * 60 * 1000).toISOString();
    const row = await get(
        `SELECT COUNT(*) as cnt FROM chat_messages
         WHERE stream_id = ? AND timestamp >= ? AND is_deleted = 0 AND is_global = 0 AND message_type = 'chat'`,
        [streamId, cutoff]
    );
    return row?.cnt || 0;
}

/**
 * A user was renamed in Live (admin edit): chat_messages.username stores the display name at
 * creation time, so Live rewrote its rows in the same request. Chat does the same for its own.
 */
async function renameUserChatMessages(userId, newChatName) {
    return await run('UPDATE chat_messages SET username = ? WHERE user_id = ?', [newChatName, userId]);
}

// ── Relay (external platform) chatters ───────────────────────

// Record a chat-relay (external platform) user's activity; keeps the earliest
// first_seen as their "join date". Keyed case-insensitively by platform+username.
async function recordRelayUser(platform, username) {
    if (!platform || !username) return;
    const key = String(username).toLowerCase();
    try {
        await run(`INSERT INTO relay_users (platform, username, display_name, first_seen, last_seen, message_count)
             VALUES (?, ?, ?, ov_now(), ov_now(), 1)
             ON CONFLICT(platform, username) DO UPDATE SET
                last_seen = ov_now(),
                message_count = relay_users.message_count + 1,
                display_name = excluded.display_name`,
            [String(platform).toLowerCase(), key, String(username)]);
    } catch { /* non-critical */ }
}
// Log one public message sent on an outside platform (relay_log, migration 0099), whoever sent it: hidden or banned on
// OpenVibe still logs (the owner, 12-19). Two listeners can see the same message (an always-on listener and a
// stream's own bridge): the same platform, channel, sender and text within 5 seconds is one message.
// Every platform of the list is logged (server/chat/platforms.js), and one a newer Live sends that is not listed yet.
// Read when asked: platforms.js reaches frozen-rs, which reaches the AI's modules, which read this one.
const relayPlatforms = () => require('../chat/platforms');
// paid: what the platform said was paid, gifted or a membership's months ({ paid, gift, member_months }, migration 0185): only
// the contract's shapes are kept (openvibe-shared/ov-relay-lines.js shape); anything else is left off and the line is logged all the same.
async function logRelayMessage({ platform, channel = null, channelName = null, username, message, avatarUrl = null, sentAt = null, viaStreamId = null, hidden = false, paid = null } = {}) {
    const p = relayPlatforms().canon(platform, { unknown: true });
    // The shown name loses only the line's own platform's "[Label] ", once (Live's "[Kick] LoudFan", OpenRestream's
    // "[GoodGame] Pat"): a writer's own brackets stay, so Vaughn Live's "[Twitch] Sam" is shown as "[Twitch] Sam". The
    // key keeps the one folding every reader of it uses (forget-words.js COPY_OF_LOG_LINE, archive.js): any one label off.
    const raw = String(username || '');
    const tag = /^\s*\[([A-Za-z]+)\]\s*/.exec(raw);
    const name = (tag && relayPlatforms().canon(tag[1]) === p ? raw.slice(tag[0].length) : raw).trim().slice(0, 80);
    const key = raw.replace(/^\s*\[[A-Za-z]+\]\s*/, '').trim().slice(0, 80).toLowerCase();
    const text = String(message == null ? '' : message).slice(0, 4000);
    if (!p || !name || !key || !text.trim()) return { changes: 0 };
    // The room whole, as OpenRestream names it (200 at most: a Nostr stream's naddr), never cut into another room's name.
    const ch = channel == null || channel === '' ? null : String(channel).slice(0, 200);
    const at = sentAt && !Number.isNaN(Date.parse(sentAt)) ? new Date(sentAt).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '').replace('Z', '') : null;
    // The sender as a claim folds it: "[VIP] LoudFan" is its own person, though username_key loses the bracket; a
    // listener that passes Live's "[Kick] LoudFan" means LoudFan. The "log off" switch compares this.
    const sender = require('../archive/claims').senderKeyOf(p, username);
    const kept = paid ? require('openvibe-shared/ov-relay-lines').shape(paid) : null;
    return await run(`INSERT INTO relay_log (platform, external_channel, external_channel_name, username, username_key, sender_key, message, avatar_url, sent_at, via_stream_id, hidden_on_openvibe, paid)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, ov_now()), ?, ?, ?::jsonb
        WHERE NOT EXISTS (SELECT 1 FROM relay_log l WHERE l.platform = ? AND l.external_channel IS NOT DISTINCT FROM ? AND l.username_key = ?
            AND (l.sender_key IS NULL OR l.sender_key = ?)
            AND l.message = ? AND abs(extract(epoch FROM ov_ts(l.sent_at) - ov_ts(COALESCE(?, ov_now())))) < 5)`,
        [p, ch, channelName ? String(channelName).slice(0, 200) : null, name, key, sender, text, avatarUrl ? String(avatarUrl).slice(0, 500) : null, at,
            viaStreamId == null ? null : Number(viaStreamId), !!hidden, kept ? JSON.stringify(kept) : null, p, ch, key, sender, text, at]);
}
async function getRelayUser(platform, username) {
    if (!platform || !username) return null;
    // rowid is a stable integer id for a relay user (no dedicated id column); used to key
    // their chat-AI insight in chat_ai_summaries.
    return await get('SELECT * FROM relay_users WHERE platform = ? AND username = ?',
        [String(platform).toLowerCase(), String(username).toLowerCase()]) || null;
}

// Lines of a relayed name left the public log: its AI notes go now, and the notes job makes new ones only from lines said
// after this moment (relay_users.ai_notes_from, migration 0119). Run it inside the removal's transaction: the UPDATE takes
// the row lock the job's guarded write (upsertRelayChatAiSummary) waits on, so notes it read before cannot come back.
// `nameKey` is the name as the log keys it (relay_log.username_key, a claim's name_key): it is used as it is, never
// stripped of a "[Label] " again (a name can itself start with one); a chat copy's caller strips its label first.
// One name on one platform can have a row under each of the platform's spellings ('youtube' and 'yt'): the notes job
// reads the cutoff of all of them (getRelayNotesCutoff), so a row made later under another spelling still starts after it.
const _relayAliases = (platform) => { const p = String(platform || '').trim().toLowerCase(); const all = relayPlatforms().spellings(p); return all.length ? all : [p]; };
const _inList = (xs) => xs.map(() => '?').join(', ');
// rebuild: the notes go, but the job may make them again from the name's lines that are still readable (a channel taken out
// of the log, server/ai/forget-room.js: its lines elsewhere stay theirs). ai_notes_from stays; the count still moves, so a
// write the job began before this is not kept.
async function forgetRelayNotes(platform, nameKey, { rebuild = false } = {}) {
    const p = String(platform || '').trim().toLowerCase();
    const name = String(nameKey || '').trim().toLowerCase();
    if (!p || !name) return 0;
    const platforms = _relayAliases(p);
    const ids = await all(`UPDATE relay_users SET ${rebuild ? '' : 'ai_notes_from = ov_now(), '}ai_notes_forgets = ai_notes_forgets + 1 WHERE platform IN (${_inList(platforms)}) AND username = ? RETURNING id`,
        [...platforms, name]);
    const canonical = platforms[0];
    if (!ids.length && !rebuild && relayPlatforms().canon(canonical, { unknown: true }) === canonical) {
        // No row yet (the name's relay-record never landed, or it only spoke while hidden): one is made now, carrying the
        // removal, so the row its next line updates (recordRelayUser) still starts its notes after this moment. Its join
        // date is its first logged line; no messages are counted, so it is not a notes candidate until it speaks again.
        await all(`INSERT INTO relay_users (platform, username, display_name, first_seen, last_seen, message_count, ai_notes_from, ai_notes_forgets)
            VALUES (?, ?, ?, COALESCE((SELECT MIN(sent_at) FROM relay_log WHERE platform = ? AND username_key = ?), ov_now()), ov_now(), 0, ov_now(), 1)
            ON CONFLICT (platform, username) DO UPDATE SET ai_notes_from = ov_now(), ai_notes_forgets = relay_users.ai_notes_forgets + 1
            RETURNING id`, [canonical, name, name, canonical, name]);
    }
    // The notes of every row of the name, also one another spelling's relay-record made while this ran.
    return (await run(`DELETE FROM chat_ai_summaries WHERE scope = 'relay' AND subject_id IN
        (SELECT id FROM relay_users WHERE platform IN (${_inList(platforms)}) AND username = ?)`, [...platforms, name])).changes || 0;
}

// The removal cutoff of a relayed name as the notes job reads it: the latest ai_notes_from and the count of removals over
// every row of the name (each spelling of its platform). null when the name has no row at all.
async function getRelayNotesCutoff(platform, username) {
    const platforms = _relayAliases(platform);
    const row = await get(`SELECT COUNT(*) AS n, MAX(ai_notes_from) AS notes_from, COALESCE(SUM(ai_notes_forgets), 0) AS forgets
        FROM relay_users WHERE platform IN (${_inList(platforms)}) AND username = ?`, [...platforms, String(username || '').toLowerCase()]);
    if (!row || !Number(row.n)) return null;
    return { notesFrom: row.notes_from ?? null, forgets: Number(row.forgets || 0) };
}

// Relay chat messages are stored with a "[Label] name" username + source_platform and a
// NULL user_id. Match a specific relay user by the trailing "] name" (LIKE is
// case-insensitive for ASCII in SQLite), scoped to their platform.
function _likeEscape(s) { return String(s).replace(/[\\%_]/g, '\\$&'); }
const _RELAY_MATCH = `cm.user_id IS NULL AND cm.source_platform = ? AND cm.username ILIKE ? ESCAPE '\\'`;
function _relayMatchParams(platform, rawUsername) {
    return [String(platform).toLowerCase(), '%] ' + _likeEscape(String(rawUsername))];
}

// A relay user's message history (for the "Chat Logs" viewer).
async function getRelayUserChatHistory(platform, rawUsername, { limit = 50, offset = 0, query = '' } = {}) {
    let where = `${_RELAY_MATCH} AND cm.is_deleted = 0`;
    const params = _relayMatchParams(platform, rawUsername);
    if (query) { where += ' AND cm.message ILIKE ?'; params.push('%' + query + '%'); }
    const total = (await get(`SELECT COUNT(*) AS c FROM chat_messages cm WHERE ${where}`, params))?.c || 0;
    const rows = await all(
        `SELECT cm.id, cm.username, cm.message, cm.message_type, cm.timestamp, cm.stream_id,
                cm.source_platform, s.title AS stream_title
         FROM chat_messages cm LEFT JOIN ctx_streams s ON cm.stream_id = s.id
         WHERE ${where} ORDER BY cm.timestamp DESC LIMIT ? OFFSET ?`,
        [...params, Math.max(1, Math.min(200, limit)), Math.max(0, offset)]
    );
    return { messages: rows, total };
}

/**
 * Hide or ban a relayed external user.
 */
async function hideRelayUser({ channelId, platform, externalUsername, action = 'hide', reason, createdBy }) {
    return await run(
        `INSERT INTO hidden_relay_users (channel_id, platform, external_username, action, reason, created_by)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [channelId || null, platform, externalUsername, action, reason || null, createdBy]
    );
}

/**
 * Check if a relayed user is hidden/banned.
 * Checks both channel-scoped and site-wide entries (channel_id IS NULL).
 */
async function isRelayUserHidden(channelId, platform, externalUsername) {
    return !!await get(
        `SELECT 1 FROM hidden_relay_users
         WHERE platform = ? AND external_username = ? AND (channel_id = ? OR channel_id IS NULL)`,
        [platform, externalUsername, channelId]
    );
}

/**
 * Unhide/unban a relayed external user.
 */
async function unhideRelayUser(id) {
    return await run('DELETE FROM hidden_relay_users WHERE id = ?', [id]);
}

/**
 * Unhide/unban a relayed external user by identity (platform + external username +
 * channel). Scoped to a single relay identity — never touches a registered
 * openvibelive account of the same name. `channel_id IS ?` matches NULL safely.
 */
async function unhideRelayUserByIdentity(channelId, platform, externalUsername) {
    return await run(
        'DELETE FROM hidden_relay_users WHERE platform = ? AND external_username = ? AND channel_id IS NOT DISTINCT FROM ?',
        [platform, externalUsername, channelId || null]
    );
}

// ── Anonymous chatters ───────────────────────────────────────
// Anon messages have user_id NULL and a stable anon_id = "anon<N>" (which also equals
// their username).
function anonSubjectId(anonId) {
    const m = /^anon(\d+)$/i.exec(String(anonId || ''));
    return m ? parseInt(m[1], 10) : 0;
}

// Anon meta for the context menu: first-seen (when their anon number was assigned — Live's
// anon_ip_mappings, passed in by the caller) and first-chat (their earliest chat message), plus
// total message count.
async function getAnonMeta(anonId, firstSeenAt = null) {
    const num = anonSubjectId(anonId);
    const firstChat = (await get(
        `SELECT MIN(timestamp) AS t FROM chat_messages
         WHERE anon_id = ? AND user_id IS NULL AND is_deleted = 0`, [String(anonId)]
    ))?.t || null;
    const count = (await get(
        `SELECT COUNT(*) AS c FROM chat_messages
         WHERE anon_id = ? AND user_id IS NULL AND is_deleted = 0
           AND (auto_delete_at IS NULL OR datetime(auto_delete_at) > ov_now())`, [String(anonId)]
    ))?.c || 0;
    return {
        anon_id: anonId,
        anon_num: num || null,
        first_seen: firstSeenAt || firstChat, // fall back to first chat for legacy rows
        first_chat: firstChat,
        message_count: count,
    };
}

// An anon's message history (for the "Chat Logs" viewer).
async function getAnonChatHistory(anonId, { limit = 50, offset = 0, query = '' } = {}) {
    let where = `cm.anon_id = ? AND cm.user_id IS NULL AND cm.is_deleted = 0
                 AND (cm.auto_delete_at IS NULL OR datetime(cm.auto_delete_at) > ov_now())`;
    const params = [String(anonId)];
    if (query) { where += ' AND cm.message ILIKE ?'; params.push('%' + query + '%'); }
    const total = (await get(`SELECT COUNT(*) AS c FROM chat_messages cm WHERE ${where}`, params))?.c || 0;
    const rows = await all(
        `SELECT cm.id, cm.username, cm.anon_id, cm.message, cm.message_type, cm.timestamp, cm.stream_id,
                s.title AS stream_title
         FROM chat_messages cm LEFT JOIN ctx_streams s ON cm.stream_id = s.id
         WHERE ${where} ORDER BY cm.timestamp DESC LIMIT ? OFFSET ?`,
        [...params, Math.max(1, Math.min(200, limit)), Math.max(0, offset)]
    );
    return { messages: rows, total };
}

// ── First chats ──────────────────────────────────────────────

/**
 * Check if a chatter has ever chatted in this streamer's channel.
 * @param {string} chatterKey - e.g. "user:42" or "anon:anon3" or "ext:[Twitch] foo"
 * @param {number} channelUserId - the streamer's user ID
 * @returns {boolean} true if this is their first time
 */
async function isFirstChatInChannel(chatterKey, channelUserId) {
    const row = await get(
        'SELECT 1 FROM stream_first_chats WHERE chatter_key = ? AND channel_user_id = ?',
        [chatterKey, channelUserId]
    );
    return !row;
}

/**
 * Record that a chatter has chatted in a streamer's channel.
 * @returns {boolean} true when this was their first time (the row is new)
 */
async function recordFirstChat(chatterKey, channelUserId) {
    const r = await run(
        'INSERT INTO stream_first_chats (chatter_key, channel_user_id) VALUES (?, ?) ON CONFLICT DO NOTHING',
        [chatterKey, channelUserId]
    );
    return r.changes > 0;
}

// ── Moderation log ───────────────────────────────────────────

/**
 * Log a moderation action for auditing.
 * Used by canvas, chat moderation, bans, etc.
 */
async function logModerationAction({ scope_type, scope_id, actor_user_id, target_user_id, action_type, details }) {
    const actorSubject = await subjectFor(actor_user_id);
    return await transaction(async () => {
        const res = await run(`
            INSERT INTO moderation_actions (scope_type, scope_id, actor_user_id, target_user_id, action_type, details, actor_subject_id)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `, [scope_type || 'site', scope_id || null, actor_user_id || null, target_user_id || null, action_type, JSON.stringify(details || {}), actorSubject]);
        await _outbox().emit({
            event_type: 'chat.moderation.action',
            visibility: 'internal',
            actorSubject,
            subject: { type: 'moderation_action', id: String(res.lastInsertRowid) },
            payload: {
                action_id: Number(res.lastInsertRowid),
                action_type,
                scope_type: scope_type || 'site',
                scope_id: scope_id || null,
                actor_user_id: actor_user_id || null,
                actor_subject: actorSubject,
                target_user_id: target_user_id || null,
                target_subject: await subjectFor(target_user_id),
                details: details || {},
            },
        });
        return res;
    });
}

// ── IP approval queue ────────────────────────────────────────

/**
 * Hold a message for IP approval.
 */
async function holdMessageForApproval({ channelId, streamId, ip, userId, anonId, username, message }) {
    return await run(
        `INSERT INTO pending_ip_messages (channel_id, stream_id, ip_address, user_id, anon_id, username, message)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [channelId, streamId, ip, userId || null, anonId || null, username, message]
    );
}

/**
 * Approve or deny a pending IP message. If approved, auto-approve the IP too (approved_ips is
 * Live's table: the approval goes through live-context).
 */
async function reviewPendingIpMessage(id, { status, reviewedBy, channelId }) {
    // Scoped to the channel the caller was authorised for, so a message id from another channel's
    // queue matches nothing.
    const scoped = channelId != null;
    const res = scoped
        ? await run('UPDATE pending_ip_messages SET status = ?, reviewed_by = ? WHERE id = ? AND channel_id = ?', [status, reviewedBy, id, channelId])
        : await run('UPDATE pending_ip_messages SET status = ?, reviewed_by = ? WHERE id = ?', [status, reviewedBy, id]);
    if (!res.changes) return;
    if (status === 'approved') {
        const msg = await get('SELECT * FROM pending_ip_messages WHERE id = ?', [id]);
        if (msg) _ctx().approveIp(channelId || msg.channel_id, msg.ip_address, reviewedBy, 'manual');
    }
}

/**
 * Bulk-approve all pending messages from a specific IP in a channel.
 */
async function approveAllFromIp(channelId, ip, reviewedBy) {
    _ctx().approveIp(channelId, ip, reviewedBy, 'manual');
    return await run(
        "UPDATE pending_ip_messages SET status = 'approved', reviewed_by = ? WHERE channel_id = ? AND ip_address = ? AND status = 'pending'",
        [reviewedBy, channelId, ip]
    );
}

/**
 * Deny all pending messages from a specific IP in a channel.
 */
async function denyAllFromIp(channelId, ip, reviewedBy) {
    return await run(
        "UPDATE pending_ip_messages SET status = 'denied', reviewed_by = ? WHERE channel_id = ? AND ip_address = ? AND status = 'pending'",
        [reviewedBy, channelId, ip]
    );
}

// ── Per-user TTS voice overrides (admin-set) ─────────────────
async function getTtsVoiceOverride(identityKey) {
    try {
        const k = String(identityKey || '').trim().toLowerCase();
        if (!k) return null;
        const r = await get('SELECT voice, pitch, speed, gap, voice_id, rate, semitones FROM tts_voice_overrides WHERE identity_key = ?', [k]);
        if (!r) return null;
        return { voice: r.voice, pitch: r.pitch, speed: r.speed, gap: r.gap || 0, voice_id: r.voice_id || null,
            rate: r.rate == null ? 1 : Number(r.rate), semitones: r.semitones == null ? 0 : Number(r.semitones) };
    } catch { return null; }
}
async function setTtsVoiceOverride(identityKey, params, setBy) {
    const k = String(identityKey || '').trim().toLowerCase();
    if (!k) return false;
    await run(`INSERT INTO tts_voice_overrides (identity_key, voice, pitch, speed, gap, voice_id, rate, semitones, set_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ov_now())
         ON CONFLICT(identity_key) DO UPDATE SET voice=excluded.voice, pitch=excluded.pitch,
             speed=excluded.speed, gap=excluded.gap, voice_id=excluded.voice_id, rate=excluded.rate,
             semitones=excluded.semitones, set_by=excluded.set_by, updated_at=ov_now()`,
        [k, params.voice, params.pitch, params.speed, params.gap || 0, params.voice_id || null,
            params.rate == null ? 1 : params.rate, params.semitones == null ? 0 : params.semitones, setBy || null]);
    return true;
}
async function deleteTtsVoiceOverride(identityKey) {
    try { await run('DELETE FROM tts_voice_overrides WHERE identity_key = ?', [String(identityKey || '').trim().toLowerCase()]); return true; } catch { return false; }
}

// ── Channel sound commands (viewer-uploadable) ───────────────
async function createChannelSound({ channel_owner_id, command, url, mime = 'audio/mpeg', duration_seconds = 0, created_by = null, created_by_name = '', emote_code = '' }) {
    return await run(
        `INSERT INTO channel_sounds (channel_owner_id, command, url, mime, duration_seconds, created_by, created_by_name, emote_code, created_by_subject_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [channel_owner_id, command, url, mime, duration_seconds, created_by, created_by_name, emote_code || '', await subjectFor(created_by)]
    );
}
// Update the shared emote_code for all sounds under a command (an emote is per-command).
async function setChannelSoundEmote(ownerId, command, emoteCode) {
    return await run('UPDATE channel_sounds SET emote_code = ? WHERE channel_owner_id = ? AND command = ?',
        [emoteCode || '', ownerId, String(command || '').toLowerCase()]);
}

async function getChannelSounds(ownerId) {
    return await all(
        'SELECT * FROM channel_sounds WHERE channel_owner_id = ? AND is_approved = 1 ORDER BY command',
        [ownerId]
    );
}

async function getChannelSoundByCommand(ownerId, command) {
    // A command may have multiple uploaded sounds — pick one at random each play.
    return await get(
        'SELECT * FROM channel_sounds WHERE channel_owner_id = ? AND command = ? AND is_approved = 1 ORDER BY RANDOM() LIMIT 1',
        [ownerId, String(command || '').toLowerCase()]
    );
}

async function getChannelSoundById(id) {
    return await get('SELECT * FROM channel_sounds WHERE id = ?', [id]);
}

async function countChannelSounds(ownerId) {
    const row = await get('SELECT COUNT(*) as count FROM channel_sounds WHERE channel_owner_id = ?', [ownerId]);
    return row ? row.count : 0;
}

async function countChannelSoundsByUploader(ownerId, uploaderId) {
    const row = await get('SELECT COUNT(*) as count FROM channel_sounds WHERE channel_owner_id = ? AND created_by = ?', [ownerId, uploaderId]);
    return row ? row.count : 0;
}

async function deleteChannelSound(id) {
    return await run('DELETE FROM channel_sounds WHERE id = ?', [id]);
}

// Rename a whole !command group (a command may hold several sounds).
async function renameChannelSoundCommand(ownerId, oldCommand, newCommand) {
    return await run('UPDATE channel_sounds SET command = ? WHERE channel_owner_id = ? AND command = ?',
        [String(newCommand || '').toLowerCase(), ownerId, String(oldCommand || '').toLowerCase()]);
}

// Sounds attach emotes BY CODE — keep those references alive when an emote
// is renamed so the streamer's emote+sound combos don't silently break.
async function updateChannelSoundEmoteRefs(ownerId, oldCode, newCode) {
    return await run('UPDATE channel_sounds SET emote_code = ? WHERE channel_owner_id = ? AND emote_code = ?',
        [newCode || '', ownerId, oldCode]);
}

// ── The six staged tables: reads for the public APIs and Live's internal read API (T3) ──
// Same SQL and shapes as Live's database.js helpers of the same name; usernames come from the
// ctx_users projection instead of Live's users table.

async function isChannelModerator(userId, channelId) {
    return !!await get('SELECT 1 FROM channel_moderators WHERE user_id = ? AND channel_id = ?', [userId, channelId]);
}

/** The channel_moderation_settings row as it is, or null when the channel has none (defaults are Live's). */
async function getChannelModerationSettingsRow(channelId) {
    return await get('SELECT * FROM channel_moderation_settings WHERE channel_id = ?', [Number(channelId)]) || null;
}

/** A channel's moderators, with names, oldest first (Live's getChannelModerators). */
async function getChannelModerators(channelId) {
    return await all(`
        SELECT cm.id, cm.user_id, cm.added_by, cm.created_at,
               u.username, u.display_name, u.avatar_url,
               a.username as added_by_username
        FROM channel_moderators cm
        LEFT JOIN ctx_users u ON cm.user_id = u.id
        LEFT JOIN ctx_users a ON cm.added_by = a.id
        WHERE cm.channel_id = ?
        ORDER BY cm.created_at ASC, cm.id ASC
    `, [channelId]);
}

/** The channel's moderator user ids, oldest first (Live's policy answer carries the same list). */
async function getChannelModeratorIds(channelId) {
    return (await all('SELECT user_id FROM channel_moderators WHERE channel_id = ? ORDER BY created_at ASC, id ASC', [channelId])).map((r) => r.user_id);
}

/**
 * The channels a user moderates (Live's getChannelsByModerator). Channel title and owner come from
 * the ctx_channels / ctx_users projections; the extra `id` alias is what the dashboard reads.
 */
async function getChannelsByModerator(userId) {
    return await all(`
        SELECT cm.channel_id, cm.channel_id AS id, c.title,
               c.user_id AS user_id, c.user_id AS owner_user_id, u.username AS owner_username
        FROM channel_moderators cm
        LEFT JOIN ctx_channels c ON cm.channel_id = c.id
        LEFT JOIN ctx_users u ON c.user_id = u.id
        WHERE cm.user_id = ?
        ORDER BY cm.created_at ASC, cm.id ASC
    `, [userId]);
}

/** Custom emotes marked global (Live's getGlobalEmotes). */
async function getGlobalEmotes() {
    return await all(`SELECT e.*, u.username FROM emotes e
        LEFT JOIN ctx_users u ON e.user_id = u.id
        WHERE e.is_global = 1 AND e.is_approved = 1 ORDER BY code`);
}

/** A channel's emotes: ones targeted at the owner, plus the owner's own legacy uploads. */
async function getChannelEmotes(userId) {
    return await all(
        `SELECT e.*, u.username, up.username AS uploader_username, up.display_name AS uploader_display_name
           FROM emotes e
           LEFT JOIN ctx_users u ON e.user_id = u.id
           LEFT JOIN ctx_users up ON e.user_id = up.id
          WHERE ((e.channel_owner_id = ?) OR (e.channel_owner_id IS NULL AND e.user_id = ?))
            AND e.server_id IS NULL
            AND e.is_approved = 1
          ORDER BY code`,
        [userId, userId]
    );
}

/** How many emotes a channel holds (Live's countChannelEmotes; ownerId is the streamer's user id). */
async function countChannelEmotes(ownerId) {
    return (await get(
        'SELECT COUNT(*) as count FROM emotes WHERE ((channel_owner_id = ?) OR (channel_owner_id IS NULL AND user_id = ?)) AND server_id IS NULL',
        [ownerId, ownerId]
    ))?.count || 0;
}

/** The channel's emote with this code, any uploader (Live's getChannelEmoteByCode). */
async function getChannelEmoteByCode(ownerId, code) {
    return await get(
        `SELECT * FROM emotes
          WHERE code = ? AND ((channel_owner_id = ?) OR (channel_owner_id IS NULL AND user_id = ?))
            AND server_id IS NULL
          LIMIT 1`,
        [code, ownerId, ownerId]
    );
}

/** One emote by id, with its uploader's name (Live's getEmoteById). */
async function getEmoteById(id) {
    return await get('SELECT e.*, u.username FROM emotes e LEFT JOIN ctx_users u ON e.user_id = u.id WHERE e.id = ?', [id]);
}

/** A user's own emotes (Live's getEmotesByUser). */
async function getEmotesByUser(userId) {
    return await all('SELECT * FROM emotes WHERE user_id = ? AND server_id IS NULL ORDER BY code', [userId]);
}

/** Moderation actions with actor/target names (Live's getModerationActions). */
// Two columns SQLite declared INTEGER hold ids or names (its type affinity took both): moderation_actions.scope_id
// (a channel/stream id or a room slug) and chat_messages.deleted_by (a user id, or the name a purge records). The
// PostgreSQL columns are text; an id reads back as a number wherever a row leaves Chat, as it did.
function _idBack(r, col) {
    return r && typeof r[col] === 'string' && /^-?\d{1,15}$/.test(r[col]) ? { ...r, [col]: Number(r[col]) } : r;
}
function moderationRow(r) { return _idBack(r, 'scope_id'); }
function chatMessageRow(r) { return _idBack(r, 'deleted_by'); }

async function getModerationActions({ scopeType, scope_type, scopeId, scope_id, actor_user_id, target_user_id, limit = 50, offset = 0 } = {}) {
    const conditions = [];
    const params = [];
    const st = scopeType || scope_type;
    const si = scopeId || scope_id;
    if (st) { conditions.push('ma.scope_type = ?'); params.push(st); }
    if (si) { conditions.push('ma.scope_id = ?'); params.push(si); }
    if (actor_user_id) { conditions.push('ma.actor_user_id = ?'); params.push(actor_user_id); }
    if (target_user_id) { conditions.push('ma.target_user_id = ?'); params.push(target_user_id); }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(limit, offset);
    return (await all(`
        SELECT ma.*, actor.username AS actor_username, target.username AS target_username
        FROM moderation_actions ma
        LEFT JOIN ctx_users actor ON ma.actor_user_id = actor.id
        LEFT JOIN ctx_users target ON ma.target_user_id = target.id
        ${where}
        ORDER BY ma.created_at DESC
        LIMIT ? OFFSET ?
    `, params)).map(moderationRow);
}

/**
 * A channel's chat messages matching a search (Live's searchChannelChatMessages): one of the
 * channel's streams, or its offline room (channel_user_id), never another channel's room.
 */
async function searchChannelChatMessages(channel, { query, userId, limit = 50, offset = 0 } = {}) {
    const conditions = [
        '(cm.channel_user_id = ? OR cm.stream_id IN (SELECT id FROM ctx_streams WHERE channel_id = ? OR user_id = ?))',
        'cm.is_deleted = 0',
        '(cm.auto_delete_at IS NULL OR datetime(cm.auto_delete_at) > ov_now())',
    ];
    const params = [channel.user_id, channel.id, channel.user_id];
    if (query) { conditions.push('cm.message ILIKE ?'); params.push(`%${query}%`); }
    if (userId) { conditions.push('cm.user_id = ?'); params.push(userId); }
    params.push(limit, offset);
    return {
        messages: await all(`
            SELECT cm.*, u.username, u.display_name, u.avatar_url
            FROM chat_messages cm
            LEFT JOIN ctx_users u ON cm.user_id = u.id
            WHERE ${conditions.join(' AND ')}
            ORDER BY cm.timestamp DESC
            LIMIT ? OFFSET ?
        `, params),
    };
}

// ── The six tables' writes (channel moderators, settings, emotes, tags, chat AI) ──
// Chat has been the only writer of these six since the C-04 cutover, so there is no authority gate
// any more. Until Live N+1 is deployed, Live's current release still calls these functions over the
// bridge (op `db`) and reads both halves of the answer: `value` — what Live's function of the same
// name returns (its callers keep working) — and `mirror` — the rows as they are now, in the Live
// mirror's change shape, which Live applies to its own copy at once. Past Live N+1 nothing reads
// either half; the callers here use `.value` only.
function _writeResult(value, table, rows = [], deletedPks = []) {
    const plainValue = value && typeof value === 'object' && 'changes' in value && 'lastInsertRowid' in value
        ? { changes: value.changes, lastInsertRowid: Number(value.lastInsertRowid) } : value;
    return {
        value: plainValue === undefined ? null : plainValue,
        mirror: [
            ...deletedPks.map((pk) => ({ table, op: 'delete', pk })),
            ...rows.filter(Boolean).map((row) => ({ table, op: 'upsert', row })),
        ],
    };
}

// Channel moderators, settings and alert sounds (Live's /api/channels, the dashboard, /slow).
async function addChannelModerator(channelId, userId, addedBy) {
    const out = await transaction(async () => {
        const res = await run('INSERT INTO channel_moderators (channel_id, user_id, added_by) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [channelId, userId, addedBy]);
        return _writeResult(res, 'channel_moderators', await all('SELECT * FROM channel_moderators WHERE channel_id = ? AND user_id = ?', [channelId, userId]));
    });
    await _ctx().invalidateChannel(channelId);
    return out;
}

async function removeChannelModerator(channelId, userId) {
    const out = await transaction(async () => {
        const gone = await all('SELECT id FROM channel_moderators WHERE channel_id = ? AND user_id = ?', [channelId, userId]);
        const res = await run('DELETE FROM channel_moderators WHERE channel_id = ? AND user_id = ?', [channelId, userId]);
        return _writeResult(res, 'channel_moderators', [], gone.map((r) => ({ id: r.id })));
    });
    await _ctx().invalidateChannel(channelId);
    return out;
}

// Live's upsertChannelModerationSettings, clamps and all.
async function upsertChannelModerationSettings(channelId, fields) {
    const out = await transaction(async () => {
        const existing = await get('SELECT 1 FROM channel_moderation_settings WHERE channel_id = ?', [channelId]);
        if (existing) {
            const updates = [];
            const params = [];
            const set = (col, v) => { updates.push(`${col} = ?`); params.push(v); };
            if (fields.slow_mode_seconds !== undefined) set('slow_mode_seconds', fields.slow_mode_seconds);
            if (fields.followers_only !== undefined) set('followers_only', fields.followers_only ? 1 : 0);
            if (fields.emote_only !== undefined) set('emote_only', fields.emote_only ? 1 : 0);
            if (fields.allow_anonymous !== undefined) set('allow_anonymous', fields.allow_anonymous ? 1 : 0);
            if (fields.links_allowed !== undefined) set('links_allowed', fields.links_allowed ? 1 : 0);
            if (fields.gifs_enabled !== undefined) set('gifs_enabled', fields.gifs_enabled ? 1 : 0);
            if (fields.account_age_gate_hours !== undefined) set('account_age_gate_hours', Number(fields.account_age_gate_hours) || 0);
            if (fields.caps_percentage_limit !== undefined) set('caps_percentage_limit', Number(fields.caps_percentage_limit) || 0);
            if (fields.aggressive_filter !== undefined) set('aggressive_filter', fields.aggressive_filter ? 1 : 0);
            if (fields.max_message_length !== undefined) set('max_message_length', Math.max(50, Number(fields.max_message_length) || 500));
            if (fields.slur_filter_enabled !== undefined) set('slur_filter_enabled', fields.slur_filter_enabled ? 1 : 0);
            if (fields.slur_filter_use_builtin !== undefined) set('slur_filter_use_builtin', fields.slur_filter_use_builtin ? 1 : 0);
            if (fields.slur_filter_terms !== undefined) set('slur_filter_terms', String(fields.slur_filter_terms || '').slice(0, 4000));
            if (fields.slur_filter_regexes !== undefined) set('slur_filter_regexes', String(fields.slur_filter_regexes || '').slice(0, 8000));
            if (fields.slur_filter_nudge_message !== undefined) set('slur_filter_nudge_message', String(fields.slur_filter_nudge_message || '').slice(0, 800));
            if (fields.slur_filter_disabled_categories !== undefined) set('slur_filter_disabled_categories', String(fields.slur_filter_disabled_categories || '[]').slice(0, 200));
            if (fields.ip_approval_mode !== undefined) set('ip_approval_mode', fields.ip_approval_mode ? 1 : 0);
            if (fields.soundboard_enabled !== undefined) set('soundboard_enabled', fields.soundboard_enabled ? 1 : 0);
            if (fields.soundboard_allow_pitch !== undefined) set('soundboard_allow_pitch', fields.soundboard_allow_pitch ? 1 : 0);
            if (fields.soundboard_allow_speed !== undefined) set('soundboard_allow_speed', fields.soundboard_allow_speed ? 1 : 0);
            if (fields.soundboard_banned_ids !== undefined) set('soundboard_banned_ids', String(fields.soundboard_banned_ids || '').slice(0, 4000));
            if (fields.viewer_auto_delete_enabled !== undefined) set('viewer_auto_delete_enabled', fields.viewer_auto_delete_enabled ? 1 : 0);
            if (fields.viewer_delete_all_enabled !== undefined) set('viewer_delete_all_enabled', fields.viewer_delete_all_enabled ? 1 : 0);
            if (fields.custom_emotes_enabled !== undefined) set('custom_emotes_enabled', fields.custom_emotes_enabled ? 1 : 0);
            if (fields.custom_sounds_enabled !== undefined) set('custom_sounds_enabled', fields.custom_sounds_enabled ? 1 : 0);
            if (fields.max_sound_seconds !== undefined) set('max_sound_seconds', Math.min(30, Math.max(1, Number(fields.max_sound_seconds) || 10)));
            if (fields.uploads_mods_only !== undefined) set('uploads_mods_only', fields.uploads_mods_only ? 1 : 0);
            if (fields.mods_can_edit_about !== undefined) set('mods_can_edit_about', fields.mods_can_edit_about ? 1 : 0);
            if (fields.emote_scale !== undefined) set('emote_scale', Math.min(300, Math.max(50, Number(fields.emote_scale) || 100)));
            if (fields.emote_size_min !== undefined) set('emote_size_min', Math.min(200, Math.max(25, Number(fields.emote_size_min) || 50)));
            if (fields.emote_size_max !== undefined) set('emote_size_max', Math.min(400, Math.max(50, Number(fields.emote_size_max) || 200)));
            if (fields.sounds_mods_only !== undefined) set('sounds_mods_only', fields.sounds_mods_only ? 1 : 0);
            if (fields.sound_min_speed !== undefined) set('sound_min_speed', Math.min(1, Math.max(0.1, Number(fields.sound_min_speed) || 0.5)));
            if (fields.sound_max_speed !== undefined) set('sound_max_speed', Math.min(5, Math.max(1, Number(fields.sound_max_speed) || 3.0)));
            if (fields.sound_min_pitch_cents !== undefined) set('sound_min_pitch_cents', Math.min(0, Math.max(-2400, Math.round(Number(fields.sound_min_pitch_cents) || -1200))));
            if (fields.sound_max_pitch_cents !== undefined) set('sound_max_pitch_cents', Math.max(0, Math.min(2400, Math.round(Number(fields.sound_max_pitch_cents) || 1200))));
            if (updates.length > 0) {
                updates.push('updated_at = ov_now()');
                params.push(channelId);
                await run(`UPDATE channel_moderation_settings SET ${updates.join(', ')} WHERE channel_id = ?`, params);
            }
        } else {
            const b = (v, dflt) => (v !== undefined ? (v ? 1 : 0) : dflt);
            await run(
                `INSERT INTO channel_moderation_settings (
                    channel_id, slow_mode_seconds, followers_only, emote_only,
                    allow_anonymous, links_allowed, gifs_enabled, account_age_gate_hours,
                    caps_percentage_limit, aggressive_filter, max_message_length,
                    slur_filter_enabled, slur_filter_use_builtin, slur_filter_terms, slur_filter_regexes, slur_filter_nudge_message, slur_filter_disabled_categories,
                    ip_approval_mode, soundboard_enabled, soundboard_allow_pitch, soundboard_allow_speed, soundboard_banned_ids,
                    viewer_auto_delete_enabled, viewer_delete_all_enabled,
                    custom_emotes_enabled, custom_sounds_enabled, max_sound_seconds, uploads_mods_only, emote_scale,
                    emote_size_min, emote_size_max, sounds_mods_only, mods_can_edit_about
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    channelId,
                    fields.slow_mode_seconds || 0,
                    fields.followers_only ? 1 : 0,
                    fields.emote_only ? 1 : 0,
                    b(fields.allow_anonymous, 1),
                    b(fields.links_allowed, 1),
                    b(fields.gifs_enabled, 1),
                    Number(fields.account_age_gate_hours) || 0,
                    Number(fields.caps_percentage_limit) || 0,
                    fields.aggressive_filter ? 1 : 0,
                    Math.max(50, Number(fields.max_message_length) || 500),
                    fields.slur_filter_enabled ? 1 : 0,
                    b(fields.slur_filter_use_builtin, 1),
                    String(fields.slur_filter_terms || '').slice(0, 4000),
                    String(fields.slur_filter_regexes || '').slice(0, 8000),
                    String(fields.slur_filter_nudge_message || '').slice(0, 800),
                    String(fields.slur_filter_disabled_categories || '[]').slice(0, 200),
                    fields.ip_approval_mode ? 1 : 0,
                    b(fields.soundboard_enabled, 1),
                    b(fields.soundboard_allow_pitch, 1),
                    b(fields.soundboard_allow_speed, 1),
                    String(fields.soundboard_banned_ids || '').slice(0, 4000),
                    b(fields.viewer_auto_delete_enabled, 1),
                    b(fields.viewer_delete_all_enabled, 1),
                    b(fields.custom_emotes_enabled, 1),
                    b(fields.custom_sounds_enabled, 1),
                    Math.min(30, Math.max(1, Number(fields.max_sound_seconds) || 10)),
                    fields.uploads_mods_only ? 1 : 0,
                    Math.min(300, Math.max(50, Number(fields.emote_scale) || 100)),
                    Math.min(200, Math.max(25, Number(fields.emote_size_min) || 50)),
                    Math.min(400, Math.max(50, Number(fields.emote_size_max) || 200)),
                    fields.sounds_mods_only ? 1 : 0,
                    fields.mods_can_edit_about ? 1 : 0,
                ]
            );
        }
        // tts_max_length and sub_only, as Live: after the UPDATE or the fresh INSERT.
        if (fields.tts_max_length !== undefined) {
            await run('UPDATE channel_moderation_settings SET tts_max_length = ? WHERE channel_id = ?', [Math.min(1000, Math.max(10, Number(fields.tts_max_length) || 1000)), channelId]);
        }
        if (fields.sub_only !== undefined) await run('UPDATE channel_moderation_settings SET sub_only = ? WHERE channel_id = ?', [fields.sub_only ? 1 : 0, channelId]);
        if (fields.automod_enabled !== undefined) await run('UPDATE channel_moderation_settings SET automod_off = ? WHERE channel_id = ?', [fields.automod_enabled ? 0 : 1, channelId]);
        if (fields.help_notice_enabled !== undefined) await run('UPDATE channel_moderation_settings SET help_notice_enabled = ? WHERE channel_id = ?', [fields.help_notice_enabled ? 1 : 0, channelId]);
        if (fields.reader_translation !== undefined) await run('UPDATE channel_moderation_settings SET reader_translation = ? WHERE channel_id = ?', [fields.reader_translation ? 1 : 0, channelId]);
        const row = await get('SELECT * FROM channel_moderation_settings WHERE channel_id = ?', [channelId]);
        return _writeResult(row, 'channel_moderation_settings', [row]);
    });
    await _ctx().invalidateChannel(channelId);
    return out;
}

// Donation / goal alert sounds live on the settings row (url = the file's path in the sounds dir).
async function setChannelAlertSound(channelId, kind, url, mime) {
    const out = await transaction(async () => {
        if (!await get('SELECT 1 FROM channel_moderation_settings WHERE channel_id = ?', [channelId])) {
            await run('INSERT INTO channel_moderation_settings (channel_id) VALUES (?)', [channelId]);
        }
        const col = kind === 'goal' ? 'goal_sound' : 'donation_sound';
        const res = await run(`UPDATE channel_moderation_settings SET ${col}_url = ?, ${col}_mime = ? WHERE channel_id = ?`, [url || null, mime || null, channelId]);
        return _writeResult(res, 'channel_moderation_settings', [await get('SELECT * FROM channel_moderation_settings WHERE channel_id = ?', [channelId])]);
    });
    await _ctx().invalidateChannel(channelId);
    return out;
}

// Emotes (Live's /api/emotes; media_url/media_asset_id are OpenVibe.Media's copy — Live's
// asset-sync filled them onto the shared rows, Chat uploads through its own Media token now).
async function createEmote({ user_id, code, url, animated = false, width = 28, height = 28, is_global = false, channel_owner_id = null, size = 100, media_url = null, media_asset_id = null }) {
    return await transaction(async () => {
        const res = await run(
            `INSERT INTO emotes (user_id, code, url, animated, width, height, is_global, channel_owner_id, size, media_url, media_asset_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [user_id, code, url, animated ? 1 : 0, width, height, is_global ? 1 : 0, channel_owner_id || null, Math.min(400, Math.max(25, parseInt(size, 10) || 100)), media_url || null, media_asset_id || null]
        );
        return _writeResult(res, 'emotes', [await get('SELECT * FROM emotes WHERE id = ?', [res.lastInsertRowid])]);
    });
}

async function updateEmote(id, { code, size } = {}) {
    const sets = [];
    const params = [];
    if (code !== undefined) { sets.push('code = ?'); params.push(code); }
    if (size !== undefined) { sets.push('size = ?'); params.push(Math.min(400, Math.max(25, parseInt(size, 10) || 100))); }
    if (!sets.length) return _writeResult({ changes: 0 }, 'emotes');
    return await transaction(async () => {
        const res = await run(`UPDATE emotes SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
        return _writeResult(res, 'emotes', [await get('SELECT * FROM emotes WHERE id = ?', [id])]);
    });
}

async function deleteEmote(id) {
    return await transaction(async () => {
        const had = await get('SELECT id FROM emotes WHERE id = ?', [id]);
        const res = await run('DELETE FROM emotes WHERE id = ?', [id]);
        return _writeResult(res, 'emotes', [], had ? [{ id: had.id }] : []);
    });
}

/** The emote's copy on OpenVibe.Media (Live's asset-sync). */
async function setEmoteMedia(id, mediaUrl, mediaAssetId) {
    return await transaction(async () => {
        const res = await run('UPDATE emotes SET media_url = ?, media_asset_id = ? WHERE id = ?', [mediaUrl || null, mediaAssetId || null, id]);
        return _writeResult(res, 'emotes', [await get('SELECT * FROM emotes WHERE id = ?', [id])]);
    });
}

// User tags (owned chat tags; Live has had no writer since its game tags went read-only).
async function grantUserTag(userId, tagId, source = 'shop') {
    return await transaction(async () => {
        const res = await run('INSERT INTO user_tags (user_id, tag_id, source) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [userId, String(tagId), source || 'shop']);
        return _writeResult(res, 'user_tags', [await get('SELECT * FROM user_tags WHERE user_id = ? AND tag_id = ?', [userId, String(tagId)])]);
    });
}

async function revokeUserTag(userId, tagId) {
    return await transaction(async () => {
        const gone = await all('SELECT id FROM user_tags WHERE user_id = ? AND tag_id = ?', [userId, String(tagId)]);
        const res = await run('DELETE FROM user_tags WHERE user_id = ? AND tag_id = ?', [userId, String(tagId)]);
        return _writeResult(res, 'user_tags', [], gone.map((r) => ({ id: r.id })));
    });
}

// Chat AI (Live's server/ai/chat-ai.js): rolling summaries and the append-only timeline.
async function upsertChatAiSummary(sfx) {
    const {
        scope, subject_id = 0, window, overview = '', memory_json = '', timeline_json = '[]',
        message_count = 0, window_message_count = 0, last_message_id = 0,
        window_label = '', window_start = null, window_end = null,
        people = 0, topics_json = '[]', global_sources_json = null,
    } = sfx || {};
    return await transaction(async () => {
        const res = await run(
            `INSERT INTO chat_ai_summaries
                (scope, subject_id, "window", overview, memory_json, timeline_json, message_count,
                 window_message_count, last_message_id, window_label, window_start, window_end, people, topics_json, global_sources_json, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ov_now())
             ON CONFLICT(scope, subject_id, "window") DO UPDATE SET
                overview = excluded.overview,
                memory_json = excluded.memory_json,
                timeline_json = excluded.timeline_json,
                message_count = excluded.message_count,
                window_message_count = excluded.window_message_count,
                last_message_id = excluded.last_message_id,
                window_label = excluded.window_label,
                window_start = excluded.window_start,
                window_end = excluded.window_end,
                people = excluded.people,
                topics_json = excluded.topics_json,
                global_sources_json = excluded.global_sources_json,
                updated_at = ov_now()`,
            [scope, subject_id || 0, window, overview, memory_json, timeline_json, message_count,
                window_message_count, last_message_id, window_label, window_start, window_end, people, topics_json, global_sources_json]
        );
        return _writeResult(res, 'chat_ai_summaries', [await get('SELECT * FROM chat_ai_summaries WHERE scope = ? AND subject_id = ? AND "window" = ?', [scope, subject_id || 0, window])]);
    });
}

// The notes job's write for a relayed name: only when no removal of the name's lines came in since the job read the
// removal count (`readForgets`, getRelayNotesCutoff: every row of the name, each spelling of its platform); the row locks
// make a removal committing meanwhile wait or win. readOut, when given, is asked under those locks: true (a line it read is of
// a channel taken out of the log since, server/ai/forget-room.js readOut) writes nothing either. The channel's worker takes
// the same row locks before it reads the notes' cursor (forget-room.js summarised), so it sees this write or this check
// sees its log line. mayWrite, when given, is asked there too: false writes nothing (server/ai/out-channel-notes.js).
async function upsertRelayChatAiSummary(readForgets, summary, { readOut = null, mayWrite = null } = {}) {
    return await transaction(async () => {
        const own = await get('SELECT platform, username FROM relay_users WHERE id = ?', [Number(summary && summary.subject_id)]);
        if (!own) return null;
        const platforms = _relayAliases(own.platform);
        const rows = await all(`SELECT ai_notes_forgets FROM relay_users WHERE platform IN (${_inList(platforms)}) AND username = ? ORDER BY id FOR UPDATE`,
            [...platforms, own.username]);
        const forgets = rows.reduce((n, r) => n + Number(r.ai_notes_forgets || 0), 0);
        if (forgets !== Number(readForgets)) return null;
        if (readOut && await readOut()) return null;
        if (mayWrite && !(await mayWrite())) return null;
        return await upsertChatAiSummary({ ...summary, scope: 'relay' });
    });
}

async function addChatTimelineEvents(scope, subjectId, events) {
    if (!Array.isArray(events) || !events.length) return _writeResult(0, 'chat_timeline_events');
    return await transaction(async () => {
        let n = 0;
        const ids = [];
        for (const e of events) {
            if (!e || !e.label || !e.ts) continue;
            try {
                const sourceId = e.message_id == null ? null : Number(e.message_id);
                const text = [String(e.label).slice(0, 120), String(e.detail || '').slice(0, 400), String(e.kind || 'moment').slice(0, 20)];
                const res = (scope || 'global') === 'global' && !subjectId && sourceId != null
                    ? await run(`INSERT INTO chat_timeline_events (scope, subject_id, ts, label, detail, kind, message_id)
                          SELECT 'global', 0, cm.timestamp, ?, ?, ?, cm.id FROM chat_messages cm
                          WHERE cm.id = ? AND cm.timestamp IS NOT NULL AND ${_globalAiSource()} ON CONFLICT DO NOTHING`, [...text, sourceId])
                    : await run('INSERT INTO chat_timeline_events (scope, subject_id, ts, label, detail, kind, message_id) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
                        [scope || 'global', subjectId || 0, e.ts, ...text, sourceId]);
                if (res.changes) ids.push(Number(res.lastInsertRowid));
                n++;   // Live counts every event it tried, the duplicates included
            } catch { /* */ }
        }
        return _writeResult(n, 'chat_timeline_events', (await Promise.all(ids.map(async (id) => await get('SELECT * FROM chat_timeline_events WHERE id = ?', [id])))));
    });
}

// ── Stream timeline events (Task AA): broadcast facts in the existing chat_timeline_events log ──
// scope 'stream' + subject_id = Live stream id; label = kind; detail = validated JSON facts.
async function recordStreamEvent(streamId, { ts, kind, detail, broadcastId = null }) {
    const sid = Number(streamId);
    const bid = Number.isSafeInteger(Number(broadcastId)) && Number(broadcastId) > 0 ? Number(broadcastId) : null;
    // The stored row is the answer, also on a retry under a new key with the same time and kind: it
    // carries the detail and chain key that were actually written, not the ones this call offered.
    const STORED = "SELECT id, subject_id AS stream_id, ts, label, detail, broadcast_id FROM chat_timeline_events WHERE scope = 'stream' AND subject_id = ? AND ts = ? AND label = ?";
    const existing = await get(STORED, [sid, ts, kind]);
    if (existing) return existing;
    await run("INSERT INTO chat_timeline_events (scope, subject_id, ts, label, detail, kind, broadcast_id) VALUES ('stream', ?, ?, ?, ?, 'stream-event', ?) ON CONFLICT DO NOTHING", [sid, ts, kind, detail, bid]);
    return await get(STORED, [sid, ts, kind]) || null;
}
// One broadcast across its resumed parts (Live's streams.broadcast_id, the first part's stream id):
// rows stamped with the chain key (indexed column, migration 0135), the first part's own rows (its id
// is the chain key, and its early rows predate Live setting it), and the rows of every part Chat's
// projection knows in the chain (stored before the stream sync carried the id). Each arm is indexed.
async function getStreamEventsByBroadcast(broadcastId, options = {}) {
    const opts = typeof options === 'number' ? { limit: options } : (options || {});
    const bid = Number(broadcastId);
    const own = Number.isSafeInteger(Number(opts.streamId)) && Number(opts.streamId) > 0 ? Number(opts.streamId) : bid;
    const conds = ["scope = 'stream'", '(broadcast_id = ? OR subject_id = ? OR subject_id = ? OR subject_id IN (SELECT id FROM ctx_streams WHERE broadcast_id = ?))'];
    const params = [bid, bid, own, bid];
    if (opts.from) { conds.push('ts >= ?'); params.push(String(opts.from)); }
    if (opts.to) { conds.push('ts <= ?'); params.push(String(opts.to)); }
    const limit = Math.max(1, Math.min(1000, Number(opts.limit) || 500));
    params.push(limit);
    return await all(`SELECT id, subject_id AS stream_id, ts, label, detail, broadcast_id FROM chat_timeline_events WHERE ${conds.join(' AND ')} ORDER BY ts ASC, id ASC LIMIT ?`, params);
}
async function getStreamEvents(streamId, options = {}) {
    const opts = typeof options === 'number' ? { limit: options } : (options || {});
    const conds = ["scope = 'stream'", 'subject_id = ?'];
    const params = [Number(streamId)];
    if (opts.from) { conds.push('ts >= ?'); params.push(String(opts.from)); }
    if (opts.to) { conds.push('ts <= ?'); params.push(String(opts.to)); }
    const limit = Math.max(1, Math.min(1000, Number(opts.limit) || 500));
    params.push(limit);
    return await all(`SELECT id, subject_id AS stream_id, ts, label, detail, broadcast_id FROM chat_timeline_events WHERE ${conds.join(' AND ')} ORDER BY ts ASC, id ASC LIMIT ?`, params);
}

// ── Chat AI reads (the job and its routes) ────────────────────
// Live's server/db/database.js helpers, moved: same SQL, but Live's `users`/`streams` joins read
// the ctx_* projections here (Live's rows are not in this database).
// A line out of the public log, or forgotten with it (server/ai/forget-words.js), is never read again; nor is a chat copy
// of a relay log line taken out or forgotten, also one that lands after the removal (a relay retry) or after a put-back.
// The Global timeline's reads (publicGlobalTimelineSource) take this part too: they replace the rest of the rule, not this.
const _CHAT_AI_NOT_FORGOTTEN = `cm.ai_forgotten_at IS NULL
    AND (cm.user_id IS NOT NULL OR cm.source_platform IS NULL OR NOT EXISTS (SELECT 1 FROM relay_log l
        WHERE (l.ai_forgotten_at IS NOT NULL OR l.archive_removed_at IS NOT NULL OR NOT ${require('../archive/chat-eligibility').roomOn('l')})
            AND ${require('../ai/forget-words').COPY_OF_LOG_LINE}))
    AND ${require('../archive/chat-eligibility').liveChannelOn('cm')}`;   // nor a line of an OpenVibe.Live channel taken out
const _CHAT_AI_WHERE = `cm.is_deleted = 0 AND cm.message_type != 'system'
    AND cm.archive_removed_at IS NULL AND ${_CHAT_AI_NOT_FORGOTTEN}
    AND COALESCE(cm.source_platform,'') != 'ai'
    AND cm.auto_delete_at IS NULL`;   // a line set to delete itself never goes to AI, as the archive leaves it out

async function getChatAiSummary(scope, subjectId, window) {
    return await get('SELECT * FROM chat_ai_summaries WHERE scope = ? AND subject_id = ? AND "window" = ?',
        [scope, subjectId || 0, window]) || null;
}
async function getChatAiSummaries(scope, subjectId) {
    return await all('SELECT * FROM chat_ai_summaries WHERE scope = ? AND subject_id = ? ORDER BY "window"',
        [scope, subjectId || 0]);
}
async function deleteChatAiSubjectMemory(subjectId) {
    const id = Number(subjectId);
    if (!Number.isSafeInteger(id) || id <= 0) return false;
    return await transaction(async () => {
        await run("DELETE FROM chat_ai_summaries WHERE scope = 'user' AND subject_id = ?", [id]);
        await run("DELETE FROM chat_timeline_events WHERE scope = 'user' AND subject_id = ?", [id]);
        return true;
    });
}
// Prefer the stored channel. Older Global relay messages may carry only a stream id.
function globalTimelineChannel(alias) {
    return `COALESCE(${alias}.channel_user_id, (SELECT s.user_id FROM ctx_streams s WHERE s.id = ${alias}.stream_id))`;
}

// Shared by the Global timeline, its reply counts and the AI source check. A line said in an unlisted stream (its own
// row or its slot, live-context listedSql) is not one: Global's own reads leave it out (history-store GLOBAL_SELECT,
// chat-server forwardToGlobal), so the timeline does not cite it and the overview does not read it.
function publicGlobalTimelineSource(alias) {
    return `${publicArchiveChat(alias)}
        AND (${alias}.message_type IN ('chat', 'clip') OR (${alias}.message_type = 'system'
             AND ${alias}.metadata LIKE '%vod_link%'))
        AND (${alias}.stream_id IS NULL OR NOT EXISTS (SELECT 1 FROM ctx_streams tl_s
            LEFT JOIN ctx_managed_streams tl_ms ON tl_ms.id = tl_s.managed_stream_id
            WHERE tl_s.id = ${alias}.stream_id AND NOT (${_ctx().listedSql('tl_s', 'tl_ms')})))`;
}

// What the Global AI may read or cite: a public Global source (alias cm) that was not forgotten (server/ai/forget-words.js).
function _globalAiSource() {
    return `${publicGlobalTimelineSource('cm')} AND ${_CHAT_AI_NOT_FORGOTTEN}`;
}

async function getPublicGlobalTimelineSources(ids) {
    if (!ids.length) return [];
    // source_platform and timestamp: consent.roomRows reads them to leave out a relayed name whose AI notes are off.
    return await all(`SELECT cm.id, cm.message, cm.message_type, cm.metadata, cm.username, cm.user_id, cm.subject_id, cm.edited_at,
               cm.source_platform, cm.timestamp,
               ch.subject_id AS channel_subject, ch.username AS channel_username
        FROM chat_messages cm LEFT JOIN ctx_users ch ON ch.id = ${globalTimelineChannel('cm')}
        WHERE cm.id = ANY(?) AND ${_globalAiSource()}`, [ids]);
}

// A notice stays pending until its Global source was recorded. Do not share
// the overview's watermark: chat bursts, a failed write, and a lower ID which
// commits after the scan must not use up a recording notice.
async function getUnrecordedGlobalNotices(afterId = 0) {
    return await all(`SELECT cm.id, cm.timestamp, cm.message, cm.message_type, cm.metadata, cm.username, cm.user_id, cm.source_platform
        FROM chat_messages cm
        WHERE cm.id > ? AND cm.timestamp IS NOT NULL AND cm.is_global = 1 AND cm.message_type = 'system' AND cm.metadata LIKE '%vod_link%'
          AND ${_globalAiSource()}
          AND NOT EXISTS (SELECT 1 FROM chat_timeline_events e
            WHERE e.scope = 'global' AND e.subject_id = 0 AND e.message_id = cm.id)
        ORDER BY cm.id ASC LIMIT 100`, [afterId]);
}

// Paginated + searchable timeline browse. `before` = epoch ms (exclusive upper bound); `q`
// filters label/detail; `since` = epoch ms lower bound (for period jumps). Newest first.
async function getChatTimelineEvents({ scope = 'global', subjectId = 0, before = null, since = null, q = null, limit = 25, publicGlobal = false } = {}) {
    if (publicGlobal) {
        const { browse } = require('../chat/global-timeline');
        return (await browse({ before, since, q, limit, legacy: true, paginate: false })).events;
    }
    const conds = ['e.scope = ?', 'e.subject_id = ?'];
    const params = [scope, subjectId || 0];
    if (before) { conds.push("ts < to_char(to_timestamp(?) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')"); params.push(Math.floor(before / 1000)); }
    if (since) { conds.push("ts >= to_char(to_timestamp(?) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')"); params.push(Math.floor(since / 1000)); }
    if (q && String(q).trim()) { const like = '%' + String(q).trim().slice(0, 60) + '%'; conds.push('(label ILIKE ? OR detail ILIKE ?)'); params.push(like, like); }
    params.push(Math.min(60, Math.max(1, limit)));
    try {
        return await all(`SELECT e.id, e.ts, e.label, e.detail, e.kind, e.message_id
            FROM chat_timeline_events e WHERE ${conds.join(' AND ')} ORDER BY e.ts DESC, e.id DESC LIMIT ?`, params);
    } catch { return []; }
}

async function getMaxChatMessageId() {
    return (await get('SELECT MAX(id) AS m FROM chat_messages'))?.m || 0;
}
// Count analyzable messages newer than a high-water id (optionally for one user).
async function countChatMessagesSince(afterId, userId = null, { publicGlobal = false } = {}) {
    let sql = `SELECT COUNT(*) AS c FROM chat_messages cm WHERE ${publicGlobal ? _globalAiSource() : _CHAT_AI_WHERE} AND cm.id > ?`;
    const params = [afterId || 0];
    if (userId) { sql += ' AND cm.user_id = ?'; params.push(userId); }
    return (await get(sql, params))?.c || 0;
}
// Fetch analyzable messages for AI batching (with the channel/broadcaster label).
async function getChatMessagesForAi({ afterId = null, sinceTs = null, userId = null, channelUserId = null, limit = 400, order = 'asc', publicGlobal = false } = {}) {
    let sql = `SELECT cm.id, cm.user_id, cm.subject_id, cm.username, cm.message, cm.message_type, cm.timestamp,
                      cm.stream_id, cm.channel_user_id, cm.is_global, cm.metadata, cm.edited_at, cm.source_platform,
                      ch.username AS channel_username, ch.display_name AS channel_display, ch.subject_id AS channel_subject
               FROM chat_messages cm
               LEFT JOIN ctx_users ch ON ch.id = ${publicGlobal ? globalTimelineChannel('cm') : 'cm.channel_user_id'}
               WHERE ${publicGlobal ? _globalAiSource() : _CHAT_AI_WHERE}`;
    const params = [];
    if (afterId != null) { sql += ' AND cm.id > ?'; params.push(afterId); }
    if (sinceTs != null) { sql += ' AND cm.timestamp >= ?'; params.push(sinceTs); }
    if (userId) { sql += ' AND cm.user_id = ?'; params.push(userId); }
    if (channelUserId != null) { sql += ' AND cm.channel_user_id = ? AND cm.is_global = 0'; params.push(Number(channelUserId)); }
    sql += ` ORDER BY cm.id ${order === 'desc' ? 'DESC' : 'ASC'} LIMIT ?`;
    params.push(Math.max(1, Math.min(2000, limit)));
    const rows = await all(sql, params);
    return order === 'desc' ? rows.reverse() : rows;
}
// Timestamp of the Nth-most-recent analyzable message — drives the adaptive overview window.
async function getNthRecentChatTs(n, userId = null, { publicGlobal = false } = {}) {
    let sql = `SELECT cm.timestamp AS ts FROM chat_messages cm WHERE ${publicGlobal ? _globalAiSource() : _CHAT_AI_WHERE}`;
    const params = [];
    if (userId) { sql += ' AND cm.user_id = ?'; params.push(userId); }
    sql += ' ORDER BY cm.id DESC LIMIT 1 OFFSET ?';
    params.push(Math.max(0, (n | 0) - 1));
    return (await get(sql, params))?.ts || null;
}

// ── Room insight (plan 2026-11-10, part 2): rooms, server channels and Live channels ─────────────
// The newest messages of one room (oldest first), with the author's subject so the job can ask Network
// whether AI may read them. AI members' own answers are not people's messages: left out.
async function getRoomMessagesForAi({ roomId, limit = 120 } = {}) {
    const rows = await all(`SELECT m.id, m.room_id, m.user_id, m.subject_id, m.message, m.created_at,
                                   u.username, u.display_name
                            FROM room_messages m LEFT JOIN ctx_users u ON u.id = m.user_id
                            WHERE m.room_id = ? AND m.is_deleted = 0 AND m.archive_removed_at IS NULL AND m.ai_member_id IS NULL AND m.agent_stream = false
                            ORDER BY m.id DESC LIMIT ?`,
        [Number(roomId), Math.max(1, Math.min(400, Number(limit) || 120))]);
    return (rows || []).reverse();
}

// Rooms with enough new chat (or a stale summary) to refresh. A server's channels are rooms too.
async function getRoomsNeedingInsight({ threshold = 20, staleCutoffIso, sinceTs, limit = 2 } = {}) {
    return await all(`
        SELECT r.id, r.slug, r.name, r.visibility, MAX(m.id) AS max_id,
               CAST(SUM(CASE WHEN m.id > COALESCE(s.last_message_id, 0) THEN 1 ELSE 0 END) AS BIGINT) AS new_msgs
        FROM rooms r
        JOIN room_messages m ON m.room_id = r.id AND m.is_deleted = 0 AND m.ai_member_id IS NULL AND m.agent_stream = false
        LEFT JOIN chat_ai_summaries s
          ON s.scope = 'room' AND s.subject_id = r.id AND s."window" = 'rolling'
        WHERE r.archived_at IS NULL AND r.assistant = 0
          AND COALESCE(r.ai_insight, CASE WHEN r.visibility = 'public' THEN 1 ELSE 0 END) = 1
          AND m.created_at >= ?
        GROUP BY r.id, r.slug, r.name, r.visibility, s.last_message_id, s.updated_at
        HAVING SUM(CASE WHEN m.id > COALESCE(s.last_message_id, 0) THEN 1 ELSE 0 END) > 0
           AND ( SUM(CASE WHEN m.id > COALESCE(s.last_message_id, 0) THEN 1 ELSE 0 END) >= ?
                 OR s.last_message_id IS NULL OR s.updated_at IS NULL OR s.updated_at < ? )
        ORDER BY new_msgs DESC, r.id
        LIMIT ?`, [sinceTs, threshold, staleCutoffIso, Math.max(1, limit)]);
}

// The newest messages of one Live channel chat, oldest first.
async function getChannelMessagesForAi({ channelUserId, limit = 120 } = {}) {
    return await getChatMessagesForAi({ channelUserId, limit, order: 'desc' });
}

// A relayed line the shared summaries may not read (server/ai/relay-notes.js sharedRows): a proven name whose notes are off,
// or a line it said up to its return from off. The channel discovery does not count it, or a channel where only such names
// talk would rank first on every pass (newest-count first, one a pass) for nothing the AI may read, and no other channel
// would be summarised. A count, not a gate: sharedRows still decides what is read.
const _OFF_NAME_LINE = (() => {
    const s = require('../archive/claims').senderSql('cm');
    return `cm.user_id IS NULL AND EXISTS (SELECT 1 FROM relay_name_claims nc
        WHERE nc.verified_at IS NOT NULL AND nc.platform = ${s.platform} AND nc.name_key = ${s.key}
          AND (nc.notes = 'off' OR regexp_replace(replace(cm.timestamp, 'T', ' '), 'Z$', '') <= nc.notes_since))`;
})();

// Live channels with enough new chat (or a stale summary) to refresh. The old full-window
// aggregate counted old rows just to discard them. Enumerate occupied channel ids with an
// index seek to the next distinct id (including channels with no current ctx projection),
// then seek past each saved cursor. A missing cursor still starts at the time window.
function channelInsightQuery({ threshold = 30, staleCutoffIso, sinceTs, limit = 1 } = {}) {
    // The same message eligibility and timestamp restriction must apply both to the bounded
    // admission check and to the exact count/watermark. No older message can be the maximum
    // once there is any eligible id greater than the cursor.
    const fresh = since => `cm.channel_user_id = c.channel_id AND cm.id > c.last_id AND cm.is_global = 0
          AND ${_CHAT_AI_WHERE} AND cm.timestamp >= ${since} AND NOT (${_OFF_NAME_LINE})`;
    return { sql: `
        WITH RECURSIVE settings AS (SELECT ?::text AS since_ts, ?::numeric AS threshold, ?::text AS stale_cutoff),
        channel_ids(channel_id) AS (
            (SELECT channel_user_id FROM chat_messages
             WHERE channel_user_id IS NOT NULL AND is_global = 0 AND is_deleted = 0
             ORDER BY channel_user_id LIMIT 1)
            UNION ALL
            SELECT nxt.channel_id FROM channel_ids prev
            JOIN LATERAL (
                SELECT cm.channel_user_id AS channel_id FROM chat_messages cm
                WHERE cm.channel_user_id > prev.channel_id AND cm.channel_user_id IS NOT NULL
                  AND cm.is_global = 0 AND cm.is_deleted = 0
                ORDER BY cm.channel_user_id LIMIT 1
            ) nxt ON true
        ), candidates AS (
            SELECT ch.channel_id, COALESCE(s.last_message_id, 0) AS last_id,
                   (s.last_message_id IS NULL OR s.updated_at IS NULL OR s.updated_at < cfg.stale_cutoff) AS stale,
                   cfg.since_ts, cfg.threshold
            FROM channel_ids ch CROSS JOIN settings cfg
            LEFT JOIN chat_ai_summaries s
              ON s.scope = 'channel' AND s.subject_id = ch.channel_id AND s."window" = 'rolling'
        ), qualified AS MATERIALIZED (
            SELECT c.channel_id, c.last_id FROM candidates c
            JOIN LATERAL (
                SELECT COUNT(*) AS n FROM (
                    SELECT 1 FROM chat_messages cm WHERE ${fresh('c.since_ts')}
                    ORDER BY cm.id LIMIT CASE WHEN c.stale THEN 1 ELSE GREATEST(1, CEIL(c.threshold)::bigint) END
                ) witness
            ) enough ON true
            WHERE enough.n > 0 AND (enough.n >= c.threshold OR c.stale)
        )
        SELECT c.channel_id, fresh.max_id, fresh.new_msgs
        FROM qualified c
        JOIN LATERAL (
            SELECT MAX(cm.id) AS max_id, COUNT(*) AS new_msgs
            FROM chat_messages cm WHERE ${fresh('?')}
        ) fresh ON true
        -- Exact new counts are necessary only for qualified channels: capping their returned counts
        -- would change the existing priority of a busy channel and the watermark used by the job.
        ORDER BY fresh.new_msgs DESC, c.channel_id LIMIT ?`,
        params: [sinceTs, threshold, staleCutoffIso, sinceTs, Math.max(1, limit)] };
}

async function getChannelsNeedingInsight(options) {
    const query = channelInsightQuery(options);
    return await all(query.sql, query.params);
}

// Users with enough new chat activity (or a stale summary) to warrant an AI refresh.
async function getUsersNeedingChatAi({ threshold = 15, staleCutoffIso, sinceTs, limit = 3 } = {}) {
    const sql = `
        SELECT cm.user_id AS uid,
               MAX(cm.id) AS max_id,
               CAST(SUM(CASE WHEN cm.id > COALESCE(cs.last_message_id, 0) THEN 1 ELSE 0 END) AS BIGINT) AS new_msgs,
               COALESCE(cs.last_message_id, 0) AS hw,
               cs.updated_at AS last_update
        FROM chat_messages cm
        LEFT JOIN chat_ai_summaries cs
          ON cs.scope = 'user' AND cs.subject_id = cm.user_id AND cs."window" = 'rolling'
        LEFT JOIN person_chat_memory_settings ps ON ps.user_id = cm.user_id
        LEFT JOIN chat_ai_user_checks ck ON ck.user_id = cm.user_id
        WHERE ${_CHAT_AI_WHERE} AND cm.user_id IS NOT NULL AND cm.timestamp >= ?
          AND COALESCE(ps.opted_out, 0) = 0 AND cm.id > COALESCE(ps.resume_after_id, 0)
        GROUP BY cm.user_id, cs.last_message_id, cs.updated_at, ck.checked_upto_id, ck.checked_at
        HAVING SUM(CASE WHEN cm.id > COALESCE(cs.last_message_id, 0) THEN 1 ELSE 0 END) > 0
           AND ( SUM(CASE WHEN cm.id > COALESCE(cs.last_message_id, 0) THEN 1 ELSE 0 END) >= ? OR cs.last_message_id IS NULL OR cs.updated_at IS NULL OR cs.updated_at < ? )
           -- Read up to their last line and found nothing the profile may use: not again until a newer line or a day later.
           AND ( ck.checked_upto_id IS NULL OR MAX(cm.id) > ck.checked_upto_id OR ck.checked_at < ? )
        ORDER BY (cs.updated_at IS NULL) DESC, new_msgs DESC
        LIMIT ?`;
    return await all(sql, [sinceTs, threshold, staleCutoffIso, staleCutoffIso, Math.max(1, limit)]);
}

// The profile job read this chatter up to uptoId and found nothing it may use (server/ai/chat-ai.js): getUsersNeedingChatAi
// leaves them out until a newer line or a day later. The line never moves back. Only while they still have a line up to it:
// an account deleted after the pass picked them (the deletion takes their lines, then this table) leaves no row behind. The
// line is locked (FOR KEY SHARE), so a deletion in flight is waited for and then finds nothing, or runs after and erases it.
async function markChatAiUserChecked(userId, uptoId) {
    const id = Number(userId), upto = Number(uptoId);
    if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(upto) || upto <= 0) return false;
    const r = await run(`INSERT INTO chat_ai_user_checks (user_id, checked_upto_id, checked_at)
        SELECT ?, ?, ov_now() WHERE EXISTS (SELECT 1 FROM chat_messages WHERE user_id = ? AND id <= ? LIMIT 1 FOR KEY SHARE)
        ON CONFLICT (user_id) DO UPDATE SET checked_upto_id = GREATEST(chat_ai_user_checks.checked_upto_id, excluded.checked_upto_id),
            checked_at = excluded.checked_at`, [id, upto, id, upto]);
    return !!(r && r.changes > 0);
}

// Relay messages for AI batching (mirrors getChatMessagesForAi).
// `notesFrom` (relay_users.ai_notes_from): lines said at or before a removal of the name's lines are never read again,
// nor any line taken out of the log (also one removed before migration 0119, or while the name had no relay_users row).
// afterTs: only lines after it (a relay name back from off, server/ai/relay-notes.js); a line in that same second is left out.
async function getRelayChatMessagesForAi({ platform, rawUsername, sinceTs = null, afterTs = null, notesFrom = null, limit = 300, order = 'asc' } = {}) {
    let sql = `SELECT cm.id, cm.username, cm.message, cm.message_type, cm.timestamp, cm.source_platform
               FROM chat_messages cm
               WHERE ${_CHAT_AI_WHERE} AND ${_RELAY_MATCH}`;
    const params = _relayMatchParams(platform, rawUsername);
    if (sinceTs != null) { sql += ' AND cm.timestamp >= ?'; params.push(sinceTs); }
    if (afterTs != null) { sql += ' AND cm.timestamp > ?'; params.push(afterTs); }
    if (notesFrom != null) { sql += ' AND ov_ts(cm.timestamp) > ov_ts(?)'; params.push(String(notesFrom)); }
    sql += ' AND cm.archive_removed_at IS NULL';   // a line taken out of the public log is never read for notes
    // Nor the chat copy of a log line taken out: its historical copy (migration 0100, source_ref 'c<id>'), and the copy of
    // a live line, matched by name and text, as logRelayMessage keeps it. A copy is stamped when it lands, so one that lands
    // late (after the line was taken out) would pass the cutoff above.
    sql += ` AND NOT EXISTS (SELECT 1 FROM relay_log l WHERE l.source_ref = 'c' || cm.id AND l.archive_removed_at IS NOT NULL)
             AND NOT EXISTS (SELECT 1 FROM relay_log l WHERE l.platform = ? AND l.username_key = ? AND l.message = left(cm.message, 4000)
                 AND l.archive_removed_at IS NOT NULL)`;
    params.push(_relayAliases(platform)[0], String(rawUsername).toLowerCase());
    sql += ` ORDER BY cm.id ${order === 'desc' ? 'DESC' : 'ASC'} LIMIT ?`;
    params.push(Math.max(1, Math.min(2000, limit)));
    const rows = await all(sql, params);
    return order === 'desc' ? rows.reverse() : rows;
}

// Relay users with new activity since their last AI summary (or never summarised), but not a name whose owner turned its
// AI notes off on /logs/mine (server/ai/relay-notes.js), or back from off with no line since: that name would otherwise come
// first on every tick.
async function getRelayUsersNeedingChatAi({ lookbackIso, threshold = 8, limit = 2 } = {}) {
    return await all(`
        SELECT r.id, r.platform, r.username, r.display_name, r.message_count, r.last_seen, r.ai_notes_from,
               cs.updated_at AS last_update
        FROM relay_users r
        LEFT JOIN chat_ai_summaries cs
          ON cs.scope = 'relay' AND cs."window" = 'rolling' AND cs.subject_id = r.id
        WHERE r.last_seen >= ?
          AND r.message_count >= ?
          AND NOT EXISTS (SELECT 1 FROM relay_users a WHERE a.username = r.username AND a.ai_notes_from >= r.last_seen
              AND (${relayPlatforms().sqlSpelled('a.platform')}) = (${relayPlatforms().sqlSpelled('r.platform')}))
          AND (cs.updated_at IS NULL OR cs.updated_at < r.last_seen)
          AND NOT EXISTS (SELECT 1 FROM relay_name_claims c WHERE (c.notes = 'off' OR c.notes_since >= r.last_seen) AND c.verified_at IS NOT NULL AND c.name_key = r.username
              AND c.platform = ${relayPlatforms().sqlSpelled('r.platform')})
        ORDER BY (cs.updated_at IS NULL) DESC, r.last_seen DESC
        LIMIT ?`, [lookbackIso, threshold, Math.max(1, limit)]);
}

// Anon messages for AI batching (mirrors getChatMessagesForAi / getRelayChatMessagesForAi).
async function getAnonChatMessagesForAi({ anonId, sinceTs = null, limit = 300, order = 'asc' } = {}) {
    let sql = `SELECT cm.id, cm.username, cm.message, cm.message_type, cm.timestamp
               FROM chat_messages cm
               WHERE ${_CHAT_AI_WHERE} AND cm.user_id IS NULL AND cm.anon_id = ?`;
    const params = [String(anonId)];
    if (sinceTs != null) { sql += ' AND cm.timestamp >= ?'; params.push(sinceTs); }
    sql += ` ORDER BY cm.id ${order === 'desc' ? 'DESC' : 'ASC'} LIMIT ?`;
    params.push(Math.max(1, Math.min(2000, limit)));
    const rows = await all(sql, params);
    return order === 'desc' ? rows.reverse() : rows;
}

// Anons with enough new chat activity (or a stale summary) to warrant an AI refresh.
async function getAnonsNeedingChatAi({ threshold = 12, staleCutoffIso, sinceTs, limit = 2 } = {}) {
    const sql = `
        SELECT cm.anon_id AS anon_id,
               MAX(cm.id) AS max_id,
               CAST(SUM(CASE WHEN cm.id > COALESCE(cs.last_message_id, 0) THEN 1 ELSE 0 END) AS BIGINT) AS new_msgs
        FROM chat_messages cm
        LEFT JOIN chat_ai_summaries cs
          ON cs.scope = 'anon' AND cs."window" = 'rolling'
         AND cs.subject_id = CASE WHEN cm.anon_id ~ '^anon[0-9]{1,15}$' THEN CAST(SUBSTR(cm.anon_id, 5) AS BIGINT) END
        WHERE ${_CHAT_AI_WHERE} AND cm.user_id IS NULL AND cm.anon_id IS NOT NULL
          AND cm.anon_id ILIKE 'anon%' AND cm.timestamp >= ?
        GROUP BY cm.anon_id, cs.last_message_id, cs.updated_at
        HAVING SUM(CASE WHEN cm.id > COALESCE(cs.last_message_id, 0) THEN 1 ELSE 0 END) > 0
           AND ( SUM(CASE WHEN cm.id > COALESCE(cs.last_message_id, 0) THEN 1 ELSE 0 END) >= ? OR cs.last_message_id IS NULL OR cs.updated_at IS NULL OR cs.updated_at < ? )
        ORDER BY (cs.updated_at IS NULL) DESC, new_msgs DESC
        LIMIT ?`;
    return await all(sql, [sinceTs, threshold, staleCutoffIso, Math.max(1, limit)]);
}

// ── Meta ─────────────────────────────────────────────────────
async function getMeta(key) { return (await get('SELECT value FROM chat_meta WHERE key = ?', [key]))?.value ?? null; }
async function setMeta(key, value) { return await run('INSERT INTO chat_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, value == null ? null : String(value)]); }

module.exports = {
    CHAT_TABLES,
    moderationRow,
    chatMessageRow,
    openDb,
    getDb,
    initDb,
    setDb,
    close,
    run,
    get,
    all,
    transaction,
    tx: transaction,
    subjectFor,
    getMeta,
    setMeta,
    // chat messages
    saveChatMessage,
    searchChatMessages,
    getUserChatHistory,
    getChatReplay,
    getChatMessageById,
    mergeChatMessageMetadata,
    keepTranslation,
    withoutTranslation,
    deleteChatMessage,
    // For the boot catch-up of lines an older release deleted (server/ai/forget-words.js catchUpDeleted), in its transaction.
    forgetDeletedLines: _forgetDeleted,
    // For the move of a retired platform's lines (server/db/frozen-rs.js), in its transaction.
    announceDeletedLines: _announceDeleted,
    holdLines,
    releaseHeldLine,
    heldSql,
    isHeldRow,
    deleteUserChatMessages,
    deleteAnonChatMessages,
    deleteRelayUserMessages,
    deleteExpiredChatMessages,
    deleteChatMessagesByTimeRange,
    countChatMessagesByTimeRange,
    getChatLogs,
    getRecentChatActivity,
    renameUserChatMessages,
    // relay + anon chatters
    recordRelayUser,
    logRelayMessage,
    getRelayUser,
    forgetRelayNotes,
    getRelayNotesCutoff,
    upsertRelayChatAiSummary,
    getRelayUserChatHistory,
    hideRelayUser,
    isRelayUserHidden,
    unhideRelayUser,
    unhideRelayUserByIdentity,
    anonSubjectId,
    getAnonMeta,
    getAnonChatHistory,
    // first chats, moderation, IP approval queue
    isFirstChatInChannel,
    recordFirstChat,
    logModerationAction,
    holdMessageForApproval,
    reviewPendingIpMessage,
    approveAllFromIp,
    denyAllFromIp,
    // TTS overrides + channel sounds
    getTtsVoiceOverride,
    setTtsVoiceOverride,
    deleteTtsVoiceOverride,
    createChannelSound,
    setChannelSoundEmote,
    getChannelSounds,
    getChannelSoundByCommand,
    getChannelSoundById,
    countChannelSounds,
    countChannelSoundsByUploader,
    deleteChannelSound,
    renameChannelSoundCommand,
    updateChannelSoundEmoteRefs,
    // the six staged tables: reads for the public APIs and Live's internal read API (T3)
    isChannelModerator,
    getChannelModerationSettingsRow,
    getChannelModerators,
    getChannelModeratorIds,
    getChannelsByModerator,
    getGlobalEmotes,
    getChannelEmotes,
    countChannelEmotes,
    getChannelEmoteByCode,
    getEmoteById,
    getEmotesByUser,
    getModerationActions,
    searchChannelChatMessages,
    // The six tables Chat owns (C-04 done): moderators, settings, emotes, tags, chat AI
    addChannelModerator,
    removeChannelModerator,
    upsertChannelModerationSettings,
    setChannelAlertSound,
    createEmote,
    updateEmote,
    deleteEmote,
    setEmoteMedia,
    grantUserTag,
    revokeUserTag,
    upsertChatAiSummary,
    addChatTimelineEvents,
    // chat AI (Live's server/ai/chat-ai.js, moved): the job's selection/read helpers and the routes' reads
    getChatAiSummary,
    getChatAiSummaries,
    deleteChatAiSubjectMemory,
    getChatTimelineEvents,
    getPublicGlobalTimelineSources,
    getUnrecordedGlobalNotices,
    publicGlobalTimelineSource,
    globalTimelineChannel,
    recordStreamEvent,
    getStreamEvents,
    getStreamEventsByBroadcast,
    getMaxChatMessageId,
    countChatMessagesSince,
    getChatMessagesForAi,
    getNthRecentChatTs,
    getRoomMessagesForAi,
    getRoomsNeedingInsight,
    getChannelMessagesForAi,
    getChannelsNeedingInsight,
    channelInsightQuery,
    getUsersNeedingChatAi,
    markChatAiUserChecked,
    getRelayChatMessagesForAi,
    getRelayUsersNeedingChatAi,
    getAnonChatMessagesForAi,
    getAnonsNeedingChatAi,
};
