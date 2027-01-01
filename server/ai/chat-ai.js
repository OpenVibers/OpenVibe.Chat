/**
 * chat-ai.js — rolling AI insight for chat, moved into Chat (plan T3 step 2, decision 5).
 *
 * Live's server/ai/chat-ai.js, ported: same tunables, cadence, selection rules and output fields,
 * but the messages and the summaries are Chat's own tables (server/db/database.js) and the model is
 * OpenVibe.AI called with Chat's own service token (server/ai/client.js). Where Live's
 * getUsersNeedingChatAi joined Live's tables, the reads join Chat's ctx_* projections.
 *
 * Two products, one engine:
 *   • GLOBAL — a public overview and timeline from eligible Global messages.
 *   • PER-SUBJECT — a "today (24h) vs all-time" read on a chatter (native user, relay user, anon).
 *
 * Lower cost + graceful scaling as Live: a DB poller with the high-water mark in
 * chat_ai_summaries.last_message_id, an adaptive window, a few subjects per tick.
 *
 * Chat is the only writer of the two summaries tables since the C-04 cutover: the writes are plain
 * calls, no authority gate. The job itself is off unless config.ai.enabled (CHAT_AI_ENABLED=1) —
 * off in development and the test harness, like Chat's other background jobs.
 */
'use strict';

const config = require('../config');
const db = require('../db/database');
const aiClient = require('./client');
const extractive = require('./extractive');
const { createHash } = require('node:crypto');
const globalTimeline = require('../chat/global-timeline');
const consent = require('../net/consent');
const memory = require('../rooms/memory');
const forgetWords = require('./forget-words');
const { liveChannelOn } = require('../archive/chat-eligibility');
// A person's note made before a Live channel they wrote in went out is none, to readers and to the job (out-channel-notes.js).
const outNotes = require('./out-channel-notes');
// Somebody's hard moment is not content: every note reads its lines through hard.leaveOut, and an answer that speaks of it
// all the same (hard.checked) is not saved (server/ai/hard-moments.js).
const hard = require('./hard-moments');

// ── Tunables (Live's) ────────────────────────────────────────────────────────
const TICK_MS = config.ai.tickMs;

const GLOBAL_MSG_THRESHOLD = 100;               // refresh once this many new msgs pile up
const GLOBAL_MIN_INTERVAL_MS = 5 * 60 * 1000;   // never more often than this (flood guard)
const GLOBAL_MAX_AGE_MS = 30 * 60 * 1000;       // ...but refresh at least this often if any new

const USER_MSG_THRESHOLD = 15;                  // per-user refresh trigger
const USER_MAX_PER_TICK = 2;                    // cap LLM calls per tick
const USER_PASS_EVERY_MS = 3 * 60 * 1000;       // throttle the (heavier) user discovery scan
const USER_STALE_MS = 24 * 60 * 60 * 1000;      // refresh a lagging user at least daily
const USER_DISCOVERY_LOOKBACK_DAYS = 14;        // bound the discovery GROUP BY
const USER_PASS_CHECKS = 100;                   // people one pass may look at, most of them found with nothing to read

// Rooms and Live channels (plan 2026-11-10, part 2): the same one-room summary, one or two rooms per
// pass, and only when there were new messages — the summary is a room's read, not a site-wide one.
const ROOM_MSG_THRESHOLD = 20;                  // a room refreshes once this many new messages pile up
const ROOM_MAX_PER_TICK = 1;                    // cap LLM calls per pass (rooms can be many)
const ROOM_PASS_EVERY_MS = 3 * 60 * 1000;        // same cadence as the per-chatter scan
const ROOM_STALE_MS = 24 * 60 * 60 * 1000;      // ...and at least daily for a quiet room
const ROOM_BATCH = 120;                         // newest messages a room summary reads
const CHANNEL_MSG_THRESHOLD = 30;               // Live channel chats: same rules, a slightly higher bar
const CHANNEL_MAX_PER_TICK = 1;

const WINDOW_TARGET_MESSAGES = 300;             // adaptive-window sizing target
const MAX_BATCH_MESSAGES = 300;                 // token cap per call
const WINDOW_MIN_MS = 30 * 60 * 1000;           // overview window is never shorter than 30 min
const WINDOW_MAX_MS = 14 * 24 * 60 * 60 * 1000; // ...nor longer than 14 days
const MEMORY_MAX_CHARS = 1600;
const USER_MEMORY_MAX_CHARS = 1200;
const TIMELINE_MAX = 40;
const MSG_MAX_CHARS = 220;

// OpenVibe.AI workflows for these summaries. Under the `chat` namespace, which is what Network
// grants Chat (ai.run.create/ai.run.read, namespace chat.*); the equivalents in AI today are
// live.chat.global / live.chat.profile, unreachable with Chat's token (see README, For Opus).
const WORKFLOW_GLOBAL = 'chat.global';
const WORKFLOW_PROFILE = 'chat.profile';

let _running = false;
let _timer = null;
let _tickInFlight = false;
let _lastUserPass = 0;
let _lastRoomPass = 0;

// ── Small utils ──────────────────────────────────────────────────────────────
// DB timestamps are UTC 'YYYY-MM-DD HH:MM:SS' (ov_now()). Match that format.
function _sqlTime(d) { return new Date(d).toISOString().slice(0, 19).replace('T', ' '); }
function _parseSqlTime(s) { return s ? new Date(String(s).replace(' ', 'T') + 'Z').getTime() : 0; }
function _clip(str, n) { str = (str == null ? '' : String(str)).trim(); return str.length > n ? str.slice(0, n) : str; }

