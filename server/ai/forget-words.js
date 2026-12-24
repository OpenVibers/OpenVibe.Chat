'use strict';
/**
 * A line taken out of the public log leaves the AI summaries that quote it: the global summary, the summary of the
 * channel or room it was said in, and their timeline events. Both removal paths call lines() inside their own
 * transaction (server/archive/mine.js, server/archive/removal.js), so a failure here fails the removal and nothing claims
 * to be gone when it is not.
 *
 * What counts as a quote: a timeline event that names the line's message id, or any piece (a sentence of the overview
 * or memory, a timeline label or detail) that holds three of the line's words in a row of which two are telling (a
 * number, or a word of four letters or more that is not a common one: "12 Linden Road" is, "i think that" is not), holds
 * the whole of a short line of at least 12 characters, or is the line itself (also clipped, as the extractive summary
 * clips at 80 and 120). A quoting sentence is dropped whole. Topic word counts are not quotes and stay.
 *
 * A chat line (and every chat copy of a relayed log line) is stamped ai_forgotten_at (migration 0124): the AI job reads
 * no stamped line again (server/db/database.js _CHAT_AI_WHERE), and its write runs under the same per-summary lock and
 * drops words of a line forgotten while it was waiting on the AI (guard()).
 */
const WORDS = 3;
const COMMON = new Set(('that this with have what when there their they them just like about would could should really been from '
    + 'were will your yeah okay then than into over some more also only even still well here know think want going because '
    + 'very much many said says chat stream people today lmao haha').split(' '));
const telling = (run) => run.filter((w) => /\d/.test(w) || (w.length >= 4 && !COMMON.has(w))).length >= 2;
const WHOLE_MIN = 12;
const EVENT_SLACK_MS = 24 * 60 * 60 * 1000;   // an event's time is the AI's guess of when it happened: look a day earlier
const GUARD_SLACK_MS = 60 * 1000;

