'use strict';

// Chat owns this data. Day records read new messages; week and month records read only
// the records immediately below them. The worker is serial and bounded on every tick.
const db = require('../db/database');
const consent = require('../net/consent');
const ai = require('./client');
const hard = require('./hard-moments');
// A streamer's own OpenVibe.Live channel out of the public log (/logs/mine): its lines are not read, the notes kept for it are
// not shown, and forgetOut() forgets them in small steps (server/archive/chat-eligibility.js).
const { liveChannelOn, OUT_CHANNEL_USERS } = require('../archive/chat-eligibility');

const CAP_USD = 0.25;
const RESERVE_USD = 0.01;
const ENABLED = process.env.CHAT_PERSON_MEMORY_ENABLED === '1';
const MAX_MESSAGES = 180;
const MIN_NEW_MESSAGES = 15;
const MAX_DAYS_PER_TICK = 2;
const CANDIDATE_CHECKS = 100;

const date = (s) => String(s || '').slice(0, 10);
const week = (s) => {
    const d = new Date(`${date(s)}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    const monday = d.toISOString().slice(0, 10);
    // Split a week at a month boundary so a monthly rollup never includes another month.
    return monday < month(s) ? month(s) : monday;
};
const month = (s) => `${date(s).slice(0, 7)}-01`;
const text = (s, n = 600) => String(s || '').trim().slice(0, n);
const array = (x, n = 8) => Array.isArray(x) ? x.map(v => text(v, 100)).filter(Boolean).slice(0, n) : [];
const json = (x) => { if (Array.isArray(x)) return x; try { return JSON.parse(x || '[]'); } catch { return []; } };

async function optedOut(userId) {
    const row = await db.get('SELECT opted_out FROM person_chat_memory_settings WHERE user_id = ?', [userId]);
    return !!(row && Number(row.opted_out));
}

// Who may read a person's notes: 'public' (the default, also for every row and account made before the choice existed), 'private'
// (made as before, read only by the person) or 'off' (none kept, none made). A lookup that fails throws: a caller never takes it
// for public.
async function visibility(userId) {
    const row = await db.get('SELECT opted_out, private_notes FROM person_chat_memory_settings WHERE user_id = ?', [userId]);
    if (row && Number(row.opted_out)) return 'off';
    return row && Number(row.private_notes) ? 'private' : 'public';
}

// The one gate every read that is not the person's own goes through: the name card, the channel timeline and the people API
// (Live's search documents and its AI read them as a stranger). The viewer is a Chat user id, or null for a stranger.
async function shownTo(userId, viewerId = null) {
    if (viewerId != null && Number(viewerId) === Number(userId)) return !(await optedOut(userId));
    return (await visibility(userId)) === 'public';
}

// The person's choice. 'off' forgets as before; coming back from off forgets what was said while it was off. The private flag is
// written first, so a note the worker saves in between is never public for a moment.
async function setVisibility(userId, choice) {
    if (!['public', 'private', 'off'].includes(choice)) throw new Error('visibility must be public, private or off');
    if (choice === 'off') return forget(userId, true);
    const wasOff = await optedOut(userId);
    await db.run(`INSERT INTO person_chat_memory_settings (user_id, private_notes, updated_at) VALUES (?, ?, ov_now())
        ON CONFLICT (user_id) DO UPDATE SET private_notes = excluded.private_notes, updated_at = excluded.updated_at`,
    [userId, choice === 'private' ? 1 : 0]);
    if (wasOff) await forget(userId, false);
}

async function forget(userId, optOut = true) {
    // The choice first, under the notes lock (every forget: off or back on /settings, a withdrawn consent, a removal on
    // request): a job's guarded write either came before it (and is deleted below) or sees it and keeps nothing.
    await db.transaction(async () => {
        await lockNotes(userId);
        const last = await db.get('SELECT COALESCE(MAX(id), 0) AS id FROM chat_messages WHERE user_id = ?', [userId]);
        await db.run(`INSERT INTO person_chat_memory_settings (user_id, opted_out, resume_after_id, updated_at) VALUES (?, ?, ?, ov_now())
            ON CONFLICT (user_id) DO UPDATE SET opted_out = excluded.opted_out,
            resume_after_id = GREATEST(person_chat_memory_settings.resume_after_id, excluded.resume_after_id),
            updated_at = excluded.updated_at`, [userId, optOut ? 1 : 0, Number(last?.id || 0)]);
    });
    const user = await db.get('SELECT username FROM ctx_users WHERE id = ?', [userId]);
    if (user?.username) {
        const linked = await db.all('SELECT user_id, channel_user_id, level, period_start, people FROM person_chat_memory WHERE people @> ?::jsonb',
            [JSON.stringify([user.username])]);
        for (const row of linked) {
            await db.run(`UPDATE person_chat_memory SET people = ?::jsonb WHERE user_id = ? AND channel_user_id = ? AND level = ? AND period_start = ?`,
                [JSON.stringify(json(row.people).filter(name => name !== user.username)), row.user_id, row.channel_user_id, row.level, row.period_start]);
        }
    }
    await db.run('DELETE FROM person_chat_memory WHERE user_id = ?', [userId]);
    // The former rolling cache must also go: otherwise the old profile remains visible.
    await db.run("DELETE FROM chat_ai_summaries WHERE scope = 'user' AND subject_id = ?", [userId]);
    await db.run("DELETE FROM chat_timeline_events WHERE scope = 'user' AND subject_id = ?", [userId]);
}

// One writer at a time for a person's notes: every forget (a removal on request, server/archive/removal.js; off or back on
// /settings) and both note jobs (this file's day records, chat-ai.js's rolling profile) take this lock inside their transaction,
// so a job that read before a forget cannot save after it.
const NOTES_LOCK = 71_440_217;
async function lockNotes(userId) {
    await db.get('SELECT pg_advisory_xact_lock(?, hashtext(?)) AS locked', [NOTES_LOCK, String(userId)]);
}

// What the notes may read: none when off, else only lines after `after` (what forget() already forgot is never read again).
// A lookup that fails throws.
async function notesFrom(userId) {
    const row = await db.get('SELECT opted_out, resume_after_id FROM person_chat_memory_settings WHERE user_id = ?', [userId]);
    return { off: !!(row && Number(row.opted_out)), after: Number(row?.resume_after_id || 0) };
}

// Runs write() only when nothing forgot the notes since `began` (notesFrom before the read). → true when it wrote (a write()
// that answers false wrote nothing).
async function writeIfUnchanged(userId, began, write) {
    return db.transaction(async () => {
        await lockNotes(userId);
        const now = await notesFrom(userId);
        if (now.off || now.after !== began.after) return false;
        return (await write()) !== false;
    });
}

// A line of this account was removed from the public log on request: its notes go, as with "off" on /settings, and are made
// again only from lines said after this. The person's own choice (off, private, public) stays as it was.
async function forgetRemovedLine(userId) {
    return db.transaction(async () => {
        await lockNotes(userId);
        await forget(userId, (await notesFrom(userId)).off);
    });
}

async function spentToday() {
    const row = await db.get('SELECT spent_usd, calls FROM person_chat_memory_spend WHERE day = ?', [new Date().toISOString().slice(0, 10)]);
    return { usd: Number(row?.spent_usd || 0), calls: Number(row?.calls || 0) };
}

async function summarize(source, prior, level, period) {
    const spent = await spentToday();
    if (spent.usd + RESERVE_USD > CAP_USD || spent.calls >= 25) return null;
    try {
        return await ai.structured('chat.person-memory', {
            level, period, prior_summary: text(prior?.summary, 500),
            sources_text: JSON.stringify(source.map(({ people, ...item }) => item)).slice(0, 15000),
        }, { onRun: async (run) => {
            const measured = Number(run.usage?.cost_usd);
            const cost = Number.isFinite(measured) && measured >= 0 ? measured : RESERVE_USD;
            await db.run(`INSERT INTO person_chat_memory_spend (day, spent_usd, calls) VALUES (?, ?, 1)
                ON CONFLICT (day) DO UPDATE SET spent_usd = person_chat_memory_spend.spent_usd + excluded.spent_usd, calls = person_chat_memory_spend.calls + 1`,
            [new Date().toISOString().slice(0, 10), Math.max(cost, 0.000001)]);
        } }).then(hard.checked);   // a note that speaks of somebody's hard moment is not kept (server/ai/hard-moments.js)
    } catch { return null; }
}

function build(source, model, prior, count, lastId) {
    const fallback = text(prior?.summary, 500) || `${count} chat message${count === 1 ? '' : 's'} in this period`;
    const additions = (Array.isArray(model?.highlights) ? model.highlights : []).slice(0, 5).map(h => {
        const item = source[Number(h.index)];
        if (!item) return null;
        return { detail: text(h.detail, 180), stream_id: item.stream_id || null, at: item.timestamp || item.period_start || null };
    }).filter(Boolean);
    const highlights = [...json(prior?.highlights), ...additions].slice(-5);
    const people = [...new Set([...json(prior?.people), ...source.flatMap(s => json(s.people))])].slice(0, 8);
    return { summary: text(model?.summary || fallback, 500), topics: model ? array(model.topics, 5) : json(prior?.topics), highlights,
        tone: text(model?.tone || prior?.tone, 120), catchphrases: model ? array(model.catchphrases, 5) : json(prior?.catchphrases), people,
        message_count: count, last_message_id: lastId };
}

// `same` (notes made from other notes): asks, under the notes' lock, whether what the AI was given is still there. A channel taken
// out while the AI wrote has had its notes forgotten and the combined ones made again (forgetOut): the late answer is not kept.
async function save(userId, channelId, level, period, row, began, same = null) {
    return writeIfUnchanged(userId, began, async () => (same && !(await same()) ? false : put(userId, channelId, level, period, row)));
}
const mark = (rows, prior) => JSON.stringify([...rows, prior || null].map(r => r && [r.channel_user_id, r.level, date(r.period_start), r.summary, r.people, String(r.message_count), String(r.last_message_id)]));
function put(userId, channelId, level, period, row) {
    return db.run(`INSERT INTO person_chat_memory
        (user_id, channel_user_id, level, period_start, summary, topics, highlights, tone, catchphrases, people, message_count, last_message_id, updated_at)
        VALUES (?, ?, ?, ?, ?, ?::jsonb, ?::jsonb, ?, ?::jsonb, ?::jsonb, ?, ?, ov_now())
        ON CONFLICT (user_id, channel_user_id, level, period_start) DO UPDATE SET
        summary = excluded.summary, topics = excluded.topics, highlights = excluded.highlights,
        tone = excluded.tone, catchphrases = excluded.catchphrases, people = excluded.people,
        message_count = excluded.message_count, last_message_id = excluded.last_message_id, updated_at = excluded.updated_at`,
    [userId, channelId, level, period, row.summary, JSON.stringify(row.topics), JSON.stringify(row.highlights), row.tone,
        JSON.stringify(row.catchphrases), JSON.stringify(row.people), row.message_count, row.last_message_id]);
}

// The first day of a level's period and the first day after it.
function span(level, period) {
    const start = level === 'week' ? week(period) : level === 'month' ? month(period) : date(period);
    const end = new Date(`${start}T00:00:00Z`);
    if (level === 'week') end.setUTCDate(end.getUTCDate() + (7 - ((end.getUTCDay() + 6) % 7)));
    else if (level === 'month') end.setUTCMonth(end.getUTCMonth() + 1);
    else end.setUTCDate(end.getUTCDate() + 1);
    return [start, end.toISOString().slice(0, 10)];
}
// Notes made from the notes below them without asking the AI: their summaries joined.
const joined = (source) => ({ summary: source.map(r => r.summary).filter(Boolean).join(' · ').slice(0, 500), topics: [], highlights: [], tone: '', catchphrases: [] });

async function rollup(userId, channelId, level, period, childLevel, began) {
    const [start, end] = span(level, period);
    const below = () => db.all(`SELECT * FROM person_chat_memory WHERE user_id = ? AND channel_user_id = ? AND level = ?
        AND period_start >= ? AND period_start < ? ORDER BY period_start`, [userId, channelId, childLevel, start, end]);
    const before = () => db.get('SELECT * FROM person_chat_memory WHERE user_id = ? AND channel_user_id = ? AND level = ? AND period_start = ?', [userId, channelId, level, start]);
    const rows = await below();
    if (!rows.length) return true;
    const prior = await before();
    const source = rows.map(r => ({ summary: r.summary, period_start: r.period_start, people: json(r.people) }));
    const model = await summarize(source, prior, level, start);
    const count = rows.reduce((n, r) => n + Number(r.message_count || 0), 0);
    return save(userId, channelId, level, start, build(source, model, prior, count, Math.max(...rows.map(r => Number(r.last_message_id || 0)))), began,
        async () => mark(await below(), await before()) === mark(rows, prior));
}

async function processDay(c) {
    const began = await notesFrom(c.user_id);
    if (began.off) return false;
    const messages = await db.all(`SELECT m.id, m.message, m.timestamp, m.stream_id, m.subject_id, m.reply_to_id FROM chat_messages m
        WHERE m.user_id = ? AND COALESCE(m.channel_user_id, 0) = ? AND left(m.timestamp, 10) = ? AND m.id > ?
        AND m.is_deleted = 0 AND m.is_filtered = 0 AND m.message_type = 'chat' AND m.auto_delete_at IS NULL AND ${liveChannelOn('m')}
        ORDER BY m.id ASC LIMIT ?`, [c.user_id, c.channel_user_id, c.period_start, Math.max(Number(c.last_message_id || 0), began.after), MAX_MESSAGES]);
    // The channel went out between the pick and this read: nothing to read, and nothing of the person's notes is forgotten.
    if (!messages.length) return false;
    let allowed, answered = true;
    try { allowed = await consent.filterRows(messages, { strict: true }); }
    catch { allowed = []; answered = false; }
    const prior = await db.get('SELECT * FROM person_chat_memory WHERE user_id = ? AND channel_user_id = ? AND level = ? AND period_start = ?', [c.user_id, c.channel_user_id, 'day', c.period_start]);
    if (!allowed.length) {
        // A withdrawn or unverifiable consent erases every cached level and the old profile.
        await forget(c.user_id, false);   // also remembers the newest line
        return answered ? false : null;   // an unanswered check must not widen the pass
    }
    // Mentions can name a person who opted out; strip them from the model input. A hard moment and the lines around it are not
    // read at all (server/ai/hard-moments.js): a day of nothing else keeps only its count.
    const source = hard.leaveOut(allowed).map(m => ({ message: text(m.message, 200).replace(/@[A-Za-z0-9_]+/g, '@someone'), timestamp: m.timestamp, stream_id: m.stream_id }));
    const replyIds = [...new Set(allowed.map(m => Number(m.reply_to_id || 0)).filter(Boolean))];
    if (replyIds.length) {
        const peers = await db.all(`SELECT target.id, u.username, u.subject_id, COALESCE(s.opted_out, 0) AS opted_out
            FROM chat_messages target JOIN ctx_users u ON u.id = target.user_id
            LEFT JOIN person_chat_memory_settings s ON s.user_id = u.id
            WHERE target.id IN (${replyIds.map(() => '?').join(',')})`, replyIds);
        const consented = await consent.allowedSubjects(peers.map(p => p.subject_id));
        const names = peers.filter(p => !Number(p.opted_out) && consented.has(p.subject_id) && p.username)
            .map(p => String(p.username)).slice(0, 8);
        if (names.length && source.length) source[0].people = names;
    }
    const model = source.length ? await summarize(source, prior, 'day', c.period_start) : null;
    if (!await save(c.user_id, c.channel_user_id, 'day', c.period_start,
        build(source, model, prior, Number(prior?.message_count || 0) + allowed.length, messages[messages.length - 1].id), began)) return;
    // A closed day is due for rollup only after its final raw batch. This avoids five
    // extra model calls for each 180-message batch of a historical day.
    const settled = c.period_start < new Date().toISOString().slice(0, 10) && messages.length < MAX_MESSAGES;
    if (settled && !(await rollup(c.user_id, c.channel_user_id, 'week', c.period_start, 'day', began)
        && await rollup(c.user_id, c.channel_user_id, 'month', c.period_start, 'week', began))) return;
    if (c.channel_user_id !== -1) {
        const below = () => db.all(`SELECT * FROM person_chat_memory WHERE user_id = ? AND channel_user_id >= 0 AND level = 'day' AND period_start = ? AND message_count > 0
            AND channel_user_id NOT IN ${OUT_CHANNEL_USERS} ORDER BY channel_user_id`, [c.user_id, c.period_start]);
        const before = () => db.get("SELECT * FROM person_chat_memory WHERE user_id = ? AND channel_user_id = -1 AND level = 'day' AND period_start = ?", [c.user_id, c.period_start]);
        const daily = await below();
        if (!daily.length) return;   // its channel went out meanwhile, and the person spoke nowhere else that day
        const source = daily.map(r => ({ summary: r.summary, period_start: r.period_start, people: json(r.people) }));
        const priorAll = await before();
        const allModel = settled ? await summarize(source, priorAll, 'day', c.period_start)
            : joined(source);
        if (!await save(c.user_id, -1, 'day', c.period_start, build(source, allModel, priorAll,
            daily.reduce((n, r) => n + Number(r.message_count), 0), Math.max(...daily.map(r => Number(r.last_message_id)))), began,
            async () => mark(await below(), await before()) === mark(daily, priorAll))) return;
        if (settled && await rollup(c.user_id, -1, 'week', c.period_start, 'day', began)) await rollup(c.user_id, -1, 'month', c.period_start, 'week', began);
    }
}

async function tick() {
    if (!ENABLED) return;
    const candidates = await db.all(`SELECT m.user_id, COALESCE(m.channel_user_id, 0) AS channel_user_id,
        left(m.timestamp, 10) AS period_start, COALESCE(p.last_message_id, 0) AS last_message_id,
        COALESCE(s.resume_after_id, 0) AS resume_after_id
        FROM chat_messages m LEFT JOIN person_chat_memory p ON p.user_id = m.user_id
        AND p.channel_user_id = COALESCE(m.channel_user_id, 0) AND p.level = 'day' AND p.period_start = left(m.timestamp, 10)
        LEFT JOIN person_chat_memory_settings s ON s.user_id = m.user_id
        WHERE m.user_id IS NOT NULL AND m.id > COALESCE(p.last_message_id, 0)
        AND m.id > COALESCE(s.resume_after_id, 0)
        AND m.is_deleted = 0 AND m.is_filtered = 0 AND m.message_type = 'chat' AND m.auto_delete_at IS NULL
        AND COALESCE(s.opted_out, 0) = 0 AND ${liveChannelOn('m')}
        GROUP BY m.user_id, COALESCE(m.channel_user_id, 0), left(m.timestamp, 10), p.last_message_id, s.resume_after_id
        HAVING COUNT(*) >= ? OR left(m.timestamp, 10) < ?
        ORDER BY period_start DESC LIMIT ?`, [MIN_NEW_MESSAGES, new Date().toISOString().slice(0, 10), CANDIDATE_CHECKS]);
    // As in _userPass, skipped candidates do no day work and leave a place for
    // the next one. Keep both the work ceiling and the examination ceiling.
    let asked = 0;
    for (const c of candidates) {
        if (asked >= MAX_DAYS_PER_TICK) break;
        const result = await processDay(c);
        if (result === null) break;
        if (result !== false) asked++;
    }
}

async function read(userId, { channelId = null, level = 'day', privateView = false, limit = 60 } = {}) {
    if (await optedOut(userId)) return [];
    const params = [userId, level];
    let where = '';
    if (channelId != null) { where = ' AND channel_user_id = ?'; params.push(channelId); }
    else { where = ' AND channel_user_id = -1'; }
    params.push(limit);
    // A channel that is out shows no notes, nor the notes of all channels made with it, while forgetOut() has not made them again.
    const rows = await db.all(`SELECT * FROM person_chat_memory r WHERE user_id = ? AND level = ?${where} AND message_count > 0
        AND channel_user_id NOT IN ${OUT_CHANNEL_USERS} AND (channel_user_id <> -1 OR NOT EXISTS (SELECT 1 FROM person_chat_memory o
            WHERE o.user_id = r.user_id AND o.level = 'day' AND o.channel_user_id IN ${OUT_CHANNEL_USERS} AND o.period_start >= r.period_start
            AND o.period_start < to_char(r.period_start::date + CASE r.level WHEN 'day' THEN interval '1 day' WHEN 'week' THEN interval '7 days' ELSE interval '1 month' END, 'YYYY-MM-DD')))
        ORDER BY period_start DESC, channel_user_id LIMIT ?`, params);
    let allowedPeople = new Set();
    if (privateView) {
        const names = [...new Set(rows.flatMap(r => json(r.people)))];
        if (names.length) {
            const peers = await db.all(`SELECT u.username, u.subject_id, COALESCE(s.opted_out, 0) AS opted_out
                FROM ctx_users u LEFT JOIN person_chat_memory_settings s ON s.user_id = u.id
                WHERE u.username IN (${names.map(() => '?').join(',')})`, names);
            const consented = await consent.allowedSubjects(peers.map(p => p.subject_id));
            allowedPeople = new Set(peers.filter(p => !Number(p.opted_out) && consented.has(p.subject_id)).map(p => p.username));
        }
    }
    return rows.map(r => ({ level: r.level, period_start: r.period_start, channel_user_id: Number(r.channel_user_id),
        summary: r.summary, topics: json(r.topics), highlights: json(r.highlights), message_count: Number(r.message_count),
        ...(privateView ? { tone: r.tone, catchphrases: json(r.catchphrases), people: json(r.people).filter(name => allowedPeople.has(name)) } : {}) }));
}

/**
 * Forgets, a few people at a time, the notes kept for an OpenVibe.Live channel that is out: each person's notes of that
 * channel go, and their notes of all channels (-1) for the same days, weeks and months are made again from the notes of
 * their other channels (joined, no AI call), or go when nothing else is left. One transaction per person, under the notes'
 * lock. Back in, the channel's lines are read again from then on. → how many people it went through.
 */
async function forgetOut({ people = 5 } = {}) {
    const due = await db.all(`SELECT DISTINCT user_id FROM person_chat_memory WHERE channel_user_id IN ${OUT_CHANNEL_USERS} ORDER BY user_id LIMIT ?`, [people]);
    for (const { user_id: userId } of due) {
        await db.transaction(async () => {
            await lockNotes(userId);
            const gone = await db.all(`DELETE FROM person_chat_memory WHERE user_id = ? AND channel_user_id IN ${OUT_CHANNEL_USERS} RETURNING level, period_start`, [userId]);
            const days = [...new Set(gone.filter(r => r.level === 'day').map(r => date(r.period_start)))];
            const periods = [...days.map(d => ['day', d, null]), ...[...new Set(days.map(week))].map(w => ['week', w, 'day']), ...[...new Set(days.map(month))].map(m => ['month', m, 'week'])];
            for (const [level, period, child] of periods) {
                const [start, end] = span(level, period);
                await db.run('DELETE FROM person_chat_memory WHERE user_id = ? AND channel_user_id = -1 AND level = ? AND period_start = ?', [userId, level, start]);
                // A day is made from the person's other channels that day, a week from its days, a month from its weeks.
                const rows = await db.all(`SELECT * FROM person_chat_memory WHERE user_id = ? AND message_count > 0 AND level = ?
                    AND ${child ? 'channel_user_id = -1' : 'channel_user_id >= 0'} AND period_start >= ? AND period_start < ?
                    ORDER BY period_start, channel_user_id`, [userId, child || 'day', start, end]);
                if (!rows.length) continue;
                const source = rows.map(r => ({ summary: r.summary, period_start: r.period_start, people: json(r.people) }));
                await put(userId, -1, level, start, build(source, joined(source), null, rows.reduce((n, r) => n + Number(r.message_count || 0), 0),
                    Math.max(...rows.map(r => Number(r.last_message_id || 0)))));
            }
        });
    }
    return due.length;
}

let timer = null;
let busy = false;
function start() {
    if (!ENABLED || timer) return;
    const due = async () => {
        if (busy) return;
        busy = true;
        try { await forgetOut(); await tick(); } catch (err) { console.warn('[PersonMemory]', err.message); }
        finally { busy = false; }
    };
    timer = setInterval(due, 60_000);
    timer.unref?.();
    due();
}
function stop() { if (timer) clearInterval(timer); timer = null; }

module.exports = { ENABLED, CAP_USD, tick, forgetOut, start, stop, read, forget, forgetRemovedLine, notesFrom, writeIfUnchanged, lockNotes, optedOut, visibility, shownTo, setVisibility, spentToday, week, month };
