'use strict';
/**
 * A channel taken out of the public log (/logs/mine, server/archive/mine.js setRoom) leaves what the AI already learned
 * from its lines. New reads stop at the press (server/archive/chat-eligibility.js roomOn); this worker forgets what was
 * read before, off the request, going through the channel's relay log lines a batch per transaction:
 *  - the batch's words leave the Global and channel summaries that quote them, their memory and their timeline events,
 *    as a removed line's do (forget-words.js lines()). The lines are not stamped: put back in, the next ordinary run may
 *    read them again, and nothing old comes back;
 *  - the notes of each name that spoke there go, and the job makes them again from that name's lines that are still
 *    readable (database.js forgetRelayNotes rebuild): what the name said in other channels stays in its notes;
 *  - a channel summary that read them is emptied (overview, memory and the moments its run shows the AI) and made again
 *    by its next run from what is still readable, and
 *    Global's is asked again (its prose is made from its window only).
 * Where it got to is kept on the row (archive_room_offs.ai_after, migration 0173), so it goes on after a restart. The row
 * is taken FOR UPDATE SKIP LOCKED: two processes never do the same channel at once, and a transaction holds one batch.
 * Put back in (on_at), the row is not picked again; a second press finds the same open row. Done (ai_done_at), it is
 * picked again only for a log line that landed since, and forgets it if it was said before the press or in its second,
 * or if a summary or the notes of the name that said it read its chat copy before the log line came (a cursor past the
 * copy, or the copy still kept in a summary or its timeline: an earlier batch may have emptied the cursor). A summary or notes
 * write the job began before the press and saves after it writes nothing (readOut, chat-ai.js _saveSummary, database.js
 * upsertRelayChatAiSummary).
 */
const forgetWords = require('./forget-words');

const BATCH = 100;

// The bridge's chat copies of log line `l`, bounded to the day around the line as COPY_OF_LOG_LINE is, so the
// chat_messages timestamp index takes it.
const COPIES = `FROM chat_messages cm
    WHERE cm.timestamp >= to_char(ov_ts(l.sent_at) - interval '1 day', 'YYYY-MM-DD HH24:MI:SS')
      AND cm.timestamp <= to_char(ov_ts(l.sent_at) + interval '1 day', 'YYYY-MM-DD HH24:MI:SS')
      AND ${forgetWords.COPY_OF_LOG_LINE}`;
// The name's relay_users rows (each spelling of its platform, as database.js forgetRelayNotes takes them).
const NAME_ROWS = `SELECT ru.id FROM relay_users ru WHERE ru.username = l.username_key
    AND ru.platform IN (l.platform, CASE l.platform WHEN 'rs' THEN 'robotstreamer' WHEN 'youtube' THEN 'yt' END)`;
// A chat copy of log line `l` that a summary may have read: it reached Chat no later than the log line (in its second
// too), so it was readable until then, and the Global, its channel's summary or the notes of the name that said it have
// read up to it. The notes read the name's chat copies (chat-ai.js _refreshRelayUser, database.js getRelayChatMessagesForAi)
// and keep the newest chat id there was when they were saved.
const SUMMARISED_COPY = `EXISTS (SELECT 1 ${COPIES}
      AND ov_ts(cm.timestamp) <= ov_ts(l.logged_at)
      AND cm.id <= (SELECT COALESCE(MAX(s.last_message_id), 0) FROM chat_ai_summaries s
          WHERE (s.scope = 'global' AND s.subject_id = 0) OR (s.scope = 'channel' AND s.subject_id = cm.channel_user_id)
             OR (s.scope = 'relay' AND s.subject_id IN (${NAME_ROWS}))))`;

/**
 * Of these late log lines (a done room's), those whose chat copy a summary may have read: its cursor is past the copy, or
 * it still keeps the copy's words or a moment that names it. A save checks readOut under its
 * lock and then commits: the lock it holds (a relayed name's relay_users rows, database.js upsertRelayChatAiSummary; the
 * summary's, chat-ai.js _saveSummary) is taken here first, in the order a removal takes them (the names, then the summaries;
 * database.js _forgetDeleted, forget-words.js lines()). So a save that found no log line has committed its cursor before the
 * cursors are read, and one still to check finds the log line this batch sees, and writes nothing.
 */
