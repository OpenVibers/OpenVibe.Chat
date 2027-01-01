'use strict';
/**
 * A line taken out of the public log leaves the AI summaries that quote it: the global summary, the summary of the
 * channel or room it was said in, and their timeline events. Both removal paths call lines() inside their own
 * transaction (server/archive/mine.js, server/archive/removal.js), so a failure here fails the removal and nothing claims
 * to be gone when it is not. A line deleted for good is forgotten the same way, in the delete's transaction: every chat
 * delete and purge (server/db/database.js _forgetDeleted) and a room line's delete (server/rooms/rooms.js deleteMessage).
 *
 * What counts as a quote: a timeline event that names the line's message id, or any piece (a sentence of the overview
 * or memory, a timeline label or detail) that holds three of the line's words in a row of which two are telling (a
 * number, or a word of four letters or more that is not a common one: "12 Linden Road" is, "i think that" is not), holds
 * the whole of a short line of at least 12 characters, or is the line itself (also clipped, as the extractive summary
 * clips at 80 and 120) or a stretch of 12 characters or more of it. A quoting sentence is dropped whole. A line with a
 * full stop of its own ("haha lol. my pin is 8841") is looked for across sentences too, and every sentence it touches
 * goes; the room memory, which keeps such a line as two entries, is read the same way. Topic word counts are not quotes
 * and stay.
 *
 * A chat line (and every chat copy of a relayed log line) is stamped ai_forgotten_at (migration 0124): the AI job reads
 * no stamped line again (server/db/database.js _CHAT_AI_WHERE), and its write runs under the same per-summary lock and
 * drops words of a line forgotten while it was waiting on the AI (guard()). The relay log line and the room line are
 * stamped too: the job reads no chat copy of a forgotten log line (COPY_OF_LOG_LINE), also one that lands later, and a
 * room's memory entries that quote a room line are removed with it. Lines taken out before this release are forgotten
 * once at boot (catchUp()), and so are lines deleted before it (catchUpDeleted()).
 */
const WORDS = 3;
const COMMON = new Set(('that this with have what when there their they them just like about would could should really been from '
    + 'were will your yeah okay then than into over some more also only even still well here know think want going because '
    + 'very much many said says chat stream people today lmao haha').split(' '));
const telling = (run) => run.filter((w) => /\d/.test(w) || (w.length >= 4 && !COMMON.has(w))).length >= 2;
const WHOLE_MIN = 12;
const EVENT_SLACK_MS = 24 * 60 * 60 * 1000;   // an event's time is the AI's guess of when it happened: look a day earlier
const GUARD_SLACK_MS = 60 * 1000;
const SCRUB_LINES = 500;   // lines matched against one summary at a time (lines())

const norm = (s) => String(s == null ? '' : s).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const parseTs = (s) => { const t = Date.parse(String(s || '').replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(s || '')) ? '' : 'Z')); return Number.isFinite(t) ? t : 0; };
// A line's words as the AI may have read them: what it says now and every earlier version an edit kept (edit_history), so
// a line edited and then deleted or taken out leaves the summary that quoted it before the edit too.
const versions = (row) => {
    let past = row && row.edit_history;
    if (typeof past === 'string') { try { past = JSON.parse(past); } catch { past = []; } }
    const out = [row && row.message];
    if (Array.isArray(past)) for (const v of past) if (v && typeof v.message === 'string') out.push(v.message);
    return [...new Set(out.filter((x) => typeof x === 'string' && x.trim()))];
};