const norm = (s) => String(s == null ? '' : s).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const parseTs = (s) => { const t = Date.parse(String(s || '').replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(s || '')) ? '' : 'Z')); return Number.isFinite(t) ? t : 0; };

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
    const quotes = (piece) => {
        const n = norm(piece);
        if (!n || !all.length) return false;
        const w = n.split(' ');
        for (let i = 0; i + WORDS <= w.length; i++) if (runs.has(w.slice(i, i + WORDS).join(' '))) return true;
        const padded = ` ${n} `;
        if (short.some((s) => padded.includes(` ${s} `))) return true;
        // The piece is the line, or the line's start clipped (a label "×3" for a repeated one), or holds it in quote marks.
        const units = [n, norm(String(piece).replace(/\s×\d+\s*$/, ''))];
        for (const m of String(piece).matchAll(/[“"«]([^”"»]{1,400})[”"»]/g)) units.push(norm(m[1]));
        return units.some((u) => u && (whole.has(u) || (u.length >= WHOLE_MIN && all.some((l) => l.startsWith(u)))));
    };
    // Sentences end at . ! ? or a new line outside quote marks, so a quote with a full stop in it goes as one.
    const text = (prose) => {
        const s = String(prose == null ? '' : prose);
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
        const kept = parts.filter((p) => !quotes(p));
        return kept.length === parts.length ? s : kept.join('').trim();
    };
    const event = (e) => !!e && ((e.message_id != null && ids.has(Number(e.message_id))) || quotes(e.label) || quotes(e.detail));
    const timeline = (arr) => (Array.isArray(arr) ? arr.filter((e) => !event(e)) : arr);
    return { ids, quotes, text, event, timeline, empty: !all.length && !ids.size };
}

async function lock(database, scope, subjectId) {
    await database.get('SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(?))) l', [`ov-ai-summary:${scope}:${Number(subjectId) || 0}`]);
}

/** Take the lines' words out of one summary (every window) and its timeline events. */
async function scrub(database, scope, subjectId, lines) {
    const m = matcher(lines);
    if (m.empty) return;
    const sid = Number(subjectId) || 0;
    await lock(database, scope, sid);
    const rows = await database.all('SELECT "window", overview, memory_json, timeline_json FROM chat_ai_summaries WHERE scope = ? AND subject_id = ?', [scope, sid]);
    for (const row of rows) {
        let tl;
        try { tl = JSON.parse(row.timeline_json || '[]'); } catch { tl = []; }
        const keptTl = m.timeline(tl);
        const next = { overview: m.text(row.overview), memory_json: m.text(row.memory_json), timeline_json: Array.isArray(tl) && keptTl.length !== tl.length ? JSON.stringify(keptTl) : row.timeline_json };
        if (next.overview === row.overview && next.memory_json === row.memory_json && next.timeline_json === row.timeline_json) continue;
        await database.run('UPDATE chat_ai_summaries SET overview = ?, memory_json = ?, timeline_json = ? WHERE scope = ? AND subject_id = ? AND "window" = ?',
            [next.overview, next.memory_json, next.timeline_json, scope, sid, row.window]);
    }
    const earliest = Math.min(...lines.map((l) => parseTs(l.ts) || 0));
    const since = sqlTime(Math.max(0, (earliest || 0) - EVENT_SLACK_MS));
    const events = await database.all('SELECT id, label, detail, message_id FROM chat_timeline_events WHERE scope = ? AND subject_id = ? AND (message_id = ANY(?) OR ts >= ?)',
        [scope, sid, [...m.ids], since]);
    const gone = events.filter(m.event).map((e) => Number(e.id));
    if (gone.length) await database.run('DELETE FROM chat_timeline_events WHERE id = ANY(?)', [gone]);
}

const PLATFORMS = { rs: ['rs', 'robotstreamer'], youtube: ['youtube', 'yt'], twitch: ['twitch'], kick: ['kick'] };

/** The chat copies of relay_log lines: the source_ref it was copied from, and the same text by the same name within a day. */
async function relayCopies(database, relayIds) {
    const out = [];
    const extra = [];
    for (const id of relayIds) {
        const rl = await database.get('SELECT id, platform, username_key, message, sent_at, via_stream_id, source_ref FROM relay_log WHERE id = ?', [Number(id)]);
        if (!rl) continue;
        const at = parseTs(rl.sent_at);
        const name = String(rl.username_key || '').replace(/[\\%_]/g, '\\$&');
        const copies = await database.all(`SELECT id FROM chat_messages cm WHERE cm.user_id IS NULL AND cm.message = ?
                AND lower(COALESCE(cm.source_platform, '')) = ANY(?) AND (lower(btrim(cm.username)) = ? OR lower(cm.username) LIKE ? ESCAPE '\\')
                AND cm.timestamp >= ? AND cm.timestamp <= ?`,
        [rl.message, PLATFORMS[rl.platform] || [rl.platform], String(rl.username_key || ''), `%] ${name}`, sqlTime(at - EVENT_SLACK_MS), sqlTime(at + EVENT_SLACK_MS)]);
        out.push(...copies.map((c) => Number(c.id)));
        if (/^c\d+$/.test(String(rl.source_ref || ''))) out.push(Number(String(rl.source_ref).slice(1)));
        // A line with no chat copy is still looked for in Global and in the channel it was relayed into, by its words.
        const stream = rl.via_stream_id == null ? null : await database.get('SELECT user_id FROM ctx_streams WHERE id = ?', [Number(rl.via_stream_id)]);
        extra.push({ text: rl.message, ts: rl.sent_at, channel: stream && stream.user_id != null ? Number(stream.user_id) : null });
    }
    return { ids: out, extra };
}

/** Forget these lines: chat_messages ids, relay_log ids, room_messages ids. Runs in the caller's transaction. */
async function lines(database, { chat = [], relay = [], room = [] } = {}) {
    const targets = new Map();
    const add = (scope, sid, line) => {
        const k = `${scope}:${sid}`;
        if (!targets.has(k)) targets.set(k, { scope, sid, lines: [] });
        targets.get(k).lines.push(line);
    };
    const copies = relay.length ? await relayCopies(database, relay) : { ids: [], extra: [] };
    const chatIds = [...new Set([...chat, ...copies.ids].map(Number).filter(Number.isSafeInteger))];
    if (chatIds.length) {
        const rows = await database.all('SELECT id, message, timestamp, channel_user_id, is_global FROM chat_messages WHERE id = ANY(?)', [chatIds]);
        await database.run('UPDATE chat_messages SET ai_forgotten_at = ov_now() WHERE id = ANY(?) AND ai_forgotten_at IS NULL', [chatIds]);
        for (const r of rows) {
            const line = { id: Number(r.id), text: r.message, ts: r.timestamp };
            add('global', 0, line);
            if (!Number(r.is_global) && r.channel_user_id != null) add('channel', Number(r.channel_user_id), line);
        }
    }
    for (const x of copies.extra) {
        add('global', 0, x);
        if (x.channel != null) add('channel', x.channel, x);
    }
    if (room.length) {
        const rows = await database.all('SELECT id, room_id, message, created_at FROM room_messages WHERE id = ANY(?)', [room.map(Number)]);
        for (const r of rows) add('room', Number(r.room_id), { id: Number(r.id), text: r.message, ts: r.created_at });
    }
    // One order for every caller, so two removals at once never wait on each other's locks.
    for (const k of [...targets.keys()].sort()) await scrub(database, targets.get(k).scope, targets.get(k).sid, targets.get(k).lines);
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
        ? await database.all('SELECT id, message FROM room_messages WHERE room_id = ? AND archive_removed_at IS NOT NULL AND (id = ANY(?) OR archive_removed_at >= ?)', [Number(subjectId), ids, since])
        : await database.all('SELECT id, message FROM chat_messages WHERE ai_forgotten_at IS NOT NULL AND (id = ANY(?) OR ai_forgotten_at >= ?)', [ids, since]);
    return matcher(rows.map((r) => ({ id: r.id, text: r.message })));
}

module.exports = { lines, guard, matcher, scrub };
