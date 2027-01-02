'use strict';
/**
 * Takes somebody's hard moment out of the AI notes written before the notes left it out (server/ai/hard-moments.js).
 *
 *   node scripts/forget-hard-moments.js --since 2026-12-01            counts only: ids and scopes, never a text
 *   node scripts/forget-hard-moments.js --since 2026-12-01 --apply    takes them out
 *
 * Two steps. The lines said since then that speak of it (chat, relay log, rooms) are forgotten the way a removed line is
 * (server/ai/forget-words.js lines()): the AI never reads them again, and every summary sentence, room memory entry and
 * timeline moment that quotes them goes. Then every note written since then that speaks of it in its own words (a moment, a
 * summary's sentence, a topic, a person's notes, a room memory entry) goes too. The lines themselves stay in the chat and in
 * the log as they are, and moderation sees them as before.
 */
const hard = require('../server/ai/hard-moments');
const forgetWords = require('../server/ai/forget-words');

const BATCH = 200;
const PROFILE = new Set(['user', 'relay', 'anon']);   // their overview is JSON: { today, alltime, has_24h }
const parse = (s, fallback) => { try { return JSON.parse(s); } catch { return fallback; } };
const speaks = (x) => typeof x === 'string' ? hard.speaksOf(x) : !!x && typeof x === 'object' && hard.refuses(x);

// One summary row without what speaks of it; null when nothing changes.
function cleanSummary(row) {
    let overview = row.overview;
    if (PROFILE.has(row.scope)) {
        const o = parse(row.overview || '{}', null);
        const today = hard.cleanText(o && o.today), alltime = hard.cleanText(o && o.alltime);
        if (o && typeof o === 'object' && (today !== String(o.today || '') || alltime !== String(o.alltime || ''))) overview = JSON.stringify({ ...o, today, alltime });
    } else overview = hard.cleanText(row.overview);
    const tl = parse(row.timeline_json || '[]', []);
    const topics = parse(row.topics_json || '[]', []);
    const next = {
        overview, memory_json: hard.cleanText(row.memory_json),
        timeline_json: Array.isArray(tl) && tl.some(speaks) ? JSON.stringify(tl.filter((e) => !speaks(e))) : row.timeline_json,
        topics_json: Array.isArray(topics) && topics.some(speaks) ? JSON.stringify(topics.filter((e) => !speaks(e))) : row.topics_json,
    };
    return Object.keys(next).some((k) => next[k] !== row[k]) ? next : null;
}