// Sentences end at . ! ? or a new line outside quote marks, so a quote with a full stop in it goes as one.
function sentences(s) {
    const parts = [];
    let start = 0, inQuote = false;
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (c === '“' || c === '«') inQuote = true;
        else if (c === '”' || c === '»') inQuote = false;
        else if (c === '"') inQuote = !inQuote;
        if (c === '\n' || (!inQuote && /[.!?]/.test(c) && (i + 1 === s.length || /[\s”"»]/.test(s[i + 1])))) {
            while (i + 1 < s.length && /[\s”"»]/.test(s[i + 1]) && s[i + 1] !== '\n') i++;
            parts.push(s.slice(start, i + 1)); start = i + 1; inQuote = false;
        }
    }
    if (start < s.length) parts.push(s.slice(start));
    return parts;
}

/** lines: [{ id?, text }] → { ids, quotes(piece), text(prose), timeline(array) } */
function matcher(lines) {
    const ids = new Set(), runs = new Set(), whole = new Set(), short = [];
    for (const l of lines || []) {
        if (l && l.id != null && Number.isSafeInteger(Number(l.id))) ids.add(Number(l.id));
        const n = norm(l && l.text);
        if (!n) continue;
        whole.add(n);
        const w = n.split(' ');
        for (let i = 0; i + WORDS <= w.length; i++) if (telling(w.slice(i, i + WORDS))) runs.add(w.slice(i, i + WORDS).join(' '));
        if (w.length <= WORDS && n.length >= WHOLE_MIN) short.push(n);
    }
    const all = [...whole];
    const lead = (raw) => raw.replace(/^\s*(?:[-•*]\s*)?(?:\[[\w-]{1,20}\]\s*)?(?:latest:\s*)?/i, '');
    const long = all.filter((l) => l.length >= WHOLE_MIN);
    const quotes = (piece) => {
        const n = norm(piece);
        if (!n || !all.length) return false;
        const w = n.split(' ');
        for (let i = 0; i + WORDS <= w.length; i++) if (runs.has(w.slice(i, i + WORDS).join(' '))) return true;
        const padded = ` ${n} `;
        if (short.some((s) => padded.includes(` ${s} `))) return true;
        // The piece holds the whole line ("Latest: my bank pin is 8841 lol", the extractive memory), whatever its words.
        if (long.some((l) => padded.includes(` ${l} `))) return true;
        // The piece is the line, the line's start clipped (a label "×3" for a repeated one, the extractive memory's
        // "Latest: " and its " · " list, a room memory entry as the job reads it back, "- [fact] "), a sentence of the line
        // (the room memory keeps a line with a full stop in it as two entries), or holds it in quote marks.
        const raw = String(piece);
        const units = [n, norm(raw.replace(/\s×\d+\s*$/, '')), ...lead(raw).split(' · ').map(norm)];
        for (const m of String(piece).matchAll(/[“"«]([^”"»]{1,400})[”"»]/g)) units.push(norm(m[1]));
        return units.some((u) => u && (whole.has(u) || (u.length >= WHOLE_MIN && long.some((l) => l.startsWith(u) || ` ${l} `.includes(` ${u} `)))));
    };
    // The last entry of a piece as the extractive memory writes it ("Latest: a · b"), normalised.
    const lastUnit = (raw) => norm(lead(raw).split(' · ').pop());
    const startsLine = (u) => !!u && all.some((l) => ` ${l}`.includes(` ${u}`));
    // Consecutive sentences (or room memory entries) → which of them quote a line. A line with a sentence end of its own
    // ("haha lol. my pin is 8841") is cut in two by split(): no one piece holds it, so it is also looked for across them,
    // and every piece it touches goes.
    const drop = (parts) => {
        const gone = parts.map((p) => quotes(p));
        if (parts.length > 1) {
            // A telling run, or a whole line, across the sentences' words.
            const words = [], owner = [];
            parts.forEach((p, k) => { const n = norm(lead(p)); if (n) for (const w of n.split(' ')) { words.push(w); owner.push(k); } });
            const mark = (a, b) => { for (let k = owner[a]; k <= owner[b]; k++) gone[k] = true; };
            for (let i = 0; i + WORDS <= words.length; i++) if (runs.has(words.slice(i, i + WORDS).join(' '))) mark(i, i + WORDS - 1);
            const joined = ` ${words.join(' ')} `;
            const wordAt = (pos) => joined.slice(0, pos + 1).split(' ').length - 2;   // the word that starts after the space at pos
            for (const l of [...short, ...long]) {
                const len = l.split(' ').length;
                for (let pos = joined.indexOf(` ${l} `); pos !== -1; pos = joined.indexOf(` ${l} `, pos + 1)) { const a = wordAt(pos); mark(a, a + len - 1); }
            }
            // The line, or its clipped start, as a run of whole sentences ("Latest: haha lol. my pin is 88…"): a window that
            // starts where a line starts grows a sentence at a time while it still reads as that line's start.
            for (let i = 0; i < parts.length; i++) {
                let raw = parts[i];
                for (let j = i + 1; j < parts.length && startsLine(lastUnit(raw)); j++) {
                    raw += lead(parts[j]);
                    if (quotes(raw)) { for (let k = i; k <= j; k++) gone[k] = true; break; }
                }
            }
        }
        return gone;
    };
    const text = (prose) => {
        const s = String(prose == null ? '' : prose);
        const parts = sentences(s);
        const gone = drop(parts);
        const kept = parts.filter((p, k) => !gone[k]);
        return kept.length === parts.length ? s : kept.join('').trim();
    };
    const event = (e) => !!e && ((e.message_id != null && ids.has(Number(e.message_id))) || quotes(e.label) || quotes(e.detail));
    const timeline = (arr) => (Array.isArray(arr) ? arr.filter((e) => !event(e)) : arr);
    return { ids, quotes, drop, text, event, timeline, empty: !all.length && !ids.size };
}

async function lock(database, scope, subjectId) {
    await database.get('SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(?))) l', [`ov-ai-summary:${scope}:${Number(subjectId) || 0}`]);
}

/**
 * Take the lines' words out of one summary (every window) and its timeline events. dry: change nothing and take no lock (the
 * caller holds the summary's), only answer whether the summary or its events keep anything of the lines, by the same rule.
 */
async function scrub(database, scope, subjectId, lines, { dry = false } = {}) {
    const m = matcher(lines);
    if (m.empty) return false;
    const sid = Number(subjectId) || 0;
    if (!dry) await lock(database, scope, sid);
    let found = false;
    const rows = await database.all('SELECT "window", overview, memory_json, timeline_json FROM chat_ai_summaries WHERE scope = ? AND subject_id = ?', [scope, sid]);
    for (const row of rows) {
        let tl;
        try { tl = JSON.parse(row.timeline_json || '[]'); } catch { tl = []; }
        const keptTl = m.timeline(tl);
        const next = { overview: m.text(row.overview), memory_json: m.text(row.memory_json), timeline_json: Array.isArray(tl) && keptTl.length !== tl.length ? JSON.stringify(keptTl) : row.timeline_json };
        if (next.overview === row.overview && next.memory_json === row.memory_json && next.timeline_json === row.timeline_json) continue;
        if (dry) return true;
        found = true;
        await database.run('UPDATE chat_ai_summaries SET overview = ?, memory_json = ?, timeline_json = ? WHERE scope = ? AND subject_id = ? AND "window" = ?',
            [next.overview, next.memory_json, next.timeline_json, scope, sid, row.window]);
    }
    // A room's memory entries are read back into its summary on every run (memory.forPrompt): an entry that quotes the
    // line is removed too, kept as a removed row so the job does not learn it again (memory.remember skips those).
    if (scope === 'room') {
        // The job keeps a memory with a full stop in it as one entry per sentence, in order: they are read as one text.
        const kept = await database.all('SELECT id, text FROM room_memory WHERE room_id = ? AND removed_at IS NULL ORDER BY id', [sid]);
        const flags = m.drop(kept.map((r) => `${r.text}\n`));
        const drop = kept.filter((r, k) => flags[k]).map((r) => Number(r.id));
        if (drop.length && dry) return true;
        if (drop.length) await database.run("UPDATE room_memory SET removed_at = ov_now(), removed_by = 'log-removal' WHERE id = ANY(?)", [drop]);
    }
    // A loop, not Math.min(...): a purge can hand over more lines than a call takes arguments (about 130 000).
    let earliest = Infinity;
    for (const l of lines) earliest = Math.min(earliest, parseTs(l.ts) || 0);
    if (!Number.isFinite(earliest)) earliest = 0;
    const since = sqlTime(Math.max(0, (earliest || 0) - EVENT_SLACK_MS));
    const events = await database.all('SELECT id, label, detail, message_id FROM chat_timeline_events WHERE scope = ? AND subject_id = ? AND (message_id = ANY(?) OR ts >= ?)',
        [scope, sid, [...m.ids], since]);
    const gone = events.filter(m.event).map((e) => Number(e.id));
    if (dry) return gone.length > 0;
    if (gone.length) await database.run('DELETE FROM chat_timeline_events WHERE id = ANY(?)', [gone]);
    return found || gone.length > 0;
}

/** Does this summary (every window) or its timeline still keep anything of these lines? Under the caller's lock of it. */
const keeps = (database, scope, subjectId, lines) => scrub(database, scope, subjectId, lines, { dry: true });

// A chat copy (cm) of a relay log line (l), as logRelayMessage keys the line: the platform's one spelling, the name without
// Live's one "[Label] ", the text as the log keeps it, said within a day. The job's read (server/db/database.js
// _CHAT_AI_WHERE) leaves out every copy of a forgotten line by this same rule, so a copy that lands after the removal (a
// relay retry) or after the line is put back is not read either.
const COPY_OF_LOG_LINE = `cm.user_id IS NULL
    AND l.platform = (CASE lower(btrim(COALESCE(cm.source_platform, ''))) WHEN 'robotstreamer' THEN 'rs' WHEN 'yt' THEN 'youtube'
        ELSE lower(btrim(COALESCE(cm.source_platform, ''))) END)
    AND l.username_key = lower(left(regexp_replace(regexp_replace(COALESCE(cm.username, ''), '^\\s*\\[[A-Za-z]+\\]\\s*', ''), '^\\s+|\\s+$', '', 'g'), 80))
    AND l.message = left(cm.message, 4000)
    AND abs(extract(epoch FROM ov_ts(l.sent_at) - ov_ts(cm.timestamp))) <= 86400`;

/** The chat copies of relay_log lines: the source_ref it was copied from, and the same text by the same name within a day. */
async function relayCopies(database, relayIds) {
    const out = [];
    const extra = [];
    for (const id of relayIds) {
        const rl = await database.get('SELECT id, message, sent_at, via_stream_id, source_ref FROM relay_log WHERE id = ?', [Number(id)]);
        if (!rl) continue;
        // The same rule, inside the day around the line (the chat_messages timestamp index bounds the read).
        const at = parseTs(rl.sent_at);
        const copies = await database.all(`SELECT cm.id FROM relay_log l JOIN chat_messages cm ON ${COPY_OF_LOG_LINE}
            WHERE l.id = ? AND cm.timestamp >= ? AND cm.timestamp <= ?`, [Number(rl.id), sqlTime(at - EVENT_SLACK_MS), sqlTime(at + EVENT_SLACK_MS)]);
        out.push(...copies.map((c) => Number(c.id)));
        if (/^c\d+$/.test(String(rl.source_ref || ''))) out.push(Number(String(rl.source_ref).slice(1)));
        // A line with no chat copy is still looked for in Global and in the channel it was relayed into, by its words.
        const stream = rl.via_stream_id == null ? null : await database.get('SELECT user_id FROM ctx_streams WHERE id = ?', [Number(rl.via_stream_id)]);
        extra.push({ text: rl.message, ts: rl.sent_at, channel: stream && stream.user_id != null ? Number(stream.user_id) : null });
    }
    return { ids: out, extra };
}

/**
 * Forget these lines: chat_messages ids, relay_log ids, room_messages ids. Runs in the caller's transaction. stamp: false
 * takes their words out without stamping the lines, so they may be read again once they are back (a channel put back in,
 * server/ai/forget-room.js). Answers the summaries it went through, as 'scope:subject' keys.
 */
async function lines(database, { chat = [], relay = [], room = [] } = {}, { stamp = true } = {}) {
    const targets = new Map();
    const add = (scope, sid, line) => {
        const k = `${scope}:${sid}`;
        if (!targets.has(k)) targets.set(k, { scope, sid, lines: [] });
        targets.get(k).lines.push(line);
    };
    const copies = relay.length ? await relayCopies(database, relay) : { ids: [], extra: [] };
    const chatIds = [...new Set([...chat, ...copies.ids].map(Number).filter(Number.isSafeInteger))];
    if (chatIds.length) {
        const rows = await database.all('SELECT id, message, edit_history, timestamp, channel_user_id, is_global FROM chat_messages WHERE id = ANY(?)', [chatIds]);
        if (stamp) await database.run('UPDATE chat_messages SET ai_forgotten_at = ov_now() WHERE id = ANY(?) AND ai_forgotten_at IS NULL', [chatIds]);
        for (const r of rows) {
            for (const text of versions(r)) {
                const line = { id: Number(r.id), text, ts: r.timestamp };
                add('global', 0, line);
                if (!Number(r.is_global) && r.channel_user_id != null) add('channel', Number(r.channel_user_id), line);
            }
        }
    }
    // The log line itself is stamped too: its later chat copies stay unread, also after a /logs/mine put-back.
    if (relay.length && stamp) await database.run('UPDATE relay_log SET ai_forgotten_at = ov_now() WHERE id = ANY(?) AND ai_forgotten_at IS NULL', [relay.map(Number)]);
    for (const x of copies.extra) {
        add('global', 0, x);
        if (x.channel != null) add('channel', x.channel, x);
    }
    if (room.length) {
        const rows = await database.all('SELECT id, room_id, message, edit_history, created_at FROM room_messages WHERE id = ANY(?)', [room.map(Number)]);
        if (stamp) await database.run('UPDATE room_messages SET ai_forgotten_at = ov_now() WHERE id = ANY(?) AND ai_forgotten_at IS NULL', [room.map(Number)]);
        for (const r of rows) for (const text of versions(r)) add('room', Number(r.room_id), { id: Number(r.id), text, ts: r.created_at });
    }
    // One order for every caller, so two removals at once never wait on each other's locks. A purge of a big range or of a
    // prolific writer reaches a scope with many lines: SCRUB_LINES at a time, in the same transaction and under the same lock.
    for (const k of [...targets.keys()].sort()) {
        const { scope, sid, lines: all } = targets.get(k);
        for (let i = 0; i < all.length; i += SCRUB_LINES) await scrub(database, scope, sid, all.slice(i, i + SCRUB_LINES));
    }
    return [...targets.keys()];
}

/**
 * What was taken out of one summary between the job's read of its row (before) and its write (now, under the summary's lock):
 * the sentences of the overview and memory, and the timeline moments, that it had and has not any more. A relayed name turned
 * Off is scrubbed so without stamping its lines (server/ai/relay-notes.js forgetShared), so guard() does not know them; the
 * AI was handed that memory and those labels, and the write would put their words back. Answers { text, timeline } that
 * drop what quotes them, or null when nothing was taken out.
 */
function takenOut(before, now) {
    if (!before) return null;
    const pieces = [];
    for (const f of ['overview', 'memory_json']) {
        const kept = new Set(sentences(String((now && now[f]) || '')).map(norm));
        for (const p of sentences(String(before[f] || ''))) if (norm(p) && !kept.has(norm(p))) pieces.push(p);
    }
    const tl = (row) => { try { const a = JSON.parse((row && row.timeline_json) || '[]'); return Array.isArray(a) ? a.filter(Boolean) : []; } catch { return []; } };
    const keptTl = new Set(tl(now).map((e) => JSON.stringify([e.label, e.detail])));
    // A label or detail a kept moment still holds ("During the show" on another's moment too) did not quote what was taken
    // out (the scrub drops a moment when its label or its detail quotes a line): it is not looked for, or it would take the
    // kept moment, and every echo of it, along.
    const keptPiece = new Set(tl(now).flatMap((e) => [norm(e.label), norm(e.detail)]).filter(Boolean));
    for (const e of tl(before)) {
        if (keptTl.has(JSON.stringify([e.label, e.detail]))) continue;
        for (const p of [e.label, e.detail]) if (!keptPiece.has(norm(p))) pieces.push(p);
    }
    const texts = pieces.filter((p) => norm(p));
    if (!texts.length) return null;
    // The pieces are whole sentences already: a sentence of the answer goes when it quotes one, and the next one stays (the
    // matcher's window for a line with a full stop of its own would take the sentence after a removed one as well).
    const m = matcher(texts.map((text) => ({ text })));
    const text = (prose) => {
        const s = String(prose == null ? '' : prose), parts = sentences(s), kept = parts.filter((p) => !m.quotes(p));
        return kept.length === parts.length ? s : kept.join('').trim();
    };
    return { text, timeline: m.timeline };
}

/**
 * For the AI job's write, in its transaction: takes the summary's lock, then answers a matcher over the lines it read
 * that were forgotten since, and every line forgotten since it began (the AI may echo older words from the prior memory).
 */
async function guard(database, scope, subjectId, { readIds = [], startedAt = Date.now() } = {}) {
    await lock(database, scope, subjectId);
    const ids = readIds.map(Number).filter(Number.isSafeInteger);
    const since = sqlTime(startedAt - GUARD_SLACK_MS);
    const rows = scope === 'room'
        // A room line deleted (rooms.js deleteMessage) is stamped ai_forgotten_at only; one taken out of the log, archive_removed_at.
        ? await database.all(`SELECT id, message, edit_history FROM room_messages WHERE room_id = ? AND (archive_removed_at IS NOT NULL OR ai_forgotten_at IS NOT NULL)
            AND (id = ANY(?) OR archive_removed_at >= ? OR ai_forgotten_at >= ?)`, [Number(subjectId), ids, since, since])
        : await database.all('SELECT id, message, edit_history FROM chat_messages WHERE ai_forgotten_at IS NOT NULL AND (id = ANY(?) OR ai_forgotten_at >= ?)', [ids, since]);
    // Every version: the AI may have read the line before it was edited, then deleted.
    return matcher(rows.flatMap((r) => versions(r).map((text) => ({ id: r.id, text }))));
}

/**
 * Lines taken out of the log before this release (or by a release rolled back to) were never forgotten: their words stay
 * in the summaries' memory and timelines, which the job keeps run after run. At boot every line a removal request or a
 * proven name took out (and did not put back) that carries no ai_forgotten_at is forgotten now, a batch per transaction,
 * each line read again under its row lock so one put back meanwhile is left alone. Answers how many lines it forgot.
 */
async function catchUp(database, { batch = 200 } = {}) {
    // The refs come from the two small removal tables; each line is then read by its primary key.
    const refs = await database.all(`SELECT lower(ref) AS ref FROM archive_removal_requests WHERE status = 'removed'
        UNION SELECT lower(ref) FROM archive_self_removals WHERE undone_at IS NULL`);
    const ids = { c: [], l: [], r: [] };
    for (const { ref } of refs) {
        const m = /^([crl])([0-9]{1,16})$/.exec(String(ref || ''));
        if (m && Number.isSafeInteger(Number(m[2]))) ids[m[1]].push(Number(m[2]));
    }
    const pending = async (table, list) => list.length ? (await database.all(`SELECT id FROM ${table} WHERE id = ANY(?)
        AND archive_removed_at IS NOT NULL AND ai_forgotten_at IS NULL ORDER BY id FOR UPDATE`, [list])).map((r) => Number(r.id)) : [];
    let total = 0;
    for (let i = 0; i < Math.max(ids.c.length, ids.l.length, ids.r.length); i += batch) {
        total += await database.transaction(async () => {
            const gone = {
                chat: await pending('chat_messages', ids.c.slice(i, i + batch)),
                relay: await pending('relay_log', ids.l.slice(i, i + batch)),
                room: await pending('room_messages', ids.r.slice(i, i + batch)),
            };
            const count = gone.chat.length + gone.relay.length + gone.room.length;
            if (count) await lines(database, gone);
            return count;
        });
    }
    return total;
}

/**
 * Lines deleted for good before this release (a moderator's delete, a purge, a writer's own delete, a room line's delete)
 * were never forgotten: the summaries' memory carries their words from run to run. At boot each one that still has its
 * words (the expiry sweep clears an expired line's) and no ai_forgotten_at is forgotten now, a batch per transaction, read
 * again under its row lock (migrations 0169 and 0170 keep the read small). A chat line's writer's AI notes go with it (an
 * account's, a relayed name's, an anon's), as with a delete today. Holding a line back is not a delete (deleted_at stays
 * empty) and is left alone. Answers how many lines it forgot.
 */
const DELETED_CHAT = "is_deleted = 1 AND deleted_at IS NOT NULL AND ai_forgotten_at IS NULL AND message <> ''";
const DELETED_ROOM = "is_deleted = 1 AND ai_forgotten_at IS NULL AND message <> ''";
async function catchUpDeleted(database, { batch = 200 } = {}) {
    let total = 0;
    for (const [table, where, key] of [['chat_messages', DELETED_CHAT, 'chat'], ['room_messages', DELETED_ROOM, 'room']]) {
        for (let after = 0; ;) {
            const page = (await database.all(`SELECT id FROM ${table} WHERE ${where} AND id > ? ORDER BY id LIMIT ?`, [after, batch])).map((r) => Number(r.id));
            if (!page.length) break;
            after = page[page.length - 1];
            total += await database.transaction(async () => {
                const ids = (await database.all(`SELECT id FROM ${table} WHERE id = ANY(?) AND ${where} ORDER BY id FOR UPDATE`, [page])).map((r) => Number(r.id));
                // A chat line goes as a delete now does (server/db/database.js forgetDeletedLines): its writer's AI notes too.
                if (ids.length) await (key === 'chat' ? database.forgetDeletedLines(ids) : lines(database, { [key]: ids }));
                return ids.length;
            });
        }
    }
    return total;
}

module.exports = { lines, guard, takenOut, matcher, scrub, keeps, catchUp, catchUpDeleted, lock, versions, COPY_OF_LOG_LINE };
