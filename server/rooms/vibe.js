'use strict';
/**
 * Vibe, OpenVibe's assistant, on openvibe.chat (plan track K, 2026-10-24: "turn openvibe.chat into the main chat app").
 * A conversation with Vibe is a private room (rooms.assistant = 1, migrations/0015_vibe_chats.sql) that its person owns,
 * with one AI member, Vibe, who answers every message without being named (ai-members.js afterPost). Everything else is
 * a room's: messages, pictures, the live socket (join_room / room_message / room_ai_typing), the account export, and
 * deletion with the account (a room nobody else is in goes with its owner).
 *
 *   start(user, text)          → { room, message }: a new chat named after its first message, the message posted
 *   createRoom(user, title)    → the new chat's room row, nothing posted yet (a chat that starts with a picture)
 *   erase(roomId)              the chat and everything in it, at once (a first picture Pics refused)
 *   list(user, { limit })      → the person's chats, the latest conversation first
 *   search(user, q, { limit }) → those whose name or a message holds q (ignoring case), each with its newest hit
 *   ownChat(slug, user)        → the room when it is one of `user`'s Vibe chats, else null
 *   rename(room, user, name)   → the room
 *   remove(room, user)         → the chat and its messages are deleted (not archived: it was the person's own)
 *   retry(room, user)          → { removed }: "Try again": Vibe's last answer goes and it answers the person's last
 *                                message anew (in the background, like any answer; it counts against the allowance)
 *   repliesToday(user) / countReply(user)   the person's answers from Vibe this UTC day, across all their chats
 *   engineOf(user) → { own, label }; setEngine(user, own) → the same: Vibe thinks with the person's own AI key or
 *                    computer (their credential in OpenVibe.AI, server/ai/credentials.js) in every chat of theirs, new
 *                    ones too, or with OpenVibe's model again; own needs a stored credential (409 otherwise). Answers
 *                    on their own model do not count against the free allowance.
 *   work(room, user, text, mode) → { message, task }: a Research, Agent or Code request (the composer's modes): the
 *                                  message is posted without Vibe's instant answer and becomes a task of the chat
 *                                  (server/rooms/workspace.js) on the person's own OpenVibe.Actor allowance: research
 *                                  with sources; Agent on their computer (Node, through Bot); Code with OpenVibe.Codes
 *                                  on their machine (through Run). Vibe says it is on it, and posts the result here.
 *
 * Limits: config.ai.vibeRepliesPerDay answers a person a day, MAX_CHATS chats kept (starting one more deletes the
 * oldest), and each message goes through the rooms' own post checks (length, spam, rate).
 */
const crypto = require('crypto');
const db = require('../db/database');
const config = require('../config');
const wordFilter = require('../chat/word-filter');
const { uniqueThreadId } = require('../chat/thread-ref');
const rooms = require('./rooms');
const credentials = require('../ai/credentials');
const persona = require('../persona');

const VIBE = { name: 'Vibe', handle: 'vibe' };
const MAX_CHATS = 500;
const TITLE_MAX = 40;
const SEARCH_MAX = 80;   // the longest search the rail's box sends
const DEFAULT_TITLE = 'Chat with Vibe';

class VibeError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
const fail = (status, code, message) => { throw new VibeError(status, code, message); };

const enabled = () => Boolean(config.ai.vibe && config.ai.members && config.oauth.clientSecret);
const isVibeRoom = (room) => !!room && Number(room.assistant) === 1;
const today = () => new Date().toISOString().slice(0, 10);