/** Messages as data for OpenVibe.AI's chat templates (WS-O task 2). */
function _msgData(rows, { includeChannel = false, sources, now = 0 } = {}) {
    return rows.slice(-MAX_BATCH_MESSAGES).map((r) => {
        const source = sources?.get(Number(r.id));
        let where = null;
        if (includeChannel) where = source?.where ?? (r.is_global ? 'global' : r.channel_username ? `#${r.channel_username}` : r.stream_id ? 'stream' : null);
        const t = now ? _parseSqlTime(r.timestamp || r.created_at) : 0;
        return {
            ...(source ? { message_id: Number(r.id) } : {}),
            mins_ago: t ? Math.max(0, Math.round((now - t) / 60000)) : null, where: where ? String(where).slice(0, 80) : null,
            author: String(r.username || (r.user_id ? `user#${r.user_id}` : 'anon')).slice(0, 80),
            kind: source?.kind === 'clip' ? 'clip' : r.message_type && r.message_type !== 'chat' ? String(r.message_type).slice(0, 40) : null,
            text: _clip(r.message, MSG_MAX_CHARS),
        };
    });
}

function _windowLabel(ms) {
    const min = Math.round(ms / 60000);
    if (min < 90) return min <= 60 ? 'past hour' : `past ${min} min`;
    const hrs = Math.round(ms / 3600000);
    if (hrs < 36) return `past ${hrs} hours`;
    const days = Math.max(1, Math.round(ms / 86400000));
    return `past ${days} day${days === 1 ? '' : 's'}`;
}

// Stamp raw model additions into {ts,label,detail}, skipping placeholders.
function _stampAdditions(additions, fallbackTs, nowMs) {
    const now = nowMs || Date.now();
    const out = [];
    for (const a of (Array.isArray(additions) ? additions : [])) {
        const label = _clip(a && (a.label || a.title), 80);
        if (!label || _isPlaceholder(label)) continue;
        let ts = fallbackTs;
        const mins = Number(a && a.mins_ago);
        if (Number.isFinite(mins) && mins >= 0 && mins <= 43200) ts = _sqlTime(now - mins * 60000);
        const messageId = a && a.message_id != null && Number.isFinite(Number(a.message_id)) ? Number(a.message_id) : null;
        out.push({
            ts, label, detail: _clip(a.detail || a.description || '', 240),
            kind: _clip(a && a.kind ? a.kind : 'moment', 20), message_id: messageId,
        });
    }
    return out;
}
function _readTimeline(json) {
    try { return _cleanTimeline(JSON.parse(json || '[]')); } catch { return []; }
}
function _serializeTimeline(events) {
    events.sort((x, y) => _parseSqlTime(x.ts) - _parseSqlTime(y.ts));
    return JSON.stringify(events.slice(-TIMELINE_MAX));
}
function _mergeTimeline(priorJson, additions, fallbackTs, nowMs) {
    return _mergeStamped(priorJson, _stampAdditions(additions, fallbackTs, nowMs));
}
function _mergeStamped(priorJson, stamped, keep = (x) => x) {
    return _serializeTimeline(keep([..._readTimeline(priorJson), ...stamped]));
}
function _isPlaceholder(s) { return /^(short title|one sentence|label|title|detail|\.\.\.)$/i.test(String(s || '').trim()); }
function _cleanTimeline(arr) {
    if (!Array.isArray(arr)) return [];
    return arr
        .filter(t => t && t.label && !_isPlaceholder(t.label) && !hard.speaksOf(t.label) && !hard.speaksOf(t.detail))
        .sort((a, b) => _parseSqlTime(a.ts) - _parseSqlTime(b.ts));
}

// The words people keep coming back to in the window: a topic with how many messages mentioned it.
// Extractive so the room read has topics even when the model wrote only prose.
const TOPIC_STOP = new Set(('the and for that this with you your are was were have has had not but all can '
    + 'just from they them their there here what when who how why will would could should about into over than then '
    + 'its it\'s i\'m dont don\'t im ive you\'re your\'re hes shes theyre we\'re thats whats lets get got like one '
    + 'now out up off too very really some any more most much many also only even still back well good bad lol lmao '
    + 'yeah yes nope ok okay hi hello hey thanks thank please bro dude guys guy chat room message messages people').split(' '));