async function run(db, { since, apply = false } = {}) {
    const at = new Date(since);
    if (!since || Number.isNaN(at.getTime())) throw new Error('--since needs a date, like 2026-12-01');
    const from = at.toISOString().slice(0, 19).replace('T', ' ');
    const out = { since: from, applied: apply, lines: { chat: [], relay: [], room: [] }, notes: [] };

    // 1. The lines the notes leave out (the hard lines, the same person's lines around them, the answers), as forget-words
    // forgets a removed line.
    const pick = async (key, table, cols, time) => {
        for (let after = 0; ;) {
            const rows = await db.all(`SELECT id, message, ${cols}, ${time} AS timestamp FROM ${table}
                WHERE id > ? AND ${time} >= ? AND ai_forgotten_at IS NULL ORDER BY id LIMIT 5000`, [after, from]);
            if (!rows.length) return;
            const kept = new Set(hard.leaveOut(rows));
            for (const r of rows) if (!kept.has(r)) out.lines[key].push(Number(r.id));
            after = Number(rows[rows.length - 1].id);
        }
    };
    await pick('chat', 'chat_messages', 'user_id, anon_id, username', 'timestamp');
    await pick('relay', 'relay_log', 'platform, username', 'sent_at');
    await pick('room', 'room_messages', 'user_id', 'created_at');
    if (apply) {
        const { chat, relay, room } = out.lines;
        for (let i = 0; i < Math.max(chat.length, relay.length, room.length); i += BATCH) {
            await db.transaction(() => forgetWords.lines(db, { chat: chat.slice(i, i + BATCH), relay: relay.slice(i, i + BATCH), room: room.slice(i, i + BATCH) }));
        }
    }

    // 2. The notes that speak of it in their own words.
    const events = (await db.all('SELECT id, scope, subject_id, label, detail FROM chat_timeline_events WHERE created_at >= ? OR ts >= ? ORDER BY id', [from, from]))
        .filter((e) => hard.speaksOf(e.label) || hard.speaksOf(e.detail));
    for (const e of events) out.notes.push({ table: 'chat_timeline_events', id: Number(e.id), scope: e.scope, subject_id: Number(e.subject_id) });
    if (apply && events.length) await db.run('DELETE FROM chat_timeline_events WHERE id = ANY(?)', [events.map((e) => Number(e.id))]);

    for (const row of await db.all('SELECT id, scope, subject_id, "window", overview, memory_json, timeline_json, topics_json FROM chat_ai_summaries WHERE updated_at >= ? ORDER BY id', [from])) {
        if (!cleanSummary(row)) continue;
        out.notes.push({ table: 'chat_ai_summaries', id: Number(row.id), scope: row.scope, subject_id: Number(row.subject_id), window: row.window });
        if (!apply) continue;
        await db.transaction(async () => {
            await forgetWords.guard(db, row.scope, row.subject_id);   // the summary's lock: the job writes under it too
            const fresh = await db.get('SELECT id, scope, subject_id, overview, memory_json, timeline_json, topics_json FROM chat_ai_summaries WHERE id = ?', [row.id]);
            const next = fresh && cleanSummary(fresh);
            if (next) await db.run('UPDATE chat_ai_summaries SET overview = ?, memory_json = ?, timeline_json = ?, topics_json = ? WHERE id = ?',
                [next.overview, next.memory_json, next.timeline_json, next.topics_json, row.id]);
        });
    }

    const memory = (await db.all('SELECT id, room_id, text FROM room_memory WHERE removed_at IS NULL AND (learned_at >= ? OR updated_at >= ?) ORDER BY id', [from, from]))
        .filter((m) => hard.speaksOf(m.text));
    for (const m of memory) out.notes.push({ table: 'room_memory', id: Number(m.id), scope: 'room', subject_id: Number(m.room_id) });
    if (apply && memory.length) await db.run("UPDATE room_memory SET removed_at = ov_now(), removed_by = 'hard-moment' WHERE id = ANY(?)", [memory.map((m) => Number(m.id))]);

    // A person's notes: a record that speaks of it goes whole; the job makes it again from the lines it may read.
    const people = (await db.all('SELECT user_id, channel_user_id, level, period_start, summary, topics, highlights, tone, catchphrases FROM person_chat_memory WHERE updated_at >= ?', [from]))
        .filter((p) => hard.refuses({ summary: p.summary, topics: p.topics, highlights: p.highlights, tone: p.tone, catchphrases: p.catchphrases }));
    for (const p of people) out.notes.push({ table: 'person_chat_memory', scope: 'user', subject_id: Number(p.user_id), channel_user_id: Number(p.channel_user_id), level: p.level, period_start: p.period_start });
    if (apply) {
        for (const p of people) {
            await db.run('DELETE FROM person_chat_memory WHERE user_id = ? AND channel_user_id = ? AND level = ? AND period_start = ?',
                [p.user_id, p.channel_user_id, p.level, p.period_start]);
        }
    }
    return out;
}

if (require.main === module) {
    const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
    (async () => {
        const db = require('../server/db/database');
        await db.initDb();
        console.log(JSON.stringify(await run(db, { since: arg('--since'), apply: process.argv.includes('--apply') })));
        process.exit(0);
    })().catch((err) => { console.error(err.message); process.exit(1); });
}

module.exports = { run };