/** A chat's name from its first message: the first line, cut at a word within TITLE_MAX characters. */
function titleOf(text) {
    const line = String(text || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
    const flat = line.replace(/\s+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '');
    if (flat.length < 2 || wordFilter.check(flat).safe === false) return DEFAULT_TITLE;
    if (flat.length <= TITLE_MAX) return flat;
    const cut = flat.slice(0, TITLE_MAX - 1);
    const sp = cut.lastIndexOf(' ');
    return `${(sp > 20 ? cut.slice(0, sp) : cut).replace(/[\s,.;:!?-]+$/, '')}…`;
}

const newSlug = () => `v-${crypto.randomBytes(8).toString('hex').slice(0, 12)}`;

/** What Vibe thinks with, said to its person: "llama3.1:8b on your computer", "your openai key (gpt-4o-mini)". */
const youOf = (cred) => (cred.provider === 'link'
    ? `${cred.model || 'a model'} on your computer${cred.machine === 'any' ? 's' : ''}`
    : `your ${cred.provider} key (${cred.model || 'its default model'})`);

/** The person's choice of model for Vibe: their own credential when they chose it and it is still stored. */
async function engineOf(user) {
    if (!user || !user.subject_id || !(await db.get('SELECT 1 AS own FROM vibe_own_engine WHERE user_id = ?', [user.id]))) return { own: false, label: null };
    let cred = null;
    try { cred = await credentials.get(user.subject_id); } catch { cred = null; }
    return cred ? { own: true, label: credentials.memberLabel(cred, user.display_name || user.username), cred } : { own: false, label: null };
}

async function setEngine(user, own) {
    if (!user || !user.subject_id) fail(403, 'vibe.engine', 'Sign in with an OpenVibe account to give Vibe your own model');
    if (own) {
        let cred;
        try { cred = await credentials.get(user.subject_id); } catch (err) { fail(err.status || 502, err.code || 'credentials.unreachable', err.message); }
        if (!cred) fail(409, 'vibe.no_key', 'Add your own AI key or computer in Settings first');
        const label = credentials.memberLabel(cred, user.display_name || user.username);
        await db.tx(async () => {
            await db.run('INSERT INTO vibe_own_engine (user_id) VALUES (?) ON CONFLICT (user_id) DO NOTHING', [user.id]);
            await db.run("UPDATE room_ai_members SET engine = 'own', engine_subject = ?, engine_label = ?, updated_at = ov_now() WHERE room_id IN (SELECT id FROM rooms WHERE owner_id = ? AND assistant = 1)",
                [String(user.subject_id), label, user.id]);
        });
        return { own: true, label };
    }
    await db.tx(async () => {
        await db.run('DELETE FROM vibe_own_engine WHERE user_id = ?', [user.id]);
        await db.run("UPDATE room_ai_members SET engine = 'openvibe', engine_subject = NULL, engine_label = NULL, updated_at = ov_now() WHERE room_id IN (SELECT id FROM rooms WHERE owner_id = ? AND assistant = 1)", [user.id]);
    });
    return { own: false, label: null };
}

async function createRoom(user, title, { site = null } = {}) {
    if (!user) fail(401, 'vibe.sign_in', 'Sign in to chat with Vibe');
    if (!enabled()) fail(503, 'vibe.off', 'Vibe is resting right now. Try again later.');
    const engine = await engineOf(user);
    const threadId = await uniqueThreadId(db);
    const id = await db.tx(async () => {
        // The oldest chats beyond the limit go, so starting one never fails on it.
        const extra = await db.all('SELECT id FROM rooms WHERE owner_id = ? AND assistant = 1 ORDER BY COALESCE(last_message_at, created_at) DESC OFFSET ?', [user.id, MAX_CHATS - 1]);
        for (const r of extra) await erase(r.id);
        const r = await db.run("INSERT INTO rooms (slug, name, kind, visibility, owner_id, owner_subject, assistant, vibe_origin_site, thread_id) VALUES (?, ?, 'community', 'private', ?, ?, 1, ?, ?)",
            [newSlug(), titleOf(title), user.id, user.subject_id || null, site, threadId]);
        const roomId = Number(r.lastInsertRowid);
        await db.run("INSERT INTO room_members (room_id, user_id, role, last_seen_at) VALUES (?, ?, 'owner', ov_now())", [roomId, user.id]);
        await db.run('INSERT INTO room_ai_members (room_id, name, handle, persona, memory, created_by_subject, engine, engine_subject, engine_label) VALUES (?, ?, ?, \'\', \'\', ?, ?, ?, ?)',
            [roomId, VIBE.name, VIBE.handle, user.subject_id || null, engine.own ? 'own' : 'openvibe', engine.own ? String(user.subject_id) : null, engine.own ? engine.label : null]);
        return roomId;
    });
    return await db.get('SELECT * FROM rooms WHERE id = ?', [id]);
}

async function start(user, text, { timezone = null, site = null, files = [] } = {}) {
    const body = String(text || '').replace(/\r\n/g, '\n').trim();
    if (user && enabled() && !body) fail(422, 'rooms.empty', 'Write something first');
    const room = await createRoom(user, body, { site });
    const id = room.id;
    try {
        const message = await rooms.post(room, user, body, { timezone, files });
        return { room: await rooms.publicRoom(room, { role: 'owner' }), message };
    } catch (err) {
        await db.tx(() => erase(id));   // a first message the room refuses (spam, too long) leaves no empty chat behind
        throw err;
    }
}

// The composer's modes beyond Chat: each a kind of task in the chat's queue.
const MODES = Object.freeze({ research: 'research', agent: 'computer', code: 'code' });
const ON_IT = {
    research: 'On it: I am researching this as an agent task, with sources. The answer comes back right here, usually within a few minutes.',
    computer: 'On it: I am doing this on your own computer, through OpenVibe Link, at the level you set there. I will say here what I did.',
    code: 'On it: I sent this to OpenVibe.Codes on your own computer (through OpenVibe.Run). The pull request comes back here when it is ready.',
};

async function work(room, user, text, mode) {
    if (!config.ai.vibeDoIt) fail(503, 'vibe.work_disabled', 'Do it for me is not enabled on this Chat server');
    const kind = MODES[String(mode || '')];
    if (!kind) fail(422, 'vibe.mode', 'Pick Chat, Research, Agent or Code');
    if (!isVibeRoom(room) || !user || Number(room.owner_id) !== Number(user.id)) fail(404, 'rooms.not_found', 'No such chat');
    const message = await rooms.post(room, user, text, { ai: false });
    const workspace = require('./workspace');
    const member = await db.get("SELECT * FROM room_ai_members WHERE room_id = ? AND handle = 'vibe'", [room.id]);
    const say = async (line) => {
        if (!member) return null;
        const posted = await rooms.postAsAi(room, member, line);
        try { require('../chat/chat-server').broadcastToRoom(room.id, { type: 'room_message', room: room.slug, message: posted }); } catch { /* sockets are optional */ }
        return posted;
    };
    let task;
    try {
        task = await workspace.add(room, user, { title: String(text || ''), details: String(text || ''), kind, via: 'vibe', sourceMessage: message.id });
        if (kind !== 'research') task = await workspace.runOnComputer(room, user, task.id);
    } catch (err) {
        if (!(err && err.status)) throw err;
        await say(`I could not start that: ${err.message}.`);
        return { message, task: null };
    }
    // A task Actor refused at once was already answered in the chat (workspace.announce) with Actor's reason.
    if (task.status !== 'failed' && !task.actor_task) {
        const said = await say(`${ON_IT[kind]} ${config.web.baseUrl}${task.url}`);
        if (said) { try { persona.afterAnswer(room); } catch { /* a persona never breaks the answer */ } }
    }
    return { message, task };
}

/** A new chat that starts with a Research, Agent or Code request. → { room, message, task } */
async function startWork(user, text, mode) {
    const body = String(text || '').replace(/\r\n/g, '\n').trim();
    if (!MODES[String(mode || '')]) fail(422, 'vibe.mode', 'Pick Chat, Research, Agent or Code');
    if (!body) fail(422, 'rooms.empty', 'Write something first');
    const room = await createRoom(user, body);
    let out;
    try { out = await work(room, user, body, mode); } catch (err) {
        if (err && err.code && String(err.code).startsWith('rooms.')) await db.tx(() => erase(room.id));   // refused first message: no empty chat
        throw err;
    }
    return { room: await rooms.publicRoom(room, { role: 'owner' }), ...out };
}

async function list(user, { limit = 100 } = {}) {
    if (!user) return [];
    const lim = Math.min(MAX_CHATS, Math.max(1, Number(limit) || 100));
    const rows = await db.all(`SELECT r.id, r.slug, r.name, r.last_message_at, r.created_at, r.vibe_origin_site,
            (SELECT m.message FROM room_messages m WHERE m.room_id = r.id AND m.is_deleted = 0 ORDER BY m.id DESC LIMIT 1) AS last_line,
            (SELECT m.created_at FROM room_messages m WHERE m.room_id = r.id AND m.is_deleted = 0 AND m.ai_member_id IS NOT NULL ORDER BY m.id DESC LIMIT 1) AS last_answer_at
        FROM rooms r
        WHERE r.owner_id = ? AND r.assistant = 1 AND r.archived_at IS NULL ORDER BY COALESCE(r.last_message_at, r.created_at) DESC LIMIT ?`, [user.id, lim]);
    const personas = await persona.forRooms(rows.map((r) => r.id));
    return rows.map((r) => ({ slug: r.slug, name: r.name, last_message_at: r.last_message_at || r.created_at, created_at: r.created_at,
        last_line: r.last_line ? String(r.last_line).replace(/\s+/g, ' ').slice(0, 160) : null,
        last_answer_at: r.last_answer_at || null, site: r.vibe_origin_site || null,
        persona: persona.wire(personas.get(Number(r.id))) }));
}

async function count(user) {
    if (!user) return 0;
    const row = await db.get('SELECT COUNT(*) AS n FROM rooms WHERE owner_id = ? AND assistant = 1 AND archived_at IS NULL', [user.id]);
    return Number(row && row.n || 0);
}

/**
 * The chat a person is in: the one they last wrote in, not the one an answer last arrived in. A Vibe answer that lands
 * in an older chat after they started a fresh one (asked, then "New chat" before the answer came) must not take the
 * fresh one's place in the Dock. A chat they have not written in yet (made fresh, empty) counts from when it was made.
 */
async function current(user) {
    if (!user) return null;
    const row = await db.get(`SELECT r.slug FROM rooms r
        WHERE r.owner_id = ? AND r.assistant = 1 AND r.archived_at IS NULL
        ORDER BY GREATEST(r.created_at, COALESCE((SELECT MAX(m.created_at) FROM room_messages m WHERE m.room_id = r.id AND m.ai_member_id IS NULL), r.created_at)) DESC, r.id DESC
        LIMIT 1`, [user.id]);
    return row ? row.slug : null;
}

/**
 * Search chats (the rail's box): the person's own chats whose name or any message holds `q`, ignoring case, newest
 * first, each with its newest matching message as `hit` (null when only the name matched). Under 2 characters: none.
 */
async function search(user, q, { limit = 30 } = {}) {
    const text = String(q || '').trim().slice(0, SEARCH_MAX);
    if (!user || text.length < 2) return [];
    const like = `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const rows = await db.all(`SELECT r.slug, r.name, r.last_message_at, r.created_at,
            (SELECT m.message FROM room_messages m WHERE m.room_id = r.id AND m.is_deleted = 0 AND m.message ILIKE ? ORDER BY m.id DESC LIMIT 1) AS hit
        FROM rooms r WHERE r.owner_id = ? AND r.assistant = 1 AND r.archived_at IS NULL
        AND (r.name ILIKE ? OR EXISTS (SELECT 1 FROM room_messages m WHERE m.room_id = r.id AND m.is_deleted = 0 AND m.message ILIKE ?))
        ORDER BY COALESCE(r.last_message_at, r.created_at) DESC LIMIT ?`, [like, user.id, like, like, Math.min(50, Math.max(1, Number(limit) || 30))]);
    return rows.map((r) => ({ slug: r.slug, name: r.name, last_message_at: r.last_message_at || r.created_at, created_at: r.created_at, hit: r.hit || null }));
}

async function ownChat(slug, user) {
    if (!user) return null;
    const room = await rooms.bySlug(slug);
    return isVibeRoom(room) && Number(room.owner_id) === Number(user.id) ? room : null;
}

async function rename(room, user, name) {
    if (!isVibeRoom(room) || !user || Number(room.owner_id) !== Number(user.id)) fail(404, 'rooms.not_found', 'No such chat');
    const n = String(name || '').replace(/\s+/g, ' ').trim();
    if (n.length < 1 || n.length > TITLE_MAX) fail(422, 'vibe.name', `A chat's name is 1 to ${TITLE_MAX} characters`);
    // Their name stays theirs: a persona made later never writes over it (server/persona/index.js).
    await db.run('UPDATE rooms SET name = ?, vibe_title_locked = 1 WHERE id = ?', [n, room.id]);
    return await rooms.publicRoom(await db.get('SELECT * FROM rooms WHERE id = ?', [room.id]), { role: 'owner' });
}

async function erase(roomId) {
    await db.run('DELETE FROM vibe_canvases WHERE room_id = ?', [roomId]);
    await db.run('DELETE FROM room_messages WHERE room_id = ?', [roomId]);
    await db.run('DELETE FROM room_ai_members WHERE room_id = ?', [roomId]);
    await db.run('DELETE FROM room_ai_usage WHERE room_id = ?', [roomId]);
    await db.run('DELETE FROM room_members WHERE room_id = ?', [roomId]);
    await db.run('DELETE FROM rooms WHERE id = ? AND assistant = 1', [roomId]);
}

async function remove(room, user) {
    if (!isVibeRoom(room) || !user || Number(room.owner_id) !== Number(user.id)) fail(404, 'rooms.not_found', 'No such chat');
    await db.tx(() => erase(room.id));
}

/** The chat's last two messages, when they are the person's message and then Vibe's answer to it, else null. */
async function lastExchange(room, user) {
    const [answer, asked] = await db.all('SELECT * FROM room_messages WHERE room_id = ? AND is_deleted = 0 ORDER BY id DESC LIMIT 2', [room.id]);
    if (!answer || !answer.ai_member_id || !asked || asked.ai_member_id || Number(asked.user_id) !== Number(user.id)) return null;
    return { answer, asked };
}

async function retry(room, user) {
    if (!isVibeRoom(room) || !user || Number(room.owner_id) !== Number(user.id)) fail(404, 'rooms.not_found', 'No such chat');
    if (!enabled()) fail(503, 'vibe.off', 'Vibe is resting right now. Try again later.');
    const last = await lastExchange(room, user);
    if (!last) fail(409, 'vibe.nothing_to_retry', 'Only Vibe\'s answer to your last message can be tried again');
    await db.run('UPDATE room_messages SET is_deleted = 1, deleted_by = ? WHERE id = ? AND is_deleted = 0', [user.id, last.answer.id]);
    try { require('../chat/chat-server').broadcastToRoom(room.id, { type: 'room_message_deleted', room: room.slug, id: Number(last.answer.id) }); } catch { /* sockets are optional */ }
    // A new key for AI (the answer it replaces names it): the same message's key would replay that answer's run.
    setImmediate(() => { require('./ai-members').afterPost(room, last.asked, user, { retryOf: last.answer.id }).catch(() => {}); });
    return { removed: Number(last.answer.id) };
}

async function repliesToday(user) {
    const row = await db.get('SELECT replies FROM vibe_usage WHERE user_id = ? AND day = ?', [user.id, today()]);
    return Number(row && row.replies) || 0;
}
async function countReply(user) {
    await db.run(`INSERT INTO vibe_usage (user_id, day, replies) VALUES (?, ?, 1)
        ON CONFLICT (user_id, day) DO UPDATE SET replies = vibe_usage.replies + 1`, [user.id, today()]);
}

module.exports = { VIBE, current, MAX_CHATS, TITLE_MAX, SEARCH_MAX, DEFAULT_TITLE, MODES, VibeError, enabled, isVibeRoom, titleOf, start, startWork, work, createRoom, erase: (roomId) => db.tx(() => erase(roomId)), list, count, search, ownChat, rename, remove, retry, lastExchange, repliesToday, countReply, engineOf: async (user) => { const e = await engineOf(user); return { own: e.own, label: e.label, ...(e.own ? { you: youOf(e.cred) } : {}) }; }, setEngine };
