'use strict';
/**
 * A person's AI notes (chat_ai_summaries, scopes 'user', 'relay' and 'anon': the rolling profile the name card, the
 * channel timeline, the relay and anon cards and /logs/mine's notes section read) merge what the AI read of every channel
 * the person wrote in. When a streamer takes their own OpenVibe.Live channel out of the public log (/logs/mine), a note
 * made before that press may hold what the AI learned there:
 *  - read(): such a note is none, for everybody (the person, the channel's owner and staff too) and for the job, which
 *    then starts again from the lines it may still read instead of merging the old note in;
 *  - mayWrite(): the job's write asks again in its own transaction (a line it read now out, the note it began from
 *    changed or out now: nothing is written); the press waits for writes in flight (lockPress), so none lands after it;
 *  - forgetOut(): in the background, a page of notes at a time, each such note is deleted under its writer's lock, and
 *    the job's next pass makes it again from the lines that are left.
 * The press itself only adds its archive_room_offs row: that is the mark, however many people wrote in the channel.
 * Back in, no note is hidden any more and the AI reads the channel's lines again (chat-eligibility.js liveChannelOn).
 */
const db = require('../db/database');
const forgetWords = require('./forget-words');
const { liveChannelOn, OWN_CHANNELS } = require('../archive/chat-eligibility');

const SCOPES = ['user', 'relay', 'anon'];
// The lines `pm` that are the note's own person's (the note is row `s`), as the job reads them (database.js
// getChatMessagesForAi by user_id, getAnonChatMessagesForAi, getRelayChatMessagesForAi's "[Label] name").
const PERSON = {
    user: (s) => `pm.user_id = ${s}.subject_id`,
    anon: (s) => `pm.user_id IS NULL AND lower(pm.anon_id) = 'anon' || ${s}.subject_id::text`,
    relay: (s) => `pm.user_id IS NULL AND pm.source_platform IS NOT NULL AND EXISTS (SELECT 1 FROM relay_users ru WHERE ru.id = ${s}.subject_id
        AND lower(pm.source_platform) = ru.platform AND lower(btrim(regexp_replace(pm.username, '^\\s*\\[[A-Za-z]+\\]\\s*', ''))) = ru.username)`,
};
// Made before a channel (ctx_channels oc) the person wrote in went out, from a time the person had said a line there.
// A line of the channel: of its own room or of one of its streams (database.js searchChannelChatMessages).
const madeBeforeOut = (scope, s) => `EXISTS (SELECT 1 FROM archive_room_offs nf JOIN ctx_channels oc ON nf.channel = oc.id::text
    WHERE nf.platform = '${OWN_CHANNELS}' AND nf.on_at IS NULL AND ov_ts(${s}.updated_at) <= ov_ts(nf.off_at)
    AND EXISTS (SELECT 1 FROM chat_messages pm WHERE ${PERSON[scope](s)} AND pm.is_global = 0
        AND (pm.channel_user_id = oc.user_id OR pm.stream_id IN (SELECT st.id FROM ctx_streams st WHERE st.channel_id = oc.id OR st.user_id = oc.user_id))
        AND ov_ts(pm.timestamp) <= ov_ts(${s}.updated_at)))`;

/**
 * The note as stored (raw) and as it may be read and built on (prior: null when made before such a press). One question for
 * both: asked apart, forgetOut() could delete the note in between, and the copy already in hand passed for a clean one.
 */
async function read(scope, subjectId) {
    const row = await db.get(`SELECT s.*, ${madeBeforeOut(scope, 's')} AS made_before_out FROM chat_ai_summaries s
        WHERE s.scope = ? AND s.subject_id = ? AND s."window" = 'rolling'`, [scope, subjectId]);
    if (!row) return { raw: null, prior: null };
    const { made_before_out: out, ...raw } = row;
    return { raw, prior: out ? null : raw };
}
const shown = async (scope, subjectId) => (await read(scope, subjectId)).prior;

// One key for every note write (shared, they never wait on each other) and the press (exclusive): a write the job began
// before the press either commits before it (its note then counts as made before it) or sees the channel out.
const lockKey = "hashtext('ov-ai-notes:live-channel-out')";
const lockPress = (database) => database.get(`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(${lockKey})) l`);

