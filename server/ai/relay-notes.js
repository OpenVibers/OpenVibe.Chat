'use strict';
/**
 * A proven relay name's AI notes: the relay insight (GET /api/chat/ai/relay/:platform/:username) that the chat AI writes
 * about a relayed chatter. The owner who proved the name on /logs/mine (server/archive/claims.js) picks who reads it:
 * 'public' (the default, also for every name nobody proved and every claim made before the choice existed), 'private'
 * (still made, read only by the owner) or 'off' (deleted, none made). Only a proven claim chooses: a code still waiting
 * chooses nothing. A lookup that fails throws, so a caller never takes it for public. Coming back from off stamps notes_since
 * (migration 0118): the AI reads only lines after it, and a write it began before then is deleted (server/ai/chat-ai.js).
 * Going off also takes the name's words out of the Global and channel summaries (forgetShared); a name turned off before
 * this release is done once at boot (catchUp).
 */
const db = require('../db/database');
const { platformOf, nameKeyOf, relaySender, senderSql } = require('../archive/claims');
const forgetWords = require('./forget-words');

const CHOICES = ['public', 'private', 'off'];

async function claimOf(platform, name) {
    const pf = platformOf(platform), key = nameKeyOf(name);
    if (!pf || !key) return null;
    return await db.get('SELECT id, subject_id, notes, notes_since FROM relay_name_claims WHERE platform = ? AND name_key = ? AND verified_at IS NOT NULL', [pf, key]) || null;
}

async function visibility(platform, name) {
    return (await stateOf(platform, name)).notes;
}

// The choice and when the notes last came back from off (null: never off, or a claim from before 0118). The AI worker compares
// the two it read before writing with the two after: a different notes_since means off came and went while it wrote.
async function stateOf(platform, name) {
    const claim = await claimOf(platform, name);
    return claim ? { notes: claim.notes, since: claim.notes_since || null } : { notes: 'public', since: null };
}

// The one gate for every read of the notes. The viewer is a Network subject (a signed-in person), or null for a stranger.
async function shownTo(platform, name, viewerSubject = null) {
    const claim = await claimOf(platform, name);
    if (!claim || claim.notes === 'public') return true;
    return claim.notes === 'private' && !!viewerSubject && String(viewerSubject) === claim.subject_id;
}

// The stored notes of this name: its rolling summary and its timeline, on whichever relay_users row spells the place.
async function forget(platform, name) {
    const pf = platformOf(platform), key = nameKeyOf(name);
    const rows = await db.all('SELECT id, platform FROM relay_users WHERE username = ?', [key]);
    for (const row of rows.filter((r) => platformOf(r.platform) === pf)) {
        await db.run("DELETE FROM chat_ai_summaries WHERE scope = 'relay' AND subject_id = ?", [row.id]);
        await db.run("DELETE FROM chat_timeline_events WHERE scope = 'relay' AND subject_id = ?", [row.id]);
    }
}

const SHARED_LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000;   // the Global window and the channel discovery read no further back
const SCRUB_BATCH = 500;

// What the Global and channel summaries already keep of this name's lines: its words in their overview, memory and
// timeline, taken out the way a line removed from the log is (server/ai/forget-words.js scrub), others' words left. The
// lines looked for: its relayed chat lines of the last 14 days, those inside a channel summary's own window (a quiet
// channel's window starts earlier), and every older line a timeline event still cites. Lines are not stamped: back from
// off, notes_since keeps the old ones out. Runs in setVisibility's transaction after the claim's row lock, the order the
// AI write takes them in (claims, then the summary's lock), so a write that began before waits or is scrubbed after.
async function forgetShared(pf, key) {
    const s = senderSql('cm');
    const mine = `cm.user_id IS NULL AND ((${s.platform} = ? AND ${s.key} = ?) OR ${s.unsure})`;
    const cols = 'cm.id, cm.message, cm.timestamp, cm.channel_user_id, cm.is_global, cm.source_platform, cm.username';
    const since = new Date(Date.now() - SHARED_LOOKBACK_MS).toISOString().slice(0, 19).replace('T', ' ');
    const rows = await db.all(`SELECT ${cols} FROM chat_messages cm WHERE cm.timestamp >= ? AND ${mine}
        UNION SELECT ${cols} FROM chat_ai_summaries w JOIN chat_messages cm ON cm.channel_user_id = w.subject_id AND cm.is_global = 0
            AND cm.timestamp >= w.window_start AND cm.timestamp < ?
            WHERE w.scope = 'channel' AND w.window_start < ? AND ${mine}
        UNION SELECT ${cols} FROM chat_timeline_events e JOIN chat_messages cm ON cm.id = e.message_id
            WHERE e.scope IN ('global', 'channel') AND ${mine}`, [since, pf, key, since, since, pf, key, pf, key]);
    const targets = new Map();
    const add = (k, line) => { if (!targets.has(k)) targets.set(k, []); targets.get(k).push(line); };
    for (const r of rows) {
        const who = relaySender(r.source_platform, r.username);
        if (who.platform !== pf || nameKeyOf(who.name) !== key) continue;
        const line = { id: Number(r.id), text: r.message, ts: r.timestamp };
        add('global:0', line);
        if (!Number(r.is_global) && r.channel_user_id != null) add(`channel:${Number(r.channel_user_id)}`, line);
    }
    // One order for every caller (forget-words lines() sorts the same keys), so two at once never wait on each other.
    for (const k of [...targets.keys()].sort()) {
        const [scope, sid] = k.split(':'), list = targets.get(k);
        for (let i = 0; i < list.length; i += SCRUB_BATCH) await forgetWords.scrub(db, scope, Number(sid), list.slice(i, i + SCRUB_BATCH));
    }
}

