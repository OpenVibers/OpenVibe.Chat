'use strict';
/**
 * RobotStreamer support is removed: its rows leave the tables Chat serves from for the frozen copies migration 0178 made
 * (schema frozen_rs, which nothing reads). Nothing is deleted: each batch is one statement per table that takes the rows
 * out and inserts them there, in one transaction, so a batch moves whole or not at all and a second run finds nothing
 * left to move. It runs in the background after the start, a batch per transaction, never at the start itself.
 *
 *  - Chat lines of the platform (their source platform, or Live's label on a line with no account) go with their link
 *    cards, files, send receipts and the timeline moments made from them. A reply or a quote of a moved line stands
 *    without it (chat_messages.reply_to_id is ON DELETE SET NULL). The AI forgets their words first, as it forgets a line
 *    taken out of the log (forget-words.js lines()), and Events is told they are gone (chat.message.deleted), as for a delete.
 *  - Log lines of the platform go the same way, the AI forgetting them first.
 *  - Its names (relay_users) go with their AI notes and moments; so do its hidden names, name and room claims, log
 *    switches, help notices and first-line welcomes.
 * Chat lines are read by id windows from a cursor (chat_meta), as the table has no index on where a line came from; the
 * cursor stays a minute behind the newest line, so a line still being written is never passed over. Every other table is
 * read by what it is keyed on. The job keeps going after it is done, so a line an older Live still sends is moved too.
 */
const forgetWords = require('../ai/forget-words');

const NAMES = ['rs', 'robotstreamer'];
const BATCH = 200;
const WINDOW = 20_000;          // chat line ids read per step
const SETTLE_MS = 60_000;       // the cursor stays this far behind the newest line
const CURSOR = 'frozen_rs.chat_after';

const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
// Live's label in front of a name with no account and no source: "[RS] Walker", "[RS]Walker" or "rs:Walker", the forms the
// relay's identity read (server/chat/relay-visibility.js identity()) took for the platform before its support was removed.
// A line that names its source is that platform's, whatever its name starts with.
const WS = ' \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
const LABEL = /^\s*(?:\[(?:rs|robotstreamer)\]|(?:rs|robotstreamer):)/i;
const LABEL_SQL = `'^[${WS}]*(\\[(rs|robotstreamer)\\]|(rs|robotstreamer):)'`;
/** SQL: a chat line of the platform (`alias`, a chat_messages row): its source, or Live's label on a line with no account.
 *  The mover takes these (chatStep), and until it has, no read shows one: the public log (server/archive/chat-eligibility.js),
 *  Live's reads (server/chat/internal-reads.js), and the live chat and its history (server/chat/relay-visibility.js, gone()). */
const lineSql = (alias = '') => {
    const a = alias ? `${alias}.` : '';
    return `(lower(btrim(COALESCE(${a}source_platform, ''))) IN ('rs', 'robotstreamer')
    OR (${a}user_id IS NULL AND btrim(COALESCE(${a}source_platform, '')) = '' AND COALESCE(${a}username, '') ~* ${LABEL_SQL}))`;
};
const LINE = lineSql();
/** A line an older Live still sends from the platform (its source, or Live's label on a line with no account), as LINE
 *  picks it: the ingress takes it and drops it, without an error (server/chat/internal-ingress.js). */
function gone(platform, username = '', userId = null) {
    const source = String(platform || '').trim().toLowerCase();
    if (NAMES.includes(source)) return true;
    return !source && userId == null && LABEL.test(String(username || ''));
}
const PLATFORM = (col) => `lower(btrim(COALESCE(${col}, ''))) IN ('rs', 'robotstreamer')`;
// What hangs on a name or a place rather than on a line: small tables, read whole a batch at a time.
const KEYED = [
    ['hidden_relay_users', PLATFORM('platform')],
    ['relay_name_claims', PLATFORM('platform')],
    ['relay_room_claims', PLATFORM('platform')],
    ['archive_name_offs', PLATFORM('platform')],
    ['archive_room_offs', PLATFORM('platform')],
    ['chat_help_notices', PLATFORM('writer_platform')],
    ['stream_first_chats', `chatter_key ~* '^ext:[${WS}]*\\[(rs|robotstreamer)\\]'`],
];

// One mover at a time, whichever process: the cursor is read and moved on under it.
const one = (database) => database.get("SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext('ov-frozen-rs'))) l");

// The columns a table and its frozen copy both have, named: the copy was made once (0178), and a column the table got
// since (relay_log.paid, 0185) would otherwise stop every move. Read once per table and process.
const shared = new Map();
async function columnsOf(database, table) {
    if (!shared.has(table)) {
        const rows = await database.all(`SELECT f.column_name AS name FROM information_schema.columns f JOIN information_schema.columns p
            ON p.table_schema = 'public' AND p.table_name = f.table_name AND p.column_name = f.column_name
            WHERE f.table_schema = 'frozen_rs' AND f.table_name = ? ORDER BY f.ordinal_position`, [table]);
        if (!rows.length) throw new Error(`frozen_rs.${table} has no column of public.${table}`);
        shared.set(table, rows.map((c) => `"${c.name}"`).join(', '));
    }
    return shared.get(table);
}

/** Moves the rows of `table` that `where` picks into its frozen copy. → how many. */
async function freeze(database, table, where, params = []) {
    const columns = await columnsOf(database, table);
    const r = await database.get(`WITH moved AS (DELETE FROM public.${table} WHERE ${where} RETURNING *),
        kept AS (INSERT INTO frozen_rs.${table} (${columns}) SELECT ${columns} FROM moved RETURNING 1) SELECT COUNT(*) AS n FROM kept`, params);
    return Number(r && r.n) || 0;
}

