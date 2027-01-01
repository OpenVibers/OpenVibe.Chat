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
 * picked again only for a log line that landed since, and forgets it if it was said before the press. A
 * summary write the job began before the press and saves after it writes nothing (readOut, chat-ai.js _saveSummary).
 */
const forgetWords = require('./forget-words');

const BATCH = 100;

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
        const seen = await database.all(`SELECT id, platform, username_key, ov_ts(sent_at) < ov_ts(?) AS before FROM relay_log
            WHERE platform = ? AND external_channel = ? AND id > ? ORDER BY id LIMIT ?`, [off.off_at, off.platform, off.channel, Number(off.ai_after), batch]);
        // Once done, only a line said before the press is forgotten: one said while out was never read with its log line in
        // place, and forgetting each would empty the channel summaries and the names' notes while the room chats on.
        const rows = off.ai_done_at == null ? seen : seen.filter((r) => r.before === true);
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
        const done = off.ai_done_at != null || seen.length < batch;
        await database.run('UPDATE archive_room_offs SET ai_after = ?, ai_done_at = ? WHERE id = ?',
            [seen.length ? Number(seen[seen.length - 1].id) : Number(off.ai_after), done ? (off.ai_done_at || new Date().toISOString()) : null, Number(off.id)]);
        return { id: Number(off.id), lines: rows.length, done };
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