/**
 * In the job's write transaction, under the note's own lock: false when a line it read is of a channel out now, or the
 * note changed since `began` (read() before the job read its lines: deleted by forgetOut, or out now while the job built
 * on it). A note the job left aside as made before the press (prior null) it may write over.
 */
async function mayWrite(scope, subjectId, began, rows) {
    await db.get(`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock_shared(${lockKey})) l`);
    const ids = (rows || []).map((r) => Number(r.id)).filter(Number.isSafeInteger);
    if (ids.length && await db.get(`SELECT 1 AS out FROM chat_messages cm WHERE cm.id = ANY(?) AND NOT ${liveChannelOn('cm')} LIMIT 1`, [ids])) return false;
    const now = await read(scope, subjectId);
    const same = (a, b) => (!a && !b) || (!!a && !!b && a.updated_at === b.updated_at && a.memory_json === b.memory_json);
    return same(now.raw, began.raw) && !(began.prior && !now.prior);
}

// Walks the notes by id, a page per step; a walk is owed again when a channel goes out (or after a restart).
// A note whose delete failed is owed still: the walk starts over after its last page, so one stubborn note holds up no other.
const walk = { after: 0, owed: '', failed: 0 };

/** Deletes up to a page of notes made before a press, each in its own transaction under its writer's lock. → how many. */
async function forgetOut({ page = 200 } = {}) {
    const open = await db.all(`SELECT id FROM archive_room_offs WHERE platform = '${OWN_CHANNELS}' AND on_at IS NULL ORDER BY id`);
    const owed = open.map((r) => r.id).join(',');
    if (!owed) { walk.after = 0; walk.owed = ''; return 0; }
    if (walk.owed === `${owed}:done`) return 0;
    if (walk.owed !== owed) { walk.after = 0; walk.owed = owed; walk.failed = 0; }
    const rows = await db.all(`SELECT s.id, s.scope, s.subject_id, ${SCOPES.map((sc) => `(s.scope = '${sc}' AND ${madeBeforeOut(sc, 's')})`).join(' OR ')} AS out
        FROM (SELECT * FROM chat_ai_summaries WHERE id > ? AND scope IN ('user', 'relay', 'anon') AND "window" = 'rolling' ORDER BY id LIMIT ?) s ORDER BY s.id`,
    [walk.after, page]);
    if (!rows.length) {
        if (!walk.failed) { walk.owed = `${owed}:done`; return 0; }
        walk.after = 0; walk.failed = 0;
        return forgetOut({ page });
    }
    walk.after = Number(rows[rows.length - 1].id);
    let n = 0;
    for (const r of rows.filter((x) => x.out)) {
        try { n += await forgetOne(r.scope, Number(r.subject_id)) ? 1 : 0; } catch (err) { walk.failed++; console.error('[ChatAI] forgetting a note failed, asked again later:', err.code || err.name); }
    }
    return n;
}

async function forgetOne(scope, subjectId) {
    return db.transaction(async () => {
        if (scope === 'user') await require('./person-memory').lockNotes(subjectId);
        else if (scope === 'anon') await forgetWords.lock(db, 'anon', subjectId);
        else await db.get('SELECT id FROM relay_users WHERE id = ? FOR UPDATE', [subjectId]);   // the row its write locks
        const { raw, prior } = await read(scope, subjectId);
        if (!raw || prior) return false;
        // A relayed name: one more forget, so a write in flight keeps nothing (upsertRelayChatAiSummary); its notes_from
        // stays, so its next notes read every line that is left.
        if (scope === 'relay') await db.run('UPDATE relay_users SET ai_notes_forgets = ai_notes_forgets + 1 WHERE id = ?', [subjectId]);
        await db.run('DELETE FROM chat_ai_summaries WHERE scope = ? AND subject_id = ? AND "window" = \'rolling\'', [scope, subjectId]);
        await db.run('DELETE FROM chat_timeline_events WHERE scope = ? AND subject_id = ?', [scope, subjectId]);
        return true;
    });
}

module.exports = { read, shown, mayWrite, lockPress, forgetOut, _walk: walk };