// A moved line's own address answers "gone" from now on (migration 0179): only its ref is kept.
const goneRefs = (database, prefix, ids) => database.run(`INSERT INTO archive_gone_refs (ref)
    SELECT CAST(? AS text) || i FROM unnest(CAST(? AS bigint[])) i ON CONFLICT DO NOTHING`, [prefix, ids]);

// The moments made from the lines go first, whole: forgetting the words would take them out.
async function chatLines(database, ids, unread) {
    await freeze(database, 'chat_timeline_events', "scope <> 'room' AND message_id = ANY(?)", [ids]);
    if (unread.length) await forgetWords.lines(database, { chat: unread });
    await freeze(database, 'link_previews', "message_scope = 'chat' AND message_id = ANY(?)", [ids]);
    await freeze(database, 'global_message_attachments', 'message_id = ANY(?)', [ids]);
    await freeze(database, 'channel_send_receipts', 'message_id = ANY(?)', [ids]);
    const n = await freeze(database, 'chat_messages', 'id = ANY(?)', [ids]);
    await goneRefs(database, 'c', ids);
    await database.announceDeletedLines(ids);
    return n;
}

/** One chat id window from the cursor. → { moved, more } */
async function chatStep(database, { batch = BATCH, window = WINDOW, now = Date.now() } = {}) {
    return database.transaction(async () => {
        await one(database);
        const after = Number(await database.getMeta(CURSOR)) || 0;
        const top = await database.get('SELECT id FROM chat_messages WHERE timestamp <= ? ORDER BY id DESC LIMIT 1', [sqlTime(now - SETTLE_MS)]);
        const end = Math.min(after + window, Number(top ? top.id : 0));
        if (end <= after) return { moved: 0, more: false };
        const rows = await database.all(`SELECT id, ai_forgotten_at FROM chat_messages WHERE id > ? AND id <= ? AND ${LINE}
            ORDER BY id LIMIT ? FOR UPDATE`, [after, end, batch]);
        const ids = rows.map((r) => Number(r.id));
        const unread = rows.filter((r) => r.ai_forgotten_at == null).map((r) => Number(r.id));
        const moved = ids.length ? await chatLines(database, ids, unread) : 0;
        const next = ids.length === batch ? ids[ids.length - 1] : end;
        await database.setMeta(CURSOR, next);
        return { moved, more: next < Number(top.id) };
    });
}

/** One batch of log lines, then of names, then of each keyed table. → { moved, more } */
async function keyedStep(database, { batch = BATCH } = {}) {
    return database.transaction(async () => {
        await one(database);
        const lines = await database.all('SELECT id, ai_forgotten_at FROM relay_log WHERE platform = ANY(?) ORDER BY id LIMIT ? FOR UPDATE', [NAMES, batch]);
        if (lines.length) {
            const unread = lines.filter((r) => r.ai_forgotten_at == null).map((r) => Number(r.id));
            if (unread.length) await forgetWords.lines(database, { relay: unread });
            const ids = lines.map((r) => Number(r.id));
            const moved = await freeze(database, 'relay_log', 'id = ANY(?)', [ids]);
            await goneRefs(database, 'l', ids);
            return { moved, more: true };
        }
        const names = (await database.all('SELECT id FROM relay_users WHERE platform = ANY(?) ORDER BY id LIMIT ? FOR UPDATE', [NAMES, batch])).map((r) => Number(r.id));
        if (names.length) {
            await freeze(database, 'chat_ai_summaries', "scope = 'relay' AND subject_id = ANY(?)", [names]);
            await freeze(database, 'chat_timeline_events', "scope = 'relay' AND subject_id = ANY(?)", [names]);
            return { moved: await freeze(database, 'relay_users', 'id = ANY(?)', [names]), more: true };
        }
        for (const [table, where] of KEYED) {
            const n = await freeze(database, table, `ctid = ANY(ARRAY(SELECT ctid FROM public.${table} WHERE ${where} LIMIT ${Number(batch)}))`);
            if (n) return { moved: n, more: true };
        }
        return { moved: 0, more: false };
    });
}

/** Batches until nothing is left to move or the time is up. → how many rows it moved. */
async function run(database, { budgetMs = 20_000, batch = BATCH, window = WINDOW, now = () => Date.now() } = {}) {
    const until = Date.now() + budgetMs;
    let n = 0, keyed = true, chat = true;
    while ((keyed || chat) && Date.now() < until) {
        if (keyed) { const r = await keyedStep(database, { batch }); n += r.moved; keyed = r.more; }
        if (chat) { const r = await chatStep(database, { batch, window, now: now() }); n += r.moved; chat = r.more; }
    }
    return n;
}

let timer = null, busy = false;
function start(database, { intervalMs = 60_000, log = console } = {}) {
    if (timer || require('../config').nodeEnv === 'test') return;
    const due = async () => {
        if (busy) return;
        busy = true;
        try { const n = await run(database); if (n) log.log(`[FrozenRows] moved ${n} row(s)`); }
        catch (e) { log.warn('[FrozenRows] a move failed, the next one tries again:', e.message); }
        finally { busy = false; }
    };
    timer = setInterval(due, intervalMs);
    if (timer.unref) timer.unref();
}
function stop() { if (timer) clearInterval(timer); timer = null; }

module.exports = { run, chatStep, keyedStep, start, stop, gone, lineSql, NAMES, BATCH, WINDOW };
