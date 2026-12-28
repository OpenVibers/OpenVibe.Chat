'use strict';
/**
 * The files of a deleted message go from Media, also when Media cannot be reached at that moment. The delete writes
 * each file here in its own transaction (owe()); then Media is asked (settle()), and a file Media did not confirm gone
 * stays here and is asked again by the loop (retry()), later each time, until Media answers that it is gone (a 404
 * counts: nothing is left to delete). Before this a failed ask was only logged, the message was gone, and the file
 * stayed in Media for its whole kept window with nothing left to ask for it again.
 *
 * Table: media_attachment_deletes (migration 0157). Used by direct messages (server/chat/dm.js deleteMessage) and room
 * messages (server/rooms/rooms.js deleteMessage).
 */
const db = require('../db/database');
const config = require('../config');
const media = require('./attachments');

const GIVE_UP_DAYS = 31;
const MAX_DELAY_MS = 6 * 60 * 60 * 1000;
const delayMs = (tries) => Math.min(MAX_DELAY_MS, 60_000 * 2 ** Math.min(20, Math.max(0, tries)));
let timer = null;

/** Write the files owed to Media; call it inside the delete's own transaction. rows: [{ attachment_id, owner_subject }] */
async function owe(rows) {
    for (const r of rows || []) {
        if (!r || !media.ATTACHMENT_ID.test(String(r.attachment_id || '')) || !r.owner_subject) continue;
        await db.run(`INSERT INTO media_attachment_deletes (attachment_id, owner_subject) VALUES (?, ?)
            ON CONFLICT (attachment_id) DO UPDATE SET next_at = now()`, [String(r.attachment_id), String(r.owner_subject)]);
    }
}

/** Ask Media for one owed file: gone → its row goes; anything else → asked again later. Returns whether it is gone. */
async function askOne(row) {
    let gone = false;
    try { gone = await media.deleteAttachment(row.attachment_id, row.owner_subject); }
    catch (err) { console.warn(`[Chat] could not remove the attachment ${row.attachment_id} (asked again later): ${err.message}`); }
    if (gone) {
        await db.run('DELETE FROM media_attachment_deletes WHERE attachment_id = ?', [row.attachment_id]);
        return true;
    }
    await db.run(`UPDATE media_attachment_deletes SET tries = tries + 1, next_at = now() + (?::double precision * interval '1 millisecond')
        WHERE attachment_id = ?`, [delayMs(Number(row.tries) || 0), row.attachment_id]);
    return false;
}

/** Ask Media now for the files a delete just owed (after its transaction committed). A failure is kept for retry(). */
async function settle(rows) {
    for (const r of rows || []) {
        const row = await db.get('SELECT * FROM media_attachment_deletes WHERE attachment_id = ?', [String(r.attachment_id || '')]);
        if (row) await askOne(row);
    }
}

/** The loop's turn: the owed files that are due, asked again. Returns how many are gone now. */
async function retry({ limit = 50 } = {}) {
    // Media keeps a kept file 30 days at most and then drops it itself: a row older than that has nothing left to ask.
    await db.run(`DELETE FROM media_attachment_deletes WHERE created_at < now() - interval '${GIVE_UP_DAYS} days'`);
    const due = await db.all('SELECT * FROM media_attachment_deletes WHERE next_at <= now() ORDER BY next_at LIMIT ?', [Math.max(1, Number(limit) || 50)]);
    let gone = 0;
    for (const row of due) if (await askOne(row)) gone += 1;
    return gone;
}

/** The server's loop (server/index.js); off in tests, which call retry() themselves. */
function start({ intervalMs = 60_000, log = console } = {}) {
    if (timer || config.nodeEnv === 'test') return;
    timer = setInterval(() => { retry().catch((err) => log.warn?.('[Chat] attachment delete retry failed:', err && err.message)); }, Math.max(10_000, intervalMs));
    if (timer.unref) timer.unref();
}
function stop() { if (timer) clearInterval(timer); timer = null; }

module.exports = { owe, settle, retry, start, stop, delayMs };