async function summarised(database, late) {
    if (!late.length) return [];
    const ids = late.map((r) => Number(r.id));
    const nameRows = new Map();
    for (const k of [...new Set(late.map((r) => `${r.platform}\n${r.username_key}`))].sort()) {
        const [pf, key] = k.split('\n');
        nameRows.set(k, (await database.all(`SELECT id FROM relay_users WHERE username = ?
            AND platform IN (?, CASE CAST(? AS text) WHEN 'rs' THEN 'robotstreamer' WHEN 'youtube' THEN 'yt' END) ORDER BY id FOR UPDATE`, [key, pf, pf])).map((r) => Number(r.id)));
    }
    const channels = await database.all(`SELECT DISTINCT cm.channel_user_id AS channel FROM relay_log l JOIN LATERAL (SELECT cm.channel_user_id ${COPIES}) cm ON true
        WHERE l.id = ANY(?) AND cm.channel_user_id IS NOT NULL`, [ids]);
    const keys = ['global:0', ...channels.map((c) => `channel:${Number(c.channel)}`)].sort();
    for (const k of keys) { const [scope, sid] = k.split(':'); await forgetWords.lock(database, scope, Number(sid)); }
    const read = new Set((await database.all(`SELECT l.id FROM relay_log l WHERE l.id = ANY(?) AND ${SUMMARISED_COPY}`, [ids])).map((r) => Number(r.id)));
    // The cursors tell only what a summary read since it was last emptied: an earlier batch of this room, or of another
    // room, empties the Global and channel cursors (step), and forgetting a name's notes drops theirs. A copy read before
    // that keeps its words and its moments (Global's name the copy) in what is left, served by the timelines. So a line
    // is also read when a summary it could have reached still keeps its copy, by the rule its forgetting takes it out by
    // (forget-words.js scrub), whatever the cursors say now.
    const rest = late.filter((r) => !read.has(Number(r.id)));
    if (rest.length) {
        const copies = await database.all(`SELECT l.id AS line, cm.id, cm.message, cm.edit_history, cm.timestamp, cm.channel_user_id, cm.is_global
            FROM relay_log l JOIN LATERAL (SELECT cm.id, cm.message, cm.edit_history, cm.timestamp, cm.channel_user_id, cm.is_global ${COPIES}
                AND ov_ts(cm.timestamp) <= ov_ts(l.logged_at)) cm ON true
            WHERE l.id = ANY(?) ORDER BY l.id, cm.id`, [rest.map((r) => Number(r.id))]);
        for (const r of rest) {
            const mine = copies.filter((c) => Number(c.line) === Number(r.id));
            if (!mine.length) continue;
            const lines = mine.flatMap((c) => forgetWords.versions(c).map((text) => ({ id: Number(c.id), text, ts: c.timestamp })));
            const scopes = [['global', 0],
                ...[...new Set(mine.filter((c) => !Number(c.is_global) && c.channel_user_id != null).map((c) => Number(c.channel_user_id)))].map((c) => ['channel', c]),
                ...(nameRows.get(`${r.platform}\n${r.username_key}`) || []).map((id) => ['relay', id])];
            for (const [scope, sid] of scopes) {
                if (await forgetWords.keeps(database, scope, sid, lines)) { read.add(Number(r.id)); break; }
            }
        }
    }
    return late.filter((r) => read.has(Number(r.id)));
}