function _topics(rows, limit = 8) {
    const counts = new Map();
    for (const r of rows || []) {
        const text = String((r && r.message) || '').toLowerCase()
            .replace(/https?:\/\/\S+/g, ' ')
            .replace(/:[a-z0-9_+-]+:/g, ' ')
            .replace(/@[a-z0-9_.-]+/g, ' ');
        for (const m of text.matchAll(/[a-z][a-z'’-]{2,}/g)) {
            const word = m[0].replace(/['’-]+$/g, '');
            if (word.length < 3 || TOPIC_STOP.has(word)) continue;
            counts.set(word, (counts.get(word) || 0) + 1);
        }
    }
    return [...counts.entries()]
        .filter(([, count]) => count >= 2)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, limit)
        .map(([label, count]) => ({ label: _clip(label, 40), count }));
}
/** How many different people wrote in the window (one per signed-in author, else per name). */
function _people(rows) {
    const seen = new Set();
    for (const r of rows || []) {
        const key = r && (r.user_id ? `u:${r.user_id}` : r.username ? `n:${String(r.username).toLowerCase()}` : null);
        if (key) seen.add(key);
    }
    return seen.size;
}

// Chat is the only writer of the two summaries tables since the C-04 cutover: no authority gate.

function sourceStamp(row, context = globalTimeline.sourceContext(row)) {
    const fields = [row.message, row.username, row.subject_id, row.edited_at];
    if (context.kind !== 'ai' || context.where !== 'global') fields.push(context.kind, context.where, context.href);
    return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

async function getVerifiedGlobalSummary() {
    const row = await db.getChatAiSummary('global', 0, 'global');
    if (!row) return null;
    let stamps;
    try { stamps = JSON.parse(row.global_sources_json || '[]'); } catch { stamps = []; }
    if (!Array.isArray(stamps)) stamps = [];
    const sources = await db.getPublicGlobalTimelineSources(stamps.map(([id]) => id));
    const eligible = new Map((await consent.roomRows(sources.filter(globalTimeline.sourceOk))).map(source => [Number(source.id), sourceStamp(source)]));
    if (stamps.length && stamps.every(([id, stamp]) => eligible.get(id) === stamp)) return row;
    return { ...row, overview: '', memory_json: '', topics_json: '[]', people: 0, message_count: 0, window_message_count: 0 };
}

// A global, room or channel summary's write: one transaction under the summary's lock (server/ai/forget-words.js). The
// words of a line taken out of the log while the AI was answering are dropped here, and the timeline is merged onto the
// summary as it is now, so a removal that came in meanwhile is not undone. Answers the memory as kept.
//
// It writes only if every line it read may still be read: a person may have turned AI off meanwhile, a proven relayed name
// its notes, or a channel's owner taken the channel out of the log. The rows are read again first, in this transaction, the relayed names' claims FOR SHARE (a choice saved now waits
// for it to end; a removal takes the claim before the summary too, so the order is the same). A row gone, or a read that
// failed, writes nothing and answers null: the next pass reads without it.
// events: a pass may narrow the new moments first (Global keeps only those that cite one of the lines it read).
// prior: the summary as the run read it, when the AI was handed its memory and moments (a room's or a channel's run). If it
// was emptied or written again since (server/ai/forget-room.js empties a channel summary that read a channel taken out of the
// log; another run may have saved meanwhile), the answer may echo words that are gone now: nothing is written, and the next
// run starts from the summary as it is. A relayed name turned Off is scrubbed out of the row without writing it again
// (server/ai/relay-notes.js forgetShared): what was taken out of it since is dropped from the answer and the kept memory.
async function _saveSummary(scope, subjectId, window, { rows, startedAt, parsed, priorMemory, prior = null, now, newCount, fields, events = (x) => x }) {
    const nowIso = _sqlTime(now);
    return await db.transaction(async () => {
        if ((await consent.roomRows(rows, { lock: true })).length !== rows.length) return null;
        const forgot = await forgetWords.guard(db, scope, subjectId, { readIds: rows.map((r) => r.id), startedAt });
        // Under the summary's lock: a line of an OpenVibe.Live channel its owner took out while the AI was answering writes
        // nothing (the press empties the channel's summary under this lock, server/archive/mine.js forgetChannelAi).
        if (scope !== 'room' && await db.get(`SELECT 1 AS out FROM chat_messages cm WHERE cm.id = ANY(?) AND NOT ${liveChannelOn('cm')} LIMIT 1`,
            [rows.map((r) => Number(r.id)).filter(Number.isSafeInteger)])) return null;
        // A channel taken out of the log while the AI answered (server/ai/forget-room.js): what it read there is not kept. A
        // chat copy whose log line has not come yet matches nothing here; the worker forgets it once the log line comes.
        if (scope !== 'room' && await require('./forget-room').readOut(db, rows)) return null;
        const fresh = await db.getChatAiSummary(scope, subjectId, window);
        if (prior && (!fresh || Number(fresh.last_message_id || 0) < Number(prior.last_message_id || 0)
            || String(fresh.updated_at) !== String(prior.updated_at))) return null;
        const gone = forgetWords.takenOut(prior, fresh);
        const g = gone ? { text: (s) => gone.text(forgot.text(s)), timeline: (a) => gone.timeline(forgot.timeline(a)) } : forgot;
        // What was taken out of the row since the read (gone) is looked for in the answer's new moments only: the row as it
        // is now was scrubbed already, and a moment it kept (one sharing a removed moment's detail) stays.
        const added = g.timeline(events(_stampAdditions(parsed.timeline, nowIso, now)));
        const learned = g.text(parsed.memory || '');
        await db.addChatTimelineEvents(scope, subjectId, added);
        await db.upsertChatAiSummary({
            scope, subject_id: subjectId, window,
            overview: _clip(g.text(parsed.recent_overview || ''), 2000),
            memory_json: _clip(learned || g.text(priorMemory), MEMORY_MAX_CHARS),
            timeline_json: _mergeStamped(fresh ? fresh.timeline_json : '[]', added, forgot.timeline),
            message_count: (fresh ? (fresh.message_count || 0) : 0) + newCount,
            window_message_count: rows.length,
            window_end: nowIso,
            people: _people(rows),
            topics_json: JSON.stringify(_topics(rows)),
            ...fields,
        });
        return learned;
    });
}

// What a room's or a channel's summary may read of its window. Every line left out (people who turned AI off, relayed names
// whose notes are off): nothing goes to the AI, and the window counts as read up to lastId, or the discovery would pick this
// one again every pass (newest first, one a pass) and no other room or channel would be summarised. The summary itself stays
// as it was. A read that fails is not "every line left out": null, nothing read, nothing marked.
async function _readable(scope, subjectId, raw, lastId) {
    let rows;
    try { rows = await consent.roomRows(hard.leaveOut(raw), { strict: true }); } catch { return null; }
    if (!rows.length && Number(lastId) > 0) {
        await db.run(`INSERT INTO chat_ai_summaries (scope, subject_id, "window", last_message_id) VALUES (?, ?, 'rolling', ?)
            ON CONFLICT (scope, subject_id, "window") DO UPDATE SET last_message_id = GREATEST(chat_ai_summaries.last_message_id, excluded.last_message_id)`,
            [scope, subjectId, Number(lastId)]);
    }
    return rows;
}

// ── GLOBAL ───────────────────────────────────────────────────────────────────
async function _refreshGlobalNotices() {
    // Page only recording notices, outside the model's token and cadence
    // limits. This offset is only for this pass; the index is the durable
    // receipt, so late commits, skipped visibility and failures are retried.
    let after = 0;
    for (;;) {
        const batch = await db.getUnrecordedGlobalNotices(after);
        if (!batch.length) return;
        const additions = [];
        for (const row of await consent.roomRows(batch)) {
            const saved = globalTimeline.savedBroadcast(row);
            if (saved) additions.push({
                ts: row.timestamp, label: saved.title, detail: saved.sub, kind: 'save', message_id: Number(row.id),
            });
        }
        await db.addChatTimelineEvents('global', 0, additions);
        after = Number(batch[batch.length - 1].id);
    }
}

async function _refreshGlobal() {
    const startedAt = Date.now();
    const prior = await db.getChatAiSummary('global', 0, 'global');
    const hw = prior ? (prior.last_message_id || 0) : 0;
    const maxId = await db.getMaxChatMessageId();
    const newCount = maxId > hw ? await db.countChatMessagesSince(hw, null, { publicGlobal: true }) : 0;
    if (newCount === 0) return false;

    const ageMs = prior && prior.updated_at ? (Date.now() - _parseSqlTime(prior.updated_at)) : Infinity;
    if (ageMs < GLOBAL_MIN_INTERVAL_MS) return false;
    if (newCount < GLOBAL_MSG_THRESHOLD && ageMs < GLOBAL_MAX_AGE_MS) return false;

    const now = Date.now();
    const nthTs = await db.getNthRecentChatTs(WINDOW_TARGET_MESSAGES, null, { publicGlobal: true });
    let startMs = nthTs ? _parseSqlTime(nthTs) : (now - WINDOW_MAX_MS);
    startMs = Math.min(startMs, now - WINDOW_MIN_MS);
    startMs = Math.max(startMs, now - WINDOW_MAX_MS);
    const windowStart = _sqlTime(startMs);
    const windowLabel = _windowLabel(now - startMs);

    // The room's own summary reads its public messages, leaving out the people who turned AI off for their chat
    // (consent.roomRows, 2026-11-13; it read only those who allowed AI training, so it read nobody and the room's line
    // was three days old). A person's own profile still asks Network for consent (filterRows, below).
    const batch = await db.getChatMessagesForAi({ sinceTs: windowStart, order: 'desc', limit: MAX_BATCH_MESSAGES, publicGlobal: true });
    const rows = await consent.roomRows(hard.leaveOut(batch).filter(globalTimeline.sourceOk));
    if (!rows.length) return false;
    const chatRows = rows.filter(row => row.message_type !== 'system' && row.source_platform !== 'ai');
    const sources = new Map(chatRows.map(row => [Number(row.id), globalTimeline.sourceContext(row)]));
    let parsed = {};
    if (chatRows.length) {
        parsed = hard.checked(await aiClient.structured(WORKFLOW_GLOBAL, {
            window_label: windowLabel, prior_memory: '', recent_labels: [],
            messages: _msgData(chatRows, { includeChannel: true, sources, now }),
        })) || hard.checked(extractive.globalFrom(chatRows, {
            windowLabel, priorMemory: '', now, kindFor: row => sources.get(Number(row.id)).kind,
        })) || {};
    }

    // The overview and the moments come from chatRows only: those are the lines that must still be readable at the write.
    // The Global timeline lives in chat_timeline_events (server/chat/global-timeline.js), so the row keeps none of its own.
    const learned = await _saveSummary('global', 0, 'global', {
        rows: chatRows, startedAt, parsed, priorMemory: '', now, newCount,
        events: (stamped) => stamped.flatMap(event => {
            const source = sources.get(event.message_id);
            return source ? [{ ...event, kind: source.kind }] : [];
        }),
        fields: {
            timeline_json: '[]',
            global_sources_json: JSON.stringify(chatRows.map(row => [Number(row.id), sourceStamp(row, sources.get(Number(row.id)))])),
            message_count: chatRows.length,
            last_message_id: maxId, window_label: windowLabel, window_start: windowStart,
        },
    });
    if (learned === null) return false;
    console.log(`[ChatAI] global refreshed (${newCount} new, ${rows.length} read, window=${windowLabel})`);
    return true;
}

// ── ROOMS AND LIVE CHANNELS (plan 2026-11-10, part 2) ───────────────────────
// One room's rolling picture, from the room's own newest messages. The same engine, prompt and budget
// rules as Global, capped to a room or two a pass. Only people who allowed AI use of their messages are
// read (network.consent@1), exactly as Global.
function _newSince(rows, prior) {
    const hw = prior ? (Number(prior.last_message_id) || 0) : 0;
    return (rows || []).reduce((n, r) => n + (Number(r.id) > hw ? 1 : 0), 0);
}
function _windowOf(rows, now) {
    const first = rows[0] && (rows[0].created_at || rows[0].timestamp);
    const ms = Math.max(60_000, now - _parseSqlTime(first || now));
    return { label: _windowLabel(ms), start: _sqlTime(now - ms) };
}

async function _refreshRoom(room) {
    const startedAt = Date.now();
    const prior = await db.getChatAiSummary('room', room.id, 'rolling');
    const raw = await db.getRoomMessagesForAi({ roomId: room.id, limit: ROOM_BATCH });
    if (!raw.length) return false;
    const rows = await _readable('room', room.id, raw, Number(room.max_id) || raw[raw.length - 1].id);
    if (!rows || !rows.length) return false;
    const now = Date.now();
    const { label: windowLabel, start: windowStart } = _windowOf(rows, now);
    // The room's memory is part of what the summariser reads: standing facts from earlier summaries.
    const shared = await memory.forPrompt(room).catch(() => '');
    const priorMemory = hard.cleanText([prior ? (prior.memory_json || '') : '', shared].filter(Boolean).join('\n'));
    let priorTl = [];
    try { priorTl = JSON.parse(prior ? (prior.timeline_json || '[]') : '[]'); } catch { priorTl = []; }

    let parsed = await aiClient.structured(WORKFLOW_GLOBAL, {
        window_label: windowLabel, prior_memory: _clip(priorMemory, MEMORY_MAX_CHARS),
        recent_labels: priorTl.slice(-8).map(t => _clip(t.label, 200)).filter(l => l && !hard.speaksOf(l)),
        messages: _msgData(rows, { now }),
    });
    parsed = hard.checked(parsed) || hard.checked(extractive.globalFrom(rows, { windowLabel, priorMemory, now })) || {};
    if (!parsed) return false;

    const newCount = _newSince(rows, prior);
    const learned = await _saveSummary('room', room.id, 'rolling', {
        rows, startedAt, parsed, priorMemory, prior, now, newCount,
        fields: { last_message_id: Number(room.max_id) || (rows[rows.length - 1] || {}).id || 0, window_label: windowLabel, window_start: windowStart },
    });
    if (learned === null) return false;
    // Keep what the summary learned about the room, with the messages it came from. A removed entry is not
    // recreated (memory.remember skips known and removed text). The words of a line taken out meanwhile are not kept.
    let remembered = 0;
    if (learned) {
        remembered = await memory.remember(room, {
            memory: learned,
            source_message_ids: rows.slice(-30).map((r) => r.id),
            source_subjects: [...new Set(rows.map((r) => r.subject_id).filter(Boolean))],
            confidence: 45,
        }).catch((e) => { console.warn(`[ChatAI] room ${room.slug} memory:`, e.message); return 0; });
    }
    console.log(`[ChatAI] room ${room.slug} refreshed (${newCount} new, ${rows.length} read, ${remembered} remembered, window=${windowLabel})`);
    return true;
}

async function _roomPass() {
    const staleCutoff = _sqlTime(Date.now() - ROOM_STALE_MS);
    const sinceTs = _sqlTime(Date.now() - USER_DISCOVERY_LOOKBACK_DAYS * 86400000);
    let candidates = [];
    try { candidates = await db.getRoomsNeedingInsight({ threshold: ROOM_MSG_THRESHOLD, staleCutoffIso: staleCutoff, sinceTs, limit: ROOM_MAX_PER_TICK }); }
    catch (e) { console.warn('[ChatAI] room discovery failed:', e.message); return; }
    for (const room of candidates) {
        try { await _refreshRoom(room); }
        catch (e) { console.warn(`[ChatAI] room ${room.slug} refresh failed:`, e.message); }
    }
}

async function _refreshChannel(channel) {
    const subjectId = Number(channel.channel_id);
    if (!subjectId) return false;
    const startedAt = Date.now();
    const prior = await db.getChatAiSummary('channel', subjectId, 'rolling');
    const raw = await db.getChannelMessagesForAi({ channelUserId: subjectId, limit: ROOM_BATCH });
    if (!raw.length) return false;
    const rows = await _readable('channel', subjectId, raw, Number(channel.max_id) || raw[raw.length - 1].id);
    if (!rows || !rows.length) return false;
    const now = Date.now();
    const { label: windowLabel, start: windowStart } = _windowOf(rows, now);
    const priorMemory = hard.cleanText(prior ? (prior.memory_json || '') : '');
    let priorTl = [];
    try { priorTl = JSON.parse(prior ? (prior.timeline_json || '[]') : '[]'); } catch { priorTl = []; }

    let parsed = await aiClient.structured(WORKFLOW_GLOBAL, {
        window_label: windowLabel, prior_memory: _clip(priorMemory, MEMORY_MAX_CHARS),
        recent_labels: priorTl.slice(-8).map(t => _clip(t.label, 200)).filter(l => l && !hard.speaksOf(l)),
        messages: _msgData(rows, { now }),
    });
    parsed = hard.checked(parsed) || hard.checked(extractive.globalFrom(rows, { windowLabel, priorMemory, now })) || {};
    if (!parsed) return false;

    const newCount = _newSince(rows, prior);
    const learned = await _saveSummary('channel', subjectId, 'rolling', {
        rows, startedAt, parsed, priorMemory, prior, now, newCount,
        fields: { last_message_id: Number(channel.max_id) || (rows[rows.length - 1] || {}).id || 0, window_label: windowLabel, window_start: windowStart },
    });
    if (learned === null) return false;
    console.log(`[ChatAI] channel ${subjectId} refreshed (${newCount} new, ${rows.length} read, window=${windowLabel})`);
    return true;
}

async function _channelPass() {
    const staleCutoff = _sqlTime(Date.now() - ROOM_STALE_MS);
    const sinceTs = _sqlTime(Date.now() - USER_DISCOVERY_LOOKBACK_DAYS * 86400000);
    let candidates = [];
    try { candidates = await db.getChannelsNeedingInsight({ threshold: CHANNEL_MSG_THRESHOLD, staleCutoffIso: staleCutoff, sinceTs, limit: CHANNEL_MAX_PER_TICK }); }
    catch (e) { console.warn('[ChatAI] channel discovery failed:', e.message); return; }
    for (const channel of candidates) {
        try { await _refreshChannel(channel); }
        catch (e) { console.warn(`[ChatAI] channel ${channel.channel_id} refresh failed:`, e.message); }
    }
}

// ── PER-USER ─────────────────────────────────────────────────────────────────
// A chatter read up to a line and found with nothing the profile may use (no line allowed for AI on Network) is marked in
// chat_ai_user_checks: the discovery leaves them out until they say a newer line or a day has passed, so however many of
// them there are they do not take the pass's slots from the people who allowed it. Kept in the table, not in memory, so
// no bound or restart lets them back in ahead of time. A mark that cannot be written only means they are read again.
async function _markUserChecked(uid, maxId) {
    try { await db.markChatAiUserChecked(uid, maxId); }
    catch (e) { console.warn(`[ChatAI] user ${uid} check not kept:`, e.message); }
}

// out.nothing: set when nothing was asked of the AI because there was nothing it may read (or Network could not say:
// out.unanswered as well).
async function _refreshUser(uid, maxId, out = {}) {
    // Off: none made. Only lines after the last forget (back from off, or a line removed on request): a removed line is never
    // read back in. A lookup that fails throws, so nothing is made then either.
    const notes = require('./person-memory');
    const began = await notes.notesFrom(uid);
    if (began.off) return false;
    const seen = await outNotes.read('user', uid);
    const prior = seen.prior;
    const now = Date.now();

    const dayStart = _sqlTime(now - 24 * 60 * 60 * 1000);
    let dayRows = await db.getChatMessagesForAi({ afterId: began.after, sinceTs: dayStart, userId: uid, order: 'asc', limit: MAX_BATCH_MESSAGES });
    let has24h = dayRows.length > 0;
    if (!dayRows.length) dayRows = await db.getChatMessagesForAi({ afterId: began.after, userId: uid, order: 'desc', limit: 80 });
    if (!dayRows.length) { out.nothing = true; await _markUserChecked(uid, maxId); return false; }

    // A personal profile is still AI training use: respect the same Network consent as the shared
    // summaries, and erase the cached profile if consent was withdrawn (or cannot be verified).
    // Only an answer marks them read: when Network could not be asked they are tried again next pass.
    const readUpTo = maxId || Number(dayRows[dayRows.length - 1].id) || 0;
    let answered = true;
    try { dayRows = await consent.filterRows(dayRows, { strict: true }); }
    catch { dayRows = []; answered = false; out.unanswered = true; }
    if (!dayRows.length) {
        out.nothing = true;
        await db.deleteChatAiSubjectMemory(uid);
        if (answered) await _markUserChecked(uid, readUpTo);
        return false;
    }
    // After the consent, so that a withdrawn one erases the profile also when every line here is left out.
    dayRows = hard.leaveOut(dayRows);
    if (!dayRows.length) { out.nothing = true; await _markUserChecked(uid, readUpTo); return false; }

    const uname = dayRows[dayRows.length - 1].username || `user#${uid}`;
    const priorMemory = hard.cleanText(prior ? (prior.memory_json || '') : '');
    const totalSeen = (prior ? (prior.message_count || 0) : 0);

    let parsed = await aiClient.structured(WORKFLOW_PROFILE, {
        subject_kind: 'user', name: _clip(uname, 120), recent_24h: has24h, seen: totalSeen, prior_memory: _clip(priorMemory, USER_MEMORY_MAX_CHARS),
        messages: _msgData(dayRows, { now }),
    });
    parsed = hard.checked(parsed) || hard.checked(extractive.profileFrom(dayRows, { name: uname, subjectKind: 'user', priorMemory, has24h, seen: totalSeen, now })) || {};
    if (!parsed) return false;

    const newCount = await db.countChatMessagesSince(prior ? (prior.last_message_id || 0) : 0, uid);
    const nowIso = _sqlTime(now);
    const _lastRow = dayRows[dayRows.length - 1] || {};
    const activityTs = _lastRow.timestamp || _lastRow.created_at || nowIso;
    const lastId = maxId || await db.getMaxChatMessageId();
    // A forget that came in while the AI wrote (a removal on request, off on /settings) wins: nothing is kept.
    // And nothing when a line it read, or the note it began from, is of a channel taken out of the log meanwhile.
    const kept = await notes.writeIfUnchanged(uid, began, async () => await outNotes.mayWrite('user', uid, seen, dayRows) && db.upsertChatAiSummary({
        scope: 'user', subject_id: uid, window: 'rolling',
        overview: JSON.stringify({
            today: _clip(parsed.overview_24h || '', 1200),
            alltime: _clip(parsed.overview_alltime || '', 1200),
            has_24h: has24h,
        }),
        memory_json: _clip(parsed.memory || priorMemory, USER_MEMORY_MAX_CHARS),
        timeline_json: _mergeTimeline(prior ? prior.timeline_json : '[]', parsed.timeline, activityTs, now),
        message_count: totalSeen + newCount,
        window_message_count: dayRows.length,
        last_message_id: lastId,
        window_label: has24h ? 'past 24h' : 'recent',
        window_start: has24h ? dayStart : null,
        window_end: nowIso,
    }));
    if (!kept) return false;
    console.log(`[ChatAI] user ${uid} (${uname}) refreshed (${newCount} new, 24h=${has24h})`);
    return true;
}

async function _userPass() {
    const staleCutoff = _sqlTime(Date.now() - USER_STALE_MS);
    const sinceTs = _sqlTime(Date.now() - USER_DISCOVERY_LOOKBACK_DAYS * 86400000);
    let candidates = [];
    // USER_MAX_PER_TICK caps the profiles asked of the AI; a person found with nothing it may read asks nothing of it, so
    // they do not use up a slot: the pass goes on down the list (marked, they are not picked again), within USER_PASS_CHECKS.
    try {
        candidates = await db.getUsersNeedingChatAi({ threshold: USER_MSG_THRESHOLD, staleCutoffIso: staleCutoff, sinceTs, limit: USER_PASS_CHECKS });
    } catch (e) { console.warn('[ChatAI] user discovery failed:', e.message); return; }
    let asked = 0;
    for (const c of candidates) {
        if (asked >= USER_MAX_PER_TICK) break;
        if (!c.uid) continue;
        const out = {};
        try { await _refreshUser(c.uid, c.max_id, out); }
        catch (e) { console.warn(`[ChatAI] user ${c.uid} refresh failed:`, e.message); }
        if (out.unanswered) break;   // Network cannot be asked now: the rest wait for the next pass
        if (!out.nothing) asked++;
    }
}

// ── PER RELAY-USER (external platform chatters bridged in) ────────────────────
async function _refreshRelayUser(ru) {
    // Off on /logs/mine (server/ai/relay-notes.js): none made. A lookup that fails throws, so nothing is made then either.
    // Back from off: only the lines after that (since), none said while it was off.
    const notes = require('./relay-notes');
    const began = await notes.stateOf(ru.platform, ru.username);
    if (began.notes === 'off') return false;
    // Read before the notes and the lines: a removal of the name's lines after this point makes the write below a no-op.
    // Every row of the name counts (each spelling of its platform: a removal recorded under 'youtube' holds for a 'yt' row).
    const cutoff = await db.getRelayNotesCutoff(ru.platform, ru.username);
    if (!cutoff) return false;
    const { notesFrom, forgets } = cutoff;
    const seen = await outNotes.read('relay', ru.id);
    const prior = seen.prior;
    const now = Date.now();
    const dayStart = _sqlTime(now - 24 * 60 * 60 * 1000);

    let dayRows = await db.getRelayChatMessagesForAi({ platform: ru.platform, rawUsername: ru.username, sinceTs: dayStart, afterTs: began.since, notesFrom, order: 'asc', limit: MAX_BATCH_MESSAGES });
    let has24h = dayRows.length > 0;
    if (!dayRows.length) dayRows = await db.getRelayChatMessagesForAi({ platform: ru.platform, rawUsername: ru.username, afterTs: began.since, notesFrom, order: 'desc', limit: 80 });
    dayRows = hard.leaveOut(dayRows);
    if (!dayRows.length) return false;

    const uname = ru.display_name || ru.username;
    const priorMemory = hard.cleanText(prior ? (prior.memory_json || '') : '');

    let parsed = await aiClient.structured(WORKFLOW_PROFILE, {
        subject_kind: 'relay', name: _clip(uname, 120), platform: _clip(ru.platform, 40), recent_24h: has24h, prior_memory: _clip(priorMemory, USER_MEMORY_MAX_CHARS),
        messages: _msgData(dayRows, { now }),
    });
    parsed = hard.checked(parsed) || hard.checked(extractive.profileFrom(dayRows, { name: uname, subjectKind: 'relay', priorMemory, has24h, seen: ru.message_count || 0, now })) || {};
    if (!parsed) return false;

    const nowIso = _sqlTime(now);
    const written = await db.upsertRelayChatAiSummary(forgets, {
        scope: 'relay', subject_id: ru.id, window: 'rolling',
        overview: JSON.stringify({
            today: _clip(parsed.overview_24h || '', 1200),
            alltime: _clip(parsed.overview_alltime || '', 1200),
            has_24h: has24h,
        }),
        memory_json: _clip(parsed.memory || priorMemory, USER_MEMORY_MAX_CHARS),
        timeline_json: _mergeTimeline(prior ? prior.timeline_json : '[]', parsed.timeline, nowIso, now),
        message_count: ru.message_count || 0,
        window_message_count: dayRows.length,
        last_message_id: await db.getMaxChatMessageId(),
        window_label: has24h ? 'past 24h' : 'recent',
        window_start: has24h ? dayStart : null,
        window_end: nowIso,
    }, { readOut: () => require('./forget-room').readOut(db, dayRows), mayWrite: () => outNotes.mayWrite('relay', ru.id, seen, dayRows) });
    // readOut: a chat copy it read whose log line came meanwhile, of a channel taken out of the log (server/ai/forget-room.js),
    // was readable only because its log line had not come yet; those notes are not kept either. mayWrite: nor when a line it
    // read, or the notes it began from, is of an OpenVibe.Live channel taken out meanwhile (server/ai/out-channel-notes.js).
    if (!written) return false;   // the name's lines were taken out of the log meanwhile: these notes are not kept
    // Turned off while the AI wrote, or off and back again (a new since: this write read lines and notes from before the off):
    // the owner's delete may have run before this write, so delete again.
    const ended = await notes.stateOf(ru.platform, ru.username);
    if (ended.notes === 'off' || ended.since !== began.since) { await notes.forget(ru.platform, ru.username); return false; }
    console.log(`[ChatAI] relay ${ru.platform}:${ru.username} refreshed (24h=${has24h}, ${dayRows.length} msgs)`);
    return true;
}

async function _relayPass() {
    const lookbackIso = _sqlTime(Date.now() - USER_DISCOVERY_LOOKBACK_DAYS * 86400000);
    let candidates = [];
    try { candidates = await db.getRelayUsersNeedingChatAi({ lookbackIso, threshold: 8, limit: USER_MAX_PER_TICK }); }
    catch (e) { console.warn('[ChatAI] relay discovery failed:', e.message); return; }
    for (const ru of candidates) {
        if (!ru.id) continue;
        try { await _refreshRelayUser(ru); }
        catch (e) { console.warn(`[ChatAI] relay ${ru.id} refresh failed:`, e.message); }
    }
}

// ── PER ANON (not-logged-in chatters, keyed by their stable anon_id) ──────────
async function _refreshAnon(anonId) {
    const subjectId = db.anonSubjectId(anonId);
    if (!subjectId) return false;
    const seen = await outNotes.read('anon', subjectId);
    const prior = seen.prior;
    const now = Date.now();
    const dayStart = _sqlTime(now - 24 * 60 * 60 * 1000);

    let dayRows = await db.getAnonChatMessagesForAi({ anonId, sinceTs: dayStart, order: 'asc', limit: MAX_BATCH_MESSAGES });
    let has24h = dayRows.length > 0;
    if (!dayRows.length) dayRows = await db.getAnonChatMessagesForAi({ anonId, order: 'desc', limit: 80 });
    dayRows = hard.leaveOut(dayRows);
    if (!dayRows.length) return false;

    const priorMemory = hard.cleanText(prior ? (prior.memory_json || '') : '');
    let parsed = await aiClient.structured(WORKFLOW_PROFILE, {
        subject_kind: 'anon', name: _clip(anonId, 120), recent_24h: has24h, prior_memory: _clip(priorMemory, USER_MEMORY_MAX_CHARS),
        messages: _msgData(dayRows, { now }),
    });
    parsed = hard.checked(parsed) || hard.checked(extractive.profileFrom(dayRows, { name: anonId, subjectKind: 'anon', priorMemory, has24h, seen: 0, now })) || {};
    if (!parsed) return false;

    const nowIso = _sqlTime(now);
    // Under the profile's lock, as a delete takes it (server/db/database.js _forgetDeleted): a line it read deleted or of a
    // channel taken out while the AI wrote, or the profile it started from forgotten meanwhile, writes nothing.
    const kept = await db.transaction(async () => {
        await forgetWords.lock(db, 'anon', subjectId);
        const gone = await db.get('SELECT 1 AS gone FROM chat_messages WHERE id = ANY(?) AND (is_deleted = 1 OR ai_forgotten_at IS NOT NULL OR archive_removed_at IS NOT NULL) LIMIT 1',
            [dayRows.map((r) => Number(r.id))]);
        if (gone || !(await outNotes.mayWrite('anon', subjectId, seen, dayRows))) return false;
        await db.upsertChatAiSummary({
            scope: 'anon', subject_id: subjectId, window: 'rolling',
            overview: JSON.stringify({
                today: _clip(parsed.overview_24h || '', 1200),
                alltime: _clip(parsed.overview_alltime || '', 1200),
                has_24h: has24h,
            }),
            memory_json: _clip(parsed.memory || priorMemory, USER_MEMORY_MAX_CHARS),
            timeline_json: _mergeTimeline(prior ? prior.timeline_json : '[]', parsed.timeline, nowIso, now),
            message_count: dayRows.length,
            window_message_count: dayRows.length,
            last_message_id: await db.getMaxChatMessageId(),
            window_label: has24h ? 'past 24h' : 'recent',
            window_start: has24h ? dayStart : null,
            window_end: nowIso,
        });
        return true;
    });
    if (!kept) return false;
    console.log(`[ChatAI] anon ${anonId} refreshed (24h=${has24h}, ${dayRows.length} msgs)`);
    return true;
}

async function _anonPass() {
    const staleCutoff = _sqlTime(Date.now() - USER_STALE_MS);
    const sinceTs = _sqlTime(Date.now() - USER_DISCOVERY_LOOKBACK_DAYS * 86400000);
    let candidates = [];
    try {
        candidates = await db.getAnonsNeedingChatAi({ threshold: USER_MSG_THRESHOLD, staleCutoffIso: staleCutoff, sinceTs, limit: USER_MAX_PER_TICK });
    } catch (e) { console.warn('[ChatAI] anon discovery failed:', e.message); return; }
    for (const c of candidates) {
        if (!c.anon_id) continue;
        try { await _refreshAnon(c.anon_id); }
        catch (e) { console.warn(`[ChatAI] anon ${c.anon_id} refresh failed:`, e.message); }
    }
}

// ── Poller ───────────────────────────────────────────────────────────────────
async function _tick() {
    if (_tickInFlight) return;
    _tickInFlight = true;
    try {
        if (!config.ai.enabled) return;            // the job's switch (off in dev and tests)
        try { await outNotes.forgetOut(); }
        catch (e) { console.warn('[ChatAI] notes of a channel taken out not forgotten yet:', e.message); }
        try { await _refreshGlobalNotices(); }
        catch (e) { console.warn('[ChatAI] global recording notices failed:', e.message); }

        try { await _refreshGlobal(); }
        catch (e) { console.warn('[ChatAI] global refresh failed:', e.message); }

        // Rooms and Live channels (part 2): their own cadence, one or two a pass, only when new messages.
        if (Date.now() - _lastRoomPass >= ROOM_PASS_EVERY_MS) {
            _lastRoomPass = Date.now();
            await _roomPass();
            await _channelPass();
        }

        if (Date.now() - _lastUserPass >= USER_PASS_EVERY_MS) {
            _lastUserPass = Date.now();
            await _userPass();
            await _relayPass();
            await _anonPass();
        }
    } catch (e) {
        console.warn('[ChatAI] tick error:', e.message);
    } finally {
        _tickInFlight = false;
    }
}

// One-time: backfill the growing timeline log from the existing summary JSON.
async function _seedTimelineEvents() {
    try {
        if ((await db.getChatTimelineEvents({ scope: 'global', limit: 1 }) || []).length) return;
        const row = await db.getChatAiSummary('global', 0, 'global');
        if (!row) return;
        let tl = []; try { tl = JSON.parse(row.timeline_json || '[]'); } catch { tl = []; }
        const cleaned = _cleanTimeline(tl);
        if (cleaned.length) { await db.addChatTimelineEvents('global', 0, cleaned); console.log(`[ChatAI] Seeded ${cleaned.length} timeline event(s)`); }
    } catch { /* */ }
}

function start() {
    if (_running) return;
    if (!config.ai.enabled) return;               // off under the drill/test switches and in dev
    _running = true;
    _seedTimelineEvents().catch(() => {});
    _timer = setInterval(() => { _tick().catch(() => {}); }, TICK_MS);
    if (_timer.unref) _timer.unref();
    console.log('[AI] Chat-AI job started (global overview/timeline + per-chatter insights)');
}

function stop() {
    _running = false;
    if (_timer) { clearInterval(_timer); _timer = null; }
}

// ── Public read helpers (used by the routes) ─────────────────────────────────
function _parseOverviews(row) {
    let overviews = { today: '', alltime: '', has_24h: false };
    try { overviews = { ...overviews, ...JSON.parse(row.overview || '{}') }; } catch { /* */ }
    let timeline = [];
    try { timeline = _cleanTimeline(JSON.parse(row.timeline_json || '[]')); } catch { /* */ }
    return {
        overview_24h: overviews.today || '',
        overview_alltime: overviews.alltime || '',
        has_24h: !!overviews.has_24h,
        memory: row.memory_json || '',
        timeline,
        message_count: row.message_count || 0,
        updated_at: row.updated_at || null,
    };
}

async function getGlobalInsight() {
    const row = await getVerifiedGlobalSummary();
    if (!row) return null;
    const timeline = (await globalTimeline.browse({ limit: TIMELINE_MAX, legacy: true, paginate: false })).events.reverse();
    return {
        overview: row.overview || '',
        memory: row.memory_json || '',
        timeline,
        window_label: row.window_label || '',
        message_count: row.message_count || 0,
        window_message_count: row.window_message_count || 0,
        updated_at: row.updated_at || null,
    };
}

// A person's profile, as `viewerId` may see it: a stranger (null, the default) gets nothing when the notes are private or off.
async function getUserInsight(userId, { viewerId = null } = {}) {
    if (!(await require('./person-memory').shownTo(userId, viewerId))) return null;
    const row = await outNotes.shown('user', userId);
    return row ? _parseOverviews(row) : null;
}

async function getRelayUserInsight(relayId) {
    const row = await outNotes.shown('relay', relayId);
    return row ? _parseOverviews(row) : null;
}

async function getAnonInsight(anonId) {
    const row = await outNotes.shown('anon', db.anonSubjectId(anonId));
    return row ? _parseOverviews(row) : null;
}

module.exports = {
    start, stop, _tick, _msgData, _topics, _people, _refreshGlobal, _refreshRoom, _refreshChannel, _roomPass, _channelPass, _refreshUser, _userPass, _refreshRelayUser, _refreshAnon, WORKFLOW_GLOBAL,
    getGlobalInsight, getVerifiedGlobalSummary, _sourceStamp: sourceStamp, getUserInsight, getRelayUserInsight, getAnonInsight,
    WORKFLOW_PROFILE,
};