/** The owner's choice: true when saved, false when this owner does not hold the proven name (checked in the write). */
async function setVisibility(owner, platform, name, choice) {
    if (!CHOICES.includes(choice)) throw new Error('notes must be public, private or off');
    const pf = platformOf(platform), key = nameKeyOf(name);
    if (!owner || !pf || !key) return false;
    return await db.transaction(async () => {
        // Leaving off stamps the time (the old row's value is read under the row lock, so two saves at once stamp it once), in
        // ov_now() text plus microseconds: two returns in one second still differ, and a line in that second sorts before it.
        const saved = await db.get(`UPDATE relay_name_claims SET notes = ?,
                notes_since = CASE WHEN notes = 'off' AND ? <> 'off' THEN to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') ELSE notes_since END,
                shared_forgotten_since = CASE WHEN ? = 'off' THEN COALESCE(notes_since, '') ELSE shared_forgotten_since END
            WHERE platform = ? AND name_key = ? AND subject_id = ? AND verified_at IS NOT NULL
            RETURNING id`, [choice, choice, choice, pf, key, String(owner)]);
        if (!saved) return false;
        if (choice === 'off') { await forget(pf, key); await forgetShared(pf, key); }
        return true;
    });
}

// A claim whose Off was never taken out of the shared summaries (migration 0169): saved before this release, or by a release
// rolled back to, which also turns a name public and off again without marking it.
const OFF_NOT_FORGOTTEN = "notes = 'off' AND verified_at IS NOT NULL AND shared_forgotten_since IS DISTINCT FROM COALESCE(notes_since, '')";

/**
 * At boot: every name turned Off that the Global and channel summaries were never made to leave, once, a transaction each,
 * the claim read again under its row lock first (one turned back on, or Off again by setVisibility, meanwhile is left
 * alone), so the locks come in setVisibility's order. A failure is thrown; the next boot tries again. Answers how many.
 */
async function catchUp() {
    const due = await db.all(`SELECT id FROM relay_name_claims WHERE ${OFF_NOT_FORGOTTEN} ORDER BY id`);
    let done = 0;
    for (const { id } of due) {
        done += await db.transaction(async () => {
            const c = await db.get(`SELECT platform, name_key, notes_since FROM relay_name_claims WHERE id = ? AND ${OFF_NOT_FORGOTTEN} FOR UPDATE`, [Number(id)]);
            if (!c) return 0;
            await forgetShared(c.platform, c.name_key);
            await db.run('UPDATE relay_name_claims SET shared_forgotten_since = ? WHERE id = ?', [String(c.notes_since || ''), Number(id)]);
            return 1;
        });
    }
    return done;
}

const CLAIM_BATCH = 250;
const lineTime = (r) => String((r && (r.timestamp || r.created_at)) || '').replace('T', ' ').replace(/Z$/, '');

/**
 * What a shared summary (Global, a room, a Live channel; server/net/consent.js roomRows) may read of relayed lines: every row,
 * except the lines of a proven name whose notes are off and, back from off, its lines up to notes_since (also those said while
 * it was off), as the name's own notes read only after it. A line in that same second stays out. Lines from a signed-in person
 * are not relayed and pass. A lookup that fails throws. lock takes the claims FOR SHARE, so a choice saved meanwhile waits for
 * the caller's transaction to end: every proven claim of these names, also a public one never off (a filter on notes would
 * read an Off saved meanwhile as still public and lock nothing, and the write would land after setVisibility's scrub).
 */
async function sharedRows(rows, { lock = false } = {}) {
    const list = Array.isArray(rows) ? rows : [];
    const keyOf = new Map();
    for (const r of list) {
        if (!r || r.user_id != null) continue;
        const who = relaySender(r.source_platform, r.username);
        const key = who.platform && nameKeyOf(who.name);
        if (key) keyOf.set(r, [who.platform, key]);
    }
    if (!keyOf.size) return list;
    const pairs = [...new Map([...keyOf.values()].map((p) => [p.join(' '), p])).values()];
    const rule = new Map();
    for (let i = 0; i < pairs.length; i += CLAIM_BATCH) {
        const part = pairs.slice(i, i + CLAIM_BATCH);
        const found = await db.all(`SELECT platform, name_key, notes, notes_since FROM relay_name_claims
            WHERE verified_at IS NOT NULL${lock ? '' : " AND (notes = 'off' OR notes_since IS NOT NULL)"}
              AND (platform, name_key) IN (${part.map(() => '(?, ?)').join(', ')})${lock ? ' FOR SHARE' : ''}`, part.flat());
        for (const c of found) {
            const k = `${c.platform} ${c.name_key}`, was = rule.get(k) || { off: false, since: '' };
            rule.set(k, { off: was.off || c.notes === 'off', since: String(c.notes_since || '') > was.since ? String(c.notes_since) : was.since });
        }
    }
    return list.filter((r) => {
        const p = keyOf.get(r), c = p && rule.get(p.join(' '));
        return !c || (!c.off && lineTime(r) > c.since);
    });
}

module.exports = { CHOICES, visibility, stateOf, shownTo, setVisibility, forget, forgetShared, catchUp, sharedRows };