/** One batch of the oldest channel still owed. → { id, lines, done }, or null when none is owed. */
async function step(database, { batch = BATCH } = {}) {
    return database.transaction(async () => {
        // A room already done is taken again when a log line of it landed since (ai_after): the log copy and the bridge's chat
        // copy of one line come in any order, each retried by Live for minutes, so a copy the AI read before the press can
        // get its log line only after the worker went through the room.
        const off = await database.get(`SELECT ro.id, ro.platform, ro.channel, ro.ai_after, ro.off_at, ro.ai_done_at FROM archive_room_offs ro
            WHERE ro.on_at IS NULL AND (ro.ai_done_at IS NULL OR EXISTS (SELECT 1 FROM relay_log l
                WHERE l.platform = ro.platform AND l.external_channel = ro.channel AND l.id > ro.ai_after))
            ORDER BY ro.id LIMIT 1 FOR UPDATE SKIP LOCKED`);
        if (!off) return null;
        // Lines and the press are stamped to the second (ov_now, mine.js setRoom floors off_at): a line said in the press's
        // second may have been read before it, so "before" takes that second in.
        const done = off.ai_done_at != null;
        const seen = await database.all(`SELECT l.id, l.platform, l.username_key, ov_ts(l.sent_at) <= ov_ts(?) AS before
            FROM relay_log l WHERE l.platform = ? AND l.external_channel = ? AND l.id > ? ORDER BY l.id LIMIT ?`,
        [off.off_at, off.platform, off.channel, Number(off.ai_after), batch]);
        // Once done, a line said while out was never read with its log line in place, and forgetting each would empty the
        // channel summaries and the names' notes while the room chats on. So only a line said by the press's second is
        // forgotten, or one whose chat copy a summary may already have read: the copy came first, and the AI read it (the
        // save's check, readOut, finds no log line yet) before the log line made it out.
        const rows = !done ? seen : seen.filter((r) => r.before === true).concat(await summarised(database, seen.filter((r) => r.before !== true)));
        // The names' notes first, in one order, then the summaries: the order a removal takes them in (database.js _forgetDeleted).
        const names = [...new Set(rows.map((r) => `${r.platform}\n${r.username_key}`))].sort();
        for (const k of names) { const [pf, key] = k.split('\n'); await database.forgetRelayNotes(pf, key, { rebuild: true }); }
        const touched = rows.length ? await forgetWords.lines(database, { relay: rows.map((r) => Number(r.id)) }, { stamp: false }) : [];
        // Still under each summary's lock (lines() took it in this transaction). A channel's moments go too: its run hands
        // the AI the last of them (chat-ai.js recent_labels), and until a later batch reaches a line its moment still quotes
        // it, so a run begun between two batches would be shown it and could write it back.
        for (const k of touched) {
            const [scope, sid] = k.split(':');
            if (scope === 'channel') await database.run("UPDATE chat_ai_summaries SET overview = '', memory_json = '', timeline_json = '[]', last_message_id = 0 WHERE scope = 'channel' AND subject_id = ?", [Number(sid)]);
            else if (scope === 'global') await database.run("UPDATE chat_ai_summaries SET last_message_id = 0 WHERE scope = 'global' AND subject_id = 0");
        }
        const finished = done || seen.length < batch;
        await database.run('UPDATE archive_room_offs SET ai_after = ?, ai_done_at = ? WHERE id = ?',
            [seen.length ? Number(seen[seen.length - 1].id) : Number(off.ai_after), finished ? (off.ai_done_at || new Date().toISOString()) : null, Number(off.id)]);
        return { id: Number(off.id), lines: rows.length, done: finished };
    });
}

/** Batches until none is owed or the time is up. → how many lines it went through. */
async function run(database, { budgetMs = 20_000, batch = BATCH } = {}) {
    const until = Date.now() + budgetMs;
    let n = 0;
    while (Date.now() < until) {
        const r = await step(database, { batch });
        if (!r) break;
        n += r.lines;
    }
    return n;
}

/** For a summary's write, under its lock: did it read a chat copy of a line whose channel is out now? */
async function readOut(database, rows) {
    const ids = (rows || []).filter((r) => r && r.user_id == null).map((r) => Number(r.id)).filter(Number.isSafeInteger);
    if (!ids.length) return false;
    const { copyOfRoomOut } = require('../archive/chat-eligibility');
    return !!(await database.get(`SELECT 1 AS out FROM chat_messages cm WHERE cm.id = ANY(?) AND ${copyOfRoomOut('cm')} LIMIT 1`, [ids]));
}

let timer = null, busy = false;
function start(database, { intervalMs = 30_000, log = console } = {}) {
    if (timer || require('../config').nodeEnv === 'test') return;
    const due = async () => {
        if (busy) return;
        busy = true;
        try { const n = await run(database); if (n) log.log(`[ChatAI] forgot ${n} line(s) of channels taken out of the log`); }
        catch (e) { log.warn('[ChatAI] forgetting a channel taken out of the log failed:', e.message); }
        finally { busy = false; }
    };
    timer = setInterval(due, intervalMs);
    if (timer.unref) timer.unref();
}
function stop() { if (timer) clearInterval(timer); timer = null; }

module.exports = { step, run, readOut, start, stop, BATCH };
