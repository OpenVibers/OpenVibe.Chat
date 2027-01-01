'use strict';
const messageFiles = require('./files');
/**
 * Chat rooms (roadmap WS-I task 4): rooms people create on openvibe.chat, beside the global room and
 * the stream/channel rooms Live's chat already has. Three kinds:
 *
 *   community  a conversation anyone can start (public or invite-only)
 *   call       the room a call happens in: its text chat, and a voice/video channel on /ws/call
 *              (channel id `room-<slug>`, server/calls/call-server.js) where the room's roles decide who
 *              talks and who listens
 *   system     platform-authored: announcements written by chat staff, read-only for people
 *
 *   rooms             slug (URL id), name, topic, kind, visibility (public: anyone reads, signed-in
 *                     people join; private: members only), owner, slow mode, join_role (call rooms:
 *                     the role people get when they join: speaker, participant or viewer)
 *   room_members      role (below); last_read_id for unread counts; last_seen_at (last read or post)
 *   room_messages     the messages (soft-deleted by their author, a room mod or chat staff)
 *   room_attachments  where a room is attached elsewhere (a Community space): the room's side of the
 *                     link, made by a person who manages the room (the other service keeps its own)
 *
 * Roles and what they may do (access() is the only place this is decided):
 *
 *   kind       role          read  post  call: join  talk   moderate  manage
 *   community  owner         yes   yes   -           -      yes       yes
 *              mod           yes   yes   -           -      yes       -
 *              member        yes   yes   -           -      -         -
 *              viewer        yes   -     -           -      -         -     (read-only member)
 *   call       owner         yes   yes   yes         yes    yes       yes
 *              mod           yes   yes   yes         yes    yes       -
 *              speaker       yes   yes   yes         yes    -         -
 *              participant   yes   yes   yes         -      -         -     (listens, writes in the text chat)
 *              viewer        yes   -     yes         -      -         -     (listens and reads)
 *   system     owner         yes   yes   -           -      yes       yes   (only chat staff create them)
 *              mod           yes   yes   -           -      yes       -
 *              viewer        yes   -     -           -      -         -     (everyone who joins)
 *   any        blocked       -     -     -           -      -         -
 *   no role    public room: read (and listen in a call room); private room: nothing, not even that it exists
 *   chat staff (staff.moderation.chat): read, moderate and manage every room, post in system rooms, talk in calls
 *   a site ban: no posting and no talking, whatever the role
 *
 * Owners and chat staff appoint mods; owners and mods set every other role. Every staff/mod action
 * on someone else is logged through db.logModerationAction (scope room:<slug>), which also reports it to
 * Network's audit log. Nothing here talks to Live except the ban check (ctx.isUserBanned, a cached
 * read), so rooms keep working with Live down. chat-server.js delivers messages live to sockets that
 * joined the room (join_room).
 */
const db = require('../db/database');
const ctx = require('../live-context');
const messageAttachments = require('./attachments');
const mediaAttachments = require('../media/attachments');
const wordFilter = require('../chat/word-filter');
const permissions = require('../auth/permissions');
const linkCards = require('../chat/link-cards');
const linkPreviews = require('../chat/link-previews');
const { uniqueThreadId, threadOf, ensureRoomThreadId } = require('../chat/thread-ref');

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/;
const RESERVED = new Set(['global', 'new', 'rooms', 'settings', 'messages', 'updates', 'auth', 'api', 'admin', 'staff', 'help', 'system', 'ice-servers']);
const KINDS = ['community', 'call', 'system', 'agent_stream', 'party'];
const ROLES = ['owner', 'mod', 'speaker', 'participant', 'member', 'viewer', 'blocked'];
/** The roles each kind has (owner is never assigned: a room has one, its creator). */
const KIND_ROLES = Object.freeze({
    community: ['owner', 'mod', 'member', 'viewer', 'blocked'],
    call: ['owner', 'mod', 'speaker', 'participant', 'viewer', 'blocked'],
    system: ['owner', 'mod', 'viewer', 'blocked'],
    agent_stream: ['owner', 'mod', 'member', 'viewer', 'blocked'],
    party: ['owner', 'mod', 'member', 'viewer', 'blocked'],
});
/** What joining a public room makes you (a call room's owner picks one of JOIN_ROLES_CALL). */
const JOIN_ROLE = Object.freeze({ community: 'member', call: 'participant', system: 'viewer', agent_stream: 'member', party: 'member' });
const JOIN_ROLES_CALL = ['speaker', 'participant', 'viewer'];
const POSTERS = Object.freeze({
    community: new Set(['owner', 'mod', 'member']),
    call: new Set(['owner', 'mod', 'speaker', 'participant']),
    system: new Set(['owner', 'mod']),
    agent_stream: new Set(['owner', 'mod', 'member']),
    party: new Set(['owner', 'mod', 'member']),
});
const TALKERS = new Set(['owner', 'mod', 'speaker']);
const ROLE_ORDER = { owner: 0, mod: 1, speaker: 2, participant: 3, member: 4, viewer: 5, blocked: 6 };
/** Services a room can be attached to, and what names the resource there. */
const ATTACH_SERVICES = Object.freeze({ community: { resource: /^[a-z0-9][a-z0-9-]{1,39}$/, noun: 'space' } });
const MAX_TEXT = 2000;
const MAX_TEXT_VIBE = 12000;   // a person's message in their own Vibe chat: room for a pasted page, a file's text, code
const MAX_AI_TEXT_VIBE = 8000;
const MAX_ROOMS_PER_OWNER = 10;
const RATE = { max: 6, windowMs: 10_000 };

class RoomError extends Error {
    constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const fail = (status, code, message) => { throw new RoomError(status, code, message); };

// The rooms tables are in migrations/0001_initial.sql (PostgreSQL); nothing is created at runtime.
async function ensureSchema() {}

const isStaff = (user) => !!user && permissions.can(user, 'staff.moderation.chat');
const roleOf = async (roomId, userId) => (userId ? (await db.get('SELECT role FROM room_members WHERE room_id = ? AND user_id = ?', [roomId, userId]) || {}).role || null : null);
const siteBanned = (user) => !!user && (user.is_banned || (() => { try { return ctx.isUserBanned(user.id, null); } catch { return false; } })());
const isWorkspace = (room) => !!room && Number(room.workspace) === 1;
const isStaffRoom = (room) => isWorkspace(room) && room.slug === 'staff';
const kindOf = (room) => (KINDS.includes(room && room.kind) ? room.kind : 'community');
const joinRoleOf = (room) => (kindOf(room) === 'call' && JOIN_ROLES_CALL.includes(room.join_role) ? room.join_role : JOIN_ROLE[kindOf(room)]);

function slugify(name) {
    return String(name || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/g, '');
}

async function publicRoom(r, extra = {}) {
    if (!r) return null;
    const room = await ensureRoomThreadId(db, r);
    return {
        id: room.id, slug: room.slug, name: room.name, topic: room.topic || null, kind: kindOf(room), visibility: room.visibility,
        thread: threadOf(room),
        ...(kindOf(r) === 'call' ? { join_role: joinRoleOf(r), call_channel: `room-${r.slug}` } : {}),
        slow_seconds: r.slow_seconds, message_count: r.message_count, last_message_at: r.last_message_at,
        link_previews: r.link_previews !== false,
        created_at: r.created_at, members: (await db.get("SELECT COUNT(*) AS n FROM room_members WHERE room_id = ? AND role != 'blocked'", [r.id]) || {}).n || 0,
        ...(Number(r.assistant) === 1 ? { assistant: true } : {}),
        ...(isWorkspace(r) ? { workspace: true } : {}),
        insight: insightOn(r),
        ...(r.server_id ? { server: { slug: (await db.get('SELECT slug FROM chat_servers WHERE id = ?', [r.server_id]) || {}).slug || null, channel: r.channel_slug } } : {}),
        ...extra,
    };
}

/**
 * Whether a room is summarised (plan 2026-11-10, part 2): NULL keeps the default — a public room on, a
 * private one off until its owner turns it on. A chat with Vibe is never: it is a person's own conversation.
 */
function insightOn(room) {
    if (!room) return false;
    if (Number(room.assistant) === 1) return false;
    if (room.ai_insight == null) return room.visibility === 'public';
    return Number(room.ai_insight) === 1;
}

async function bySlug(slug) {
    await ensureSchema();
    return await db.get('SELECT * FROM rooms WHERE slug = ? AND archived_at IS NULL', [String(slug || '').toLowerCase()]) || null;
}

/** The room by id as it is now, or null once archived (the join's read after subscribing, server/chat/chat-server.js). */
async function byId(id) {
    return await db.get('SELECT * FROM rooms WHERE id = ? AND archived_at IS NULL', [id]) || null;
}

/**
 * Whether a page of `room` counts its opens in Media now (the page's data-ov-view-open markers, server/web/pages.js and
 * server/web/server-pages.js): a public room that is not a Vibe chat, and for a server's channel a public server too.
 * The room sockets carry it (room_joined, room_access), so a page left open when the room or its server is made
 * private stops reporting at once, whatever the reader's role (review of #942, point 2).
 */
async function viewsCounted(room) {
    if (!room || room.visibility !== 'public' || room.archived_at || Number(room.assistant) === 1) return false;
    if (!room.server_id) return true;
    const server = await db.get('SELECT visibility FROM chat_servers WHERE id = ? AND archived_at IS NULL', [room.server_id]);
    return !!server && server.visibility === 'public';
}

/**
 * What `user` may do in `room`: { role, read, post, join, talk, moderate, manage } — the matrix above.
 * `join` and `talk` are the room's call (call rooms only).
 */
async function access(room, user) {
    // A server's channel: the server decides (server/rooms/servers.js).
    if (room.server_id) return await require('./servers').channelAccess(room, user);
    const kind = kindOf(room);
    const staff = isStaff(user);
    // The staff room (a workspace, migrations/0027_workspaces.sql) is OpenVibe staff's own: every member of staff is a
    // member (added on their first visit), and nobody else reads it, whatever role they once had.
    if (isStaffRoom(room)) {
        if (!staff) return { role: null, kind, read: false, post: false, join: false, talk: false, moderate: false, manage: false };
        if (!(await roleOf(room.id, user.id))) await db.run("INSERT INTO room_members (room_id, user_id, role, last_seen_at) VALUES (?, ?, 'member', ov_now()) ON CONFLICT (room_id, user_id) DO NOTHING", [room.id, user.id]);
    }
    let role = user ? await roleOf(room.id, user.id) : null;
    if (kind === 'agent_stream' && user && role !== 'blocked' && role !== 'owner') {
        const channel = await ctx.getChannelByUserId(room.owner_id);
        if (channel && await ctx.isChannelModerator(user.id, channel.id)) role = 'mod';
    }
    const blocked = role === 'blocked';
    const member = !!role && !blocked;
    const banned = siteBanned(user);
    const read = !blocked && (room.visibility === 'public' || member || staff);
    const moderate = !!user && !blocked && (role === 'owner' || role === 'mod' || staff);
    const post = !!user && read && !banned && ((member && POSTERS[kind].has(role)) || (kind === 'system' && staff));
    const join = kind === 'call' && read;
    const talk = join && !!user && !banned && ((member && TALKERS.has(role)) || staff);
    return { role, kind, read, post, join, talk, moderate, manage: !!user && !blocked && (role === 'owner' || staff) };
}

async function create(user, { name, slug, topic, visibility = 'public', kind = 'community', join_role = null, party = false } = {}) {
    await ensureSchema();
    if (!user) fail(401, 'rooms.sign_in', 'Sign in to create a room');
    if (siteBanned(user)) fail(403, 'rooms.banned', 'Your account is banned from chat');
    const n = String(name || '').replace(/\s+/g, ' ').trim();
    if (n.length < 3 || n.length > 40) fail(422, 'rooms.name', 'Room names are 3 to 40 characters');
    const s = slug ? String(slug).toLowerCase().trim() : slugify(n);
    if (!SLUG_RE.test(s) || RESERVED.has(s)) fail(422, 'rooms.slug', 'Room addresses are 3 to 32 lowercase letters, numbers and dashes (and not a reserved word)');
    if (!['public', 'private'].includes(visibility)) fail(422, 'rooms.visibility', 'Visibility is public or private');
    if (!KINDS.includes(kind)) fail(422, 'rooms.kind', 'A room is a community, call, system, agent stream or party room');
    if (kind === 'party' && !party) fail(422, 'rooms.kind', 'A party room is made by starting a watch party');
    if (kind === 'system' && !isStaff(user)) fail(403, 'rooms.kind', 'Only chat staff create system rooms');
    if (join_role != null && join_role !== '' && (kind !== 'call' || !JOIN_ROLES_CALL.includes(join_role))) fail(422, 'rooms.join_role', 'People join a call room as speakers, participants or viewers');
    if (wordFilter.check(n).safe === false) fail(422, 'rooms.name_filtered', 'That room name is not allowed');
    const owned = (await db.get('SELECT COUNT(*) AS n FROM rooms WHERE owner_id = ? AND archived_at IS NULL AND server_id IS NULL AND assistant = 0', [user.id])).n;
    if (owned >= MAX_ROOMS_PER_OWNER && !isStaff(user)) fail(429, 'rooms.too_many', `You can own up to ${MAX_ROOMS_PER_OWNER} rooms`);
    if (await bySlug(s)) fail(409, 'rooms.taken', 'That room address is taken');
    const t = topic ? String(topic).replace(/\s+/g, ' ').trim().slice(0, 200) : null;
    const threadId = await uniqueThreadId(db);
    const id = await db.tx(async () => {
        const r = await db.run('INSERT INTO rooms (slug, name, topic, kind, visibility, owner_id, owner_subject, join_role, thread_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [s, n, t, kind, visibility, user.id, user.subject_id || null, kind === 'call' ? (join_role || JOIN_ROLE.call) : null, threadId]);
        await db.run("INSERT INTO room_members (room_id, user_id, role, last_seen_at) VALUES (?, ?, 'owner', ov_now())", [r.lastInsertRowid, user.id]);
        return Number(r.lastInsertRowid);
    });
    return await publicRoom(await db.get('SELECT * FROM rooms WHERE id = ?', [id]), { role: 'owner' });
}

/** Public rooms by recent activity, plus the rooms `user` belongs to with unread counts. */
async function list(user, { limit = 50 } = {}) {
    await ensureSchema();
    const lim = Math.min(100, Math.max(1, Number(limit) || 50));
    // A server's channels are listed with their server (server/rooms/servers.js), and Vibe chats under Vibe (vibe.js), not here.
    const pub = (await Promise.all((await db.all("SELECT * FROM rooms WHERE visibility = 'public' AND archived_at IS NULL AND server_id IS NULL AND assistant = 0 ORDER BY COALESCE(last_message_at, created_at) DESC LIMIT ?", [lim])).map(async (r) => await publicRoom(r))));
    const mine = user ? (await Promise.all((await db.all(`SELECT r.*, m.role, m.last_read_id, m.last_seen_at,
            (SELECT COUNT(*) FROM room_messages x WHERE x.room_id = r.id AND x.id > m.last_read_id AND x.is_deleted = 0 AND x.user_id != ?) AS unread
        FROM room_members m JOIN rooms r ON r.id = m.room_id
        WHERE m.user_id = ? AND m.role != 'blocked' AND r.archived_at IS NULL AND r.server_id IS NULL AND r.assistant = 0
        ORDER BY COALESCE(r.last_message_at, r.created_at) DESC`, [user.id, user.id])).map(async (r) => await publicRoom(r, { role: r.role, unread: r.unread, last_seen_at: r.last_seen_at || null })))) : [];
    return { public: pub, mine };
}

/** Unread messages across the rooms `user` belongs to (the site's navigation shows it). */
async function unreadTotal(user, { servers = false } = {}) {
    if (!user) return 0;
    await ensureSchema();
    // Rooms count their own unread messages; servers (servers: true) count their channels'.
    return (await db.get(`SELECT COUNT(*) AS n FROM room_members m JOIN rooms r ON r.id = m.room_id AND r.archived_at IS NULL AND r.assistant = 0 AND r.server_id IS ${servers ? 'NOT ' : ''}NULL
        JOIN room_messages x ON x.room_id = m.room_id AND x.id > m.last_read_id AND x.is_deleted = 0 AND x.user_id != m.user_id
        WHERE m.user_id = ? AND m.role != 'blocked'`, [user.id]) || {}).n || 0;
}

/** Join a public room (staff: any room) with the kind's join role; returns the caller's role. */
async function join(room, user) {
    if (!user) fail(401, 'rooms.sign_in', 'Sign in to join a room');
    if (room.server_id) fail(409, 'rooms.server_channel', 'This is a server\'s channel: join the server to post in it');
    const role = await roleOf(room.id, user.id);
    if (role === 'blocked') fail(403, 'rooms.blocked', 'You are blocked from this room');
    if (role) return role;
    // A private room is not there for someone it has not invited (the same answer as a missing room).
    if (room.visibility !== 'public' && !isStaff(user)) fail(404, 'rooms.not_found', 'No such room');
    const last = (await db.get('SELECT MAX(id) AS id FROM room_messages WHERE room_id = ?', [room.id]) || {}).id || 0;
    const r = joinRoleOf(room);
    await db.run('INSERT INTO room_members (room_id, user_id, role, last_read_id, last_seen_at) VALUES (?, ?, ?, ?, ov_now())', [room.id, user.id, r, last]);
    return r;
}

async function leave(room, user) {
    if (room.server_id) fail(409, 'rooms.server_channel', 'This is a server\'s channel: leave the server instead');
    const role = await roleOf(room.id, user && user.id);
    if (role === 'owner') fail(409, 'rooms.owner_leaves', 'The owner cannot leave their room');
    if (role && role !== 'blocked') await db.run('DELETE FROM room_members WHERE room_id = ? AND user_id = ?', [room.id, user.id]);
}

const _rate = new Map();
function rateOk(key, now = Date.now()) {
    const arr = (_rate.get(key) || []).filter((t) => now - t < RATE.windowMs);
    if (arr.length >= RATE.max) { _rate.set(key, arr); return false; }
    arr.push(now); _rate.set(key, arr);
    if (_rate.size > 20000) _rate.clear();
    return true;
}

/** Post a message; returns the stored row (with the author's names) for broadcasting. */
// ── The realtime plane (WS-I task 9, contracts 0.57.0) ──
// A PUBLIC room's messages are announced as chat.room.message.created (visibility public), so browsers
// subscribed to chat.room.* get them over Events realtime; private rooms and DMs never are. Deleting a
// message, or turning the room private, announces chat.room.message.deleted with a redaction, so what
// the room had published stops being replayable. Both are written in the transaction of the change.
const REDACT_CHUNK = 500;
async function announceMessage(room, user, id, message, now) {
    if (room.visibility !== 'public') return;
    await require('../events/service-outbox').emit({
        event_type: 'chat.room.message.created',
        visibility: 'public',
        actorSubject: user.subject_id || null,
        subject: { type: 'chat_room_message', id: String(id) },
        payload: {
            message_id: id,
            room: { slug: room.slug, name: room.name },
            user_subject: user.subject_id || null,
            username: user.username || null,
            display_name: user.display_name || user.username || null,
            text: String(message).slice(0, 2000),
            created_at: new Date(now).toISOString(),
        },
    });
}
async function announceDeleted(room, ids) {
    const list = [...new Set(ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    for (let i = 0; i < list.length; i += REDACT_CHUNK) {
        const part = list.slice(i, i + REDACT_CHUNK);
        await require('../events/service-outbox').emit({
            event_type: 'chat.room.message.deleted',
            visibility: 'public',
            subject: { type: 'chat_room_message', id: String(part[0]) },
            payload: { room: room.slug, message_ids: part, redacts: { subject_type: 'chat_room_message', subject_ids: part.map(String) } },
        });
    }
}

async function announceEdited(room, user, id, message, editedAt, card) {
    await require('../events/service-outbox').emit({
        event_type: 'chat.room.message.edited', visibility: 'public',
        actorSubject: user.subject_id || null,
        subject: { type: 'chat_room_message', id: String(id) },
        payload: { message_id: id, room: room.slug, user_subject: user.subject_id || null, text: message, edited_at: editedAt, card: card || null },
    });
}

/** An edit is a new say in the room: whoever may not post there now (a chat ban, a read-only role) may not edit either. */
async function mayStillPost(room, user) {
    if (siteBanned(user)) fail(403, 'rooms.banned', 'Your account is banned from chat');
    const a = await access(room, user);
    if (a.post) return;
    if (a.kind === 'system') fail(403, 'rooms.read_only', 'Only OpenVibe staff post announcements here');
    if (!a.role) fail(403, 'rooms.join_first', 'Join the room to edit your messages');
    fail(403, 'rooms.read_only', 'Your role in this room is read-only');
}

async function editMessage(room, user, messageId, text, { now = Date.now() } = {}) {
    const m = await db.get('SELECT * FROM room_messages WHERE id = ? AND room_id = ?', [messageId, room.id]);
    if (!m || m.is_deleted) fail(404, 'rooms.no_message', 'No such message');
    if (!user || Number(m.user_id) !== Number(user.id)) fail(403, 'rooms.not_yours', 'Only the author can edit this');
    await mayStillPost(room, user);
    const sentAt = Date.parse(String(m.created_at).includes('T') ? m.created_at : `${String(m.created_at).replace(' ', 'T')}Z`);
    if (!Number.isFinite(sentAt) || now - sentAt > 24 * 60 * 60 * 1000) fail(403, 'rooms.edit_expired', 'Messages can be edited for 24 hours');
    const body = String(text || '').replace(/\r\n/g, '\n').trim();
    if (!body) fail(422, 'rooms.empty', 'Write something first');
    const ownVibe = Number(room.assistant) === 1 && Number(room.owner_id) === Number(user.id);
    const max = ownVibe ? MAX_TEXT_VIBE : MAX_TEXT;
    if (body.length > max) fail(422, 'rooms.too_long', `Messages are at most ${max} characters`);
    const filtered = wordFilter.check(body);
    const message = filtered.safe ? body : filtered.filtered;
    const currentMessage = async () => {
        const current = await messageById(m.id);
        if (!current || current.is_deleted || Number(current.room_id) !== Number(room.id)) fail(404, 'rooms.no_message', 'No such message');
        return current;
    };
    if (m.message === message) return currentMessage();
    const { card, pending } = await linkCards.forSend(message);
    const editedAt = new Date(now).toISOString();
    // Asked again after the link card's wait: a role or a ban that changed meanwhile holds for this edit too.
    await mayStillPost(room, user);
    const saved = await db.tx(async () => {
        const mentions = require('../chat/references').keep(m.mentions, message);
        const changed = await db.get(`UPDATE room_messages SET edit_history = edit_history || jsonb_build_array(jsonb_build_object('message', message, 'mentions', mentions, 'edited_at', COALESCE(edited_at, created_at))), message = ?, card = ?, edited_at = ?, mentions = ?::jsonb WHERE id = ? AND room_id = ? AND is_deleted = 0 AND message IS DISTINCT FROM ?
            RETURNING was_public, archive_revision_public`, [message, linkCards.toJson(card), editedAt, mentions.length ? JSON.stringify(mentions) : null, m.id, room.id, message]);
        if (!changed) return false;
        await linkPreviews.replaceForEdit('room', Number(m.id));
        // The trigger holds the current audience through commit. A public edit must
        // not publish a message whose original audience was private or unproven.
        if (Number(changed.was_public) === 1 && changed.archive_revision_public) await announceEdited(room, user, Number(m.id), message, editedAt, card);
        return true;
    });
    if (!saved) return currentMessage();
    if (pending) linkCards.fillLater('room_messages', Number(m.id), pending, message);
    const updated = await currentMessage();
    if (room.link_previews !== false) linkPreviews.schedule({ scope: 'room', messageId: Number(m.id), text: message, room: { id: room.id, slug: room.slug } });
    return updated;
}

/**
 * The files a message carries from Media (composer.attachment@1), checked as the sender: at most four, each
 * one the sender's, each one a kind a message may carry. Media is asked with Chat's own service token and
 * the sender named in X-OV-Subject, so another person's file is a 404, exactly like one that is not there.
 */
async function checkedAttachments(attachments, user) {
    const list = Array.isArray(attachments) ? attachments : [];
    if (!list.length) return [];
    if (list.length > messageAttachments.MAX_ATTACHMENTS) {
        fail(400, 'rooms.attachments_too_many', `At most ${messageAttachments.MAX_ATTACHMENTS} files can go with a message`);
    }
    if (!user || !user.subject_id) fail(400, 'rooms.attachment_invalid', 'A file can only be attached by the person who uploaded it');
    const out = [];
    for (const raw of list) {
        let ref;
        try { ref = messageAttachments.composerReference(raw); }
        catch (err) { fail(err.status || 400, err.code || 'rooms.attachment_invalid', err.message); }
        let att;
        try { att = await mediaAttachments.attachment(ref.media_attachment_id, user.subject_id); }
        catch (err) {
            if (err && err.status === 404) fail(404, 'rooms.attachment_not_found', 'One of the attached files is not there');
            fail(502, 'rooms.attachment_unavailable', 'One of the attached files could not be checked');
        }
        const kind = messageAttachments.allowedKind(att && att.kind, att && att.mime);
        if (!kind) fail(415, 'rooms.attachment_type', 'A message may carry a picture, a video, a sound, a PDF or a text file');
        out.push({ ...att, id: ref.media_attachment_id, kind, owner_subject: user.subject_id });
    }
    return out;
}

/**
 * An ended party's chat is read, not written (410 party.ended). With `lock`, inside the message's transaction, the
 * party's row is held while the message is written: an End already writing is waited for and seen, and an End that
 * comes after waits for the message, so no message lands after ended_at. Every other room passes.
 */
async function refuseEndedParty(room, { lock = false } = {}) {
    if (kindOf(room) !== 'party') return;
    const party = await db.get(`SELECT ended_at FROM room_parties WHERE room_id = ?${lock ? ' FOR SHARE' : ''}`, [room.id]);
    if (party && party.ended_at) fail(410, 'party.ended', 'This party has ended; its chat stays here to read');
}

async function post(room, user, text, options) {
    // Until the insert starts nothing of this send is written, so a failure there (a read of the room's rules, the files,
    // the names; not a rule of the room, which is a RoomError) carries `unsent`: the socket answers it as refused and the
    // box offers the words again. From the insert on, a failure may mean it is stored and is never marked so.
    const at = { inserting: false };
    try {
        return await postSteps(room, user, text, options, at);
    } catch (err) {
        if (!at.inserting && err && typeof err === 'object' && !(err instanceof RoomError)) err.unsent = true;
        throw err;
    }
}

async function postSteps(room, user, text, { now = Date.now(), ai = true, timezone = null, reply_to_id = null, reply_ref = null, files = [], attachments = [], agentView = false } = {}, at = {}) {
    const a = await access(room, user);
    if (agentView && kindOf(room) === 'agent_stream' && a.role !== 'blocked' && user && !siteBanned(user)) {
        a.read = true;
        a.post = true;
    }
    if (!user) fail(401, 'rooms.sign_in', 'Sign in to chat');
    if (siteBanned(user)) fail(403, 'rooms.banned', 'Your account is banned from chat');
    if (!a.post) {
        if (!a.read) fail(404, 'rooms.not_found', 'No such room');
        if (!a.role) fail(403, 'rooms.join_first', a.kind === 'system' ? 'Only OpenVibe staff post announcements here' : 'Join the room to post');
        fail(403, 'rooms.read_only', a.kind === 'system' ? 'Only OpenVibe staff post announcements here' : 'Your role in this room is read-only');
    }
    // An ended party's chat stays to read, not to write (its page draws no box): a message from a page still open
    // when End landed is refused, like its remote and its clock. Asked here so a refused message never reaches Media,
    // and again in the message's own transaction (refuseEndedParty), for a message End overtook on its way.
    await refuseEndedParty(room);
    const body = String(text || '').replace(/\r\n/g, '\n').trim();
    // A message may be a file with no words (a picture alone is a message, as on any social app).
    if (!body && !(Array.isArray(attachments) && attachments.length)) fail(422, 'rooms.empty', 'Write something first');
    // A person's own Vibe chat has no other reader: longer messages, and no spam guess (pasted text has rows of = and links).
    const ownVibe = Number(room.assistant) === 1 && Number(room.owner_id) === Number(user.id);
    const max = ownVibe ? MAX_TEXT_VIBE : MAX_TEXT;
    if (body.length > max) fail(422, 'rooms.too_long', `Messages are at most ${max} characters`);
    if (!ownVibe && wordFilter.isSpam(body)) fail(422, 'rooms.spam', 'That looks like spam');
    if (!rateOk(`${room.id}:${user.id}`, now)) fail(429, 'rooms.slow_down', 'Slow down a little');
    if (room.slow_seconds > 0 && !a.moderate) {
        const last = await db.get('SELECT created_at FROM room_messages WHERE room_id = ? AND user_id = ? ORDER BY id DESC LIMIT 1', [room.id, user.id]);
        if (last && now - Date.parse(`${String(last.created_at).replace(' ', 'T')}Z`) < room.slow_seconds * 1000) fail(429, 'rooms.slow_mode', `Slow mode: one message every ${room.slow_seconds} seconds`);
    }
    // A poll vote: in a Co-pilot room, !1 to !4 chooses an option of the open poll.
    if (kindOf(room) === 'agent_stream' && /^![1-4]$/.test(body)) {
        try {
            const polls = require('../chat/agent-poll');
            const open = await polls.openPoll(room.id);
            if (open) await polls.castVote({ poll: open, user, optionId: body.slice(1) });
        } catch { /* a vote that does not count is never a failed message */ }
    }
    // What this answers, when the client sends a reply_to_id. It must be a live message of this same room.
    const replyToId = !reply_ref && Number(reply_to_id) || null;
    const replyRef = reply_ref ? await require('../chat/reply-ref').resolveRoom(reply_ref, room.id) : null;
    let replyTo = null;
    if (replyToId) {
        replyTo = await db.get('SELECT id, user_id, message, is_deleted FROM room_messages WHERE id = ? AND room_id = ?', [replyToId, room.id]);
        if (!replyTo || replyTo.is_deleted) fail(422, 'rooms.reply', 'That message is not here to reply to');
    }
    const filtered = wordFilter.check(body);
    const message = filtered.safe ? body : filtered.filtered;
    const attached = messageFiles.cleanFiles(files, user.subject_id || null);
    // The files Media stored for this person (composer.attachment@1): Media says whether they exist, are the
    // sender's and may be carried. Another person's file is a 404, exactly like one that is not there.
    const mediaFiles = await checkedAttachments(attachments, user);
    // The message's known OpenVibe link, with a second's budget: the card is stored on the row and arrives with the
    // broadcast when it is ready; a slower one fills the row later.
    // What the sender wears, asked of Live now and never waited for: the line wears it if it is back by the time the
    // line goes out (messageById), and goes out plain otherwise (decorateRows).
    ctx.ensureDecor([user.id]).catch(() => {});
    const refs = require('../chat/references');
    const [{ card, pending }, recipients] = await Promise.all([
        linkCards.forSend(message), refs.bind(message, user.id, { roomId: room.id }),
    ]);
    at.inserting = true;
    const id = await db.tx(async () => {
        await refuseEndedParty(room, { lock: true });
        const r = await db.run('INSERT INTO room_messages (room_id, user_id, subject_id, message, card, reply_to_id, reply_ref, files, mentions) VALUES (?, ?, ?, ?, ?, ?, ?::jsonb, ?::jsonb, ?::jsonb)', [room.id, user.id, user.subject_id || null, message, linkCards.toJson(card), replyToId, replyRef ? JSON.stringify(require('../chat/reply-ref').stored(replyRef)) : null, JSON.stringify(attached), recipients.length ? JSON.stringify(refs.publicRefs(recipients)) : null]);
        await db.run('UPDATE rooms SET message_count = message_count + 1, last_message_at = ov_now() WHERE id = ?', [room.id]);
        await db.run('UPDATE room_members SET last_read_id = ?, last_seen_at = ov_now() WHERE room_id = ? AND user_id = ?', [r.lastInsertRowid, room.id, user.id]);
        // What Media answered about the files, kept beside the message (the bytes live in Media).
        if (mediaFiles.length) await messageAttachments.createRows(Number(r.lastInsertRowid), mediaFiles);
        await announceMessage(room, user, Number(r.lastInsertRowid), message, now);
        return Number(r.lastInsertRowid);
    });
    // From here the message is stored. A failure after this point (a read, the activity) must never come back as a
    // refusal: the sender would get the words back and send them twice. It carries `stored` (the message's id) so
    // the socket answers "sent". The one exception is a file Media would not keep: that takes the message back, and
    // once it is taken back the send is refused.
    let takenBack = false;
    try {
        return await afterStored();
    } catch (err) {
        if (takenBack) throw err instanceof RoomError ? err : new RoomError(502, 'rooms.attachment_keep_failed', 'One of the attached files could not be kept with the message');
        if (err && typeof err === 'object') err.stored = id;
        throw err;
    }
    async function afterStored() {
        // The files live as long as the message: Media keeps them with it (the kept window, not the 24 hours
        // an unsent file has). A file that cannot be kept takes the message with it, so a room never shows a file
        // that is already gone.
        for (const att of mediaFiles) {
            let kept = false;
            try { kept = await mediaAttachments.keepAttachment(att.id, user.subject_id, String(id)); }
            catch (err) { console.warn('[Chat] could not keep the attachment ' + att.id + ': ' + err.message); }
            if (kept) continue;
            // Taken back with its files owed to Media (the ones it kept already, and this one), then asked.
            const owed = await db.tx(async () => {
                await db.run('UPDATE room_messages SET is_deleted = 1, deleted_by = ? WHERE id = ?', [user.id, id]);
                // A delete like any other: an AI pass in the meantime may have read it (server/ai/forget-words.js).
                await require('../ai/forget-words').lines(db, { room: [id] });
                return await require('../media/attachment-deletes').owe(await messageAttachments.rowsOf(id));
            });
            takenBack = true;
            await require('../media/attachment-deletes').settle(owed);
            await messageAttachments.dropRows(id);
            if (room.visibility === 'public') await announceDeleted(room, [id]);
            fail(502, 'rooms.attachment_keep_failed', 'One of the attached files could not be kept with the message');
        }
        const row = await messageById(id);
        if (pending) linkCards.fillLater('room_messages', id, pending, message);
        // General address previews are a background job: the message and its response never wait on another site.
        if (room.link_previews !== false) linkPreviews.schedule({ scope: 'room', messageId: id, text: message, room: { id: room.id, slug: room.slug } });
        // Activity: the people this names, and the person it answers (server/chat/activity.js). A failure here never
        // takes a message back.
        const activity = require('../chat/activity');
        await activity.mentionsInRoom({ room, message: row, actor: user, recipients });
        if (replyTo) await activity.replyInRoom({ room, message: row, parent: replyTo, actor: user });
        // The chat plays commands of an agent stream's room (Agent Streams S6): '!do', '!vote', and the
        // moderators' '!skip', '!remove' and '!pin'. They are handled after the message is out, so a request is
        // a message of the room and a thumbs up on it is a vote.
        if (kindOf(room) === 'agent_stream' && body.startsWith('!')) {
            try {
                await require('../chat/play-queue').handleCommand(room, user, body, { access: a, now, messageId: row.id });
            } catch (err) {
                console.error('[Chat] the play command failed:', err.message);
            }
        }
        // A message naming one of the room's AI members (@handle) gets its answer after this one is out. `ai: false` posts
        // without one (a Vibe chat's Research, Agent or Code request: the answer comes from the task instead).
        // `later`: nobody waits for this answer, so one sent while another is written comes when that one ends.
        if (ai) setImmediate(() => { require('./ai-members').afterPost(room, row, user, { timezone, later: true, agentView }).catch(() => {}); });
        return row;
    }
}

/** A message from one of the room's AI members (server/rooms/ai-members.js): user_id 0, the member's id. */
async function postAsAi(room, member, text, { now = Date.now(), how = null, card = null } = {}) {
    // Vibe's answers in its own chats may run longer than a person's message (a recipe, a plan, code).
    const message = String(text || '').trim().slice(0, Number(room.assistant) === 1 ? MAX_AI_TEXT_VIBE : MAX_TEXT);
    const id = await db.tx(async () => {
        // An AI member's answer (or a hook's line) that arrives after its party ended stays out, like a person's.
        await refuseEndedParty(room, { lock: true });
        const r = await db.run('INSERT INTO room_messages (room_id, user_id, subject_id, message, ai_member_id, how, card) VALUES (?, 0, NULL, ?, ?, ?, ?)', [room.id, message, member.id, how ? JSON.stringify(how) : null, card ? JSON.stringify(card) : null]);
        await db.run('UPDATE rooms SET message_count = message_count + 1, last_message_at = ov_now() WHERE id = ?', [room.id]);
        await announceMessage(room, { subject_id: null, username: member.handle, display_name: member.name }, Number(r.lastInsertRowid), message, now);
        return Number(r.lastInsertRowid);
    });
    if (room.link_previews !== false) linkPreviews.schedule({ scope: 'room', messageId: id, text: message, room: { id: room.id, slug: room.slug } });
    return await messageById(id);
}

/**
 * A video whose web copy Media was still making when the message was posted: ask Media again when the room
 * is read, and keep the answer once it is ready (the room draws a player only for a ready copy). At most six a
 * read, each asked again no sooner than 30 s, never longer than 1.5 s: a slow Media leaves the link as it is.
 */
const askedAt = new Map();
async function freshenPlayback(rows) {
    const now = Date.now();
    const due = [];
    for (const row of rows) {
        if (due.length >= 6) break;
        if (row.kind !== 'video' || row.playback_ready || !messageAttachments.ATTACHMENT_ID.test(String(row.attachment_id || '')) || !row.owner_subject) continue;
        if (now - (askedAt.get(row.attachment_id) || 0) < 30_000) continue;
        askedAt.set(row.attachment_id, now);
        due.push(row);
    }
    if (askedAt.size > 5000) { for (const [k, at] of askedAt) if (now - at > 60_000) askedAt.delete(k); }
    await Promise.all(due.map(async (row) => {
        let att = null;
        try {
            att = await Promise.race([mediaAttachments.attachment(row.attachment_id, row.owner_subject), new Promise((r) => setTimeout(() => r(null), 1500))]);
        } catch { att = null; }
        const pb = att && att.playback;
        if (!pb || !pb.ready || typeof pb.url !== 'string') return;
        const url = messageAttachments.mediaUrl(pb.url);
        if (!url) return;
        row.playback_url = url; row.playback_mime = pb.mime || 'video/mp4'; row.playback_ready = 1;
        const poster = messageAttachments.mediaUrl(att.poster);
        if (poster) row.poster = poster;
        try {
            await db.run('UPDATE room_message_attachments SET playback_url = ?, playback_mime = ?, playback_ready = 1, poster = COALESCE(?, poster) WHERE message_id = ? AND attachment_id = ?',
                [row.playback_url, row.playback_mime, poster || null, row.message_id, row.attachment_id]);
        } catch { /* the next read asks again */ }
    }));
}

/**
 * The files a message carries, on the message itself (media_attachments): what a reader draws them from.
 * Only a read asks Media again (a message just posted has the answer Media gave a moment ago).
 */
async function attachMedia(rows, { freshen = false } = {}) {
    const list = (Array.isArray(rows) ? rows : [rows]).filter(Boolean);
    if (!list.length) return;
    const map = await messageAttachments.rowsFor(list.map((r) => Number(r.id) || 0));
    const all = [];
    for (const row of list) for (const stored of (map.get(Number(row.id)) || [])) all.push(stored);
    // Only a read asks Media again: a message just posted has the answer Media gave a moment ago.
    if (freshen) await freshenPlayback(all);
    for (const row of list) {
        row.media_attachments = (map.get(Number(row.id)) || []).map((stored) => messageAttachments.publicReference(stored)).filter(Boolean);
    }
}

// A message an AI member wrote (ai_member_id; user_id 0) takes the member's name and handle.
const MSG_SELECT = `SELECT m.id, m.room_id, m.user_id, m.message, m.mentions, m.card, m.files, m.reply_to_id, m.reply_ref, m.created_at, m.edited_at, m.is_deleted, m.ai_member_id, m.agent_stream, m.how, m.results, m.vibe_model, m.embeds_hidden,
        CASE WHEN m.ai_member_id IS NOT NULL THEN a.handle WHEN m.agent_stream THEN 'aiagent' ELSE u.username END AS username,
        CASE WHEN m.ai_member_id IS NOT NULL THEN a.name WHEN m.agent_stream THEN 'AI agent' ELSE u.display_name END AS display_name,
        m.agent_stream, u.profile_color, u.role AS user_role, COALESCE(m.subject_id, u.subject_id) AS subject
    FROM room_messages m LEFT JOIN ctx_users u ON u.id = m.user_id AND m.ai_member_id IS NULL
    LEFT JOIN room_ai_members a ON a.id = m.ai_member_id`;
/**
 * Attach each human author's CURRENT cosmetics (name/hat/community-badge effects) to room rows, so every
 * producer — initial history, the HTTP catch-up and the live socket broadcast (post/postAsAi return
 * messageById rows) — renders a person the same way, in rooms and in the embed frame alike. AI members
 * and unequipped names stay plain. Decor is Live's, cached per author:
 *   - a read (history, the catch-up) asks Live once for the authors it lacks and waits for that one read under one
 *     deadline, DECOR_WAIT_MS (the budget chat/routes.js uses), whether the cache is cold, warm, slow or failing; a
 *     slow Live renders plain names, not a stall, and never a second read;
 *   - a delivery (`wait: false`, messageById) never waits on Live: it wears what the cache holds and warms it in the
 *     background. Lines go out in the order they were committed, so a reader's `after` cursor can never pass a line
 *     whose author's cosmetics were slow and lose it on a reconnect.
 */
const DECOR_WAIT_MS = 1500;
async function decorateRows(rows, { wait = true } = {}) {
    const list = (Array.isArray(rows) ? rows : [rows]).filter(Boolean);
    const ids = [...new Set(list.filter((r) => r.ai_member_id == null).map((r) => Number(r.user_id)).filter((id) => Number.isInteger(id) && id > 0))];
    if (ids.length) {
        const warm = Promise.resolve().then(() => ctx.ensureDecor(ids)).catch(() => { /* plain names still render */ });
        if (wait) {
            let timer;
            await Promise.race([warm, new Promise((r) => { timer = setTimeout(r, DECOR_WAIT_MS); if (timer.unref) timer.unref(); })]);
            clearTimeout(timer);
        }
    }
    await require('../chat/reply-ref').hydrateRows(list);
    for (const r of list) {
        if (!r.user_id || r.ai_member_id != null) continue;
        const prof = ctx.cachedCosmetic(r.user_id);
        if (prof.nameFX) r.nameFX = prof.nameFX;
        if (prof.hatFX) r.hatFX = prof.hatFX;
        if (prof.badgeFX) r.badgeFX = prof.badgeFX;
    }
    return rows;
}

async function messageById(id) {
    const row = await db.get(`${MSG_SELECT} WHERE m.id = ?`, [id]) || null;
    if (row) {
        row.attachments = messageFiles.attachmentRefs(messageFiles.filesOf(row));
        await attachMedia([row]);
        await linkCards.hydrate([row], 'room_messages');
        const setting = await db.get('SELECT link_previews FROM rooms WHERE id = ?', [row.room_id]);
        await linkPreviews.attach([row], 'room', { enabled: !setting || setting.link_previews !== false });
        await decorateRows(row, { wait: false });
    }
    return row;
}

/** A bounded page, newest first. `before` is an exclusive message ID cursor. */
async function historyPage(room, { before = null, limit = 50 } = {}) {
    const lim = Math.min(100, Math.max(1, Number(limit) || 50));
    const params = [room.id];
    let where = 'm.room_id = ? AND m.is_deleted = 0';
    if (before != null) { where += ' AND m.id < ?'; params.push(Number(before) || 0); }
    params.push(lim + 1);
    const rows = await db.all(`${MSG_SELECT} WHERE ${where} ORDER BY m.id DESC LIMIT ?`, params);
    const more = rows.length > lim;
    rows.length = Math.min(rows.length, lim);
    await attachMedia(rows, { freshen: true });
    await linkCards.hydrate(rows, 'room_messages');
    await linkPreviews.attach(rows, 'room', { enabled: room.link_previews !== false });
    await require('../chat/reply-ref').hydrateRows(rows);
    return { messages: rows, more };
}

/** Existing internal callers get chronological arrays; external paged readers use historyPage. */
async function history(room, { before = null, after = null, limit = 60 } = {}) {
    const lim = Math.min(200, Math.max(1, Number(limit) || 60));
    const rows = after != null
        ? await db.all(`${MSG_SELECT} WHERE m.room_id = ? AND m.id > ? AND m.is_deleted = 0 ORDER BY m.id ASC LIMIT ?`, [room.id, Number(after) || 0, lim])
        : before != null
            ? await db.all(`${MSG_SELECT} WHERE m.room_id = ? AND m.id < ? AND m.is_deleted = 0 ORDER BY m.id DESC LIMIT ?`, [room.id, Number(before) || 0, lim])
            : await db.all(`${MSG_SELECT} WHERE m.room_id = ? AND m.is_deleted = 0 ORDER BY m.id DESC LIMIT ?`, [room.id, lim]);
    for (const row of rows) row.attachments = messageFiles.attachmentRefs(messageFiles.filesOf(row));
    await attachMedia(rows, { freshen: true });
    await linkCards.hydrate(rows, 'room_messages');
    await linkPreviews.attach(rows, 'room', { enabled: room.link_previews !== false });
    return await decorateRows(after != null ? rows : rows.reverse());
}

async function markRead(room, user, lastId) {
    if (!user) return;
    const top = (await db.get('SELECT MAX(id) AS id FROM room_messages WHERE room_id = ?', [room.id]) || {}).id || 0;
    const to = Math.min(top, Number(lastId) || top);
    // A server channel keeps a read row for each member (made on joining; a channel made later gets one here).
    if (room.server_id && (await access(room, user)).role) {
        await db.run("INSERT INTO room_members (room_id, user_id, role, last_read_id, last_seen_at) VALUES (?, ?, 'member', ?, ov_now()) ON CONFLICT (room_id, user_id) DO NOTHING", [room.id, user.id, to]);
    }
    await db.run('UPDATE room_members SET last_read_id = GREATEST(last_read_id, ?), last_seen_at = ov_now() WHERE room_id = ? AND user_id = ?', [to, room.id, user.id]);
}

/**
 * The files a message carried, removed after its delete committed: Media is asked for each (the person who uploaded it
 * is named, so Media knows whose file this is), one Media did not confirm gone is asked again later
 * (server/media/attachment-deletes.js, written in the delete's transaction), and the rows go with the message.
 */
async function dropAttachments(messageId, owed) {
    await require('../media/attachment-deletes').settle(owed);
    try { await messageAttachments.dropRows(messageId); } catch { /* the rows go with the message anyway */ }
}

async function deleteMessage(room, user, messageId) {
    const m = await db.get('SELECT * FROM room_messages WHERE id = ? AND room_id = ?', [messageId, room.id]);
    if (!m || m.is_deleted) fail(404, 'rooms.no_message', 'No such message');
    const own = user && m.user_id === user.id;
    const a = await access(room, user);
    if (!own && !a.moderate) fail(403, 'rooms.not_yours', 'Only the author or a room moderator can delete this');
    const owed = await db.tx(async () => {
        // The files it carried are owed to Media with the delete: a read that fails stops the delete, never "no files".
        // Owed after the write, so this message no longer counts as carrying them (another one still may).
        await db.run('UPDATE room_messages SET is_deleted = 1, deleted_by = ? WHERE id = ?', [user.id, m.id]);
        // Its words leave the room's AI summary, memory and timeline with it (server/ai/forget-words.js); a failure stops the delete.
        await require('../ai/forget-words').lines(db, { room: [m.id] });
        const files = await messageAttachments.rowsOf(m.id);
        await require('../media/attachment-deletes').owe(files);
        if (room.visibility === 'public') await announceDeleted(room, [m.id]);
        return files;
    });
    // The files the message carried go with it: Media keeps nothing for a message that is gone.
    await dropAttachments(m.id, owed);
    if (!own) await db.logModerationAction({ scope_type: 'room', scope_id: room.slug, actor_user_id: user.id, target_user_id: m.user_id, action_type: 'delete_message', details: { message_id: m.id } });
    return m.id;
}

/**
 * Owner/mod actions on a person: add them (a role, by user id), change their role, block, unblock or
 * remove them ('none'). The role must be one of the room kind's (KIND_ROLES); mods are the owner's (or
 * chat staff's) to appoint and remove; everything else is any moderator's.
 */
async function setRole(room, actor, targetUserId, role) {
    if (room.server_id) fail(409, 'rooms.server_channel', 'Roles in a server\'s channels are set for the whole server');
    const kind = kindOf(room);
    if (!ROLES.includes(role) && role !== 'none') fail(422, 'rooms.role', 'Unknown role');
    if (role === 'owner') fail(422, 'rooms.role', 'A room has one owner');
    if (Number(room.assistant) === 1) fail(409, 'vibe.private', 'A chat with Vibe is yours alone: start a room to talk with others and Vibe');
    if (role !== 'none' && !KIND_ROLES[kind].includes(role)) fail(422, 'rooms.role_kind', `A ${kind} room has no ${role} role (its roles: ${KIND_ROLES[kind].filter((r) => r !== 'owner').join(', ')})`);
    const a = await access(room, actor);
    if (!a.moderate) fail(403, 'rooms.not_mod', 'Only the room\'s owner and moderators manage members');
    const current = await roleOf(room.id, targetUserId);
    if (current === 'owner') fail(403, 'rooms.owner', 'The owner\'s role does not change');
    if (role === 'mod' && !a.manage) fail(403, 'rooms.not_owner', 'Only the owner appoints moderators');
    if (current === 'mod' && !a.manage) fail(403, 'rooms.not_owner', 'Only the owner changes a moderator');
    const target = await ctx.getUserById(targetUserId);
    if (!target) fail(404, 'rooms.no_user', 'No such person');
    if (role === 'none') { if (current && current !== 'blocked') await db.run('DELETE FROM room_members WHERE room_id = ? AND user_id = ?', [room.id, targetUserId]); }
    else if (current) await db.run('UPDATE room_members SET role = ? WHERE room_id = ? AND user_id = ?', [role, room.id, targetUserId]);
    else await db.run('INSERT INTO room_members (room_id, user_id, role) VALUES (?, ?, ?)', [room.id, targetUserId, role]);
    const action = role === 'blocked' && current !== 'blocked' ? 'room_block'
        : current === 'blocked' && role !== 'blocked' ? 'room_unblock'
            : role === 'mod' && current !== 'mod' ? 'room_mod_add'
                : current === 'mod' && role !== 'mod' ? 'room_mod_remove'
                    : role === 'speaker' && current !== 'speaker' ? 'room_speaker_add'
                        : current === 'speaker' && role !== 'speaker' ? 'room_speaker_remove' : null;
    if (action) await db.logModerationAction({ scope_type: 'room', scope_id: room.slug, actor_user_id: actor.id, target_user_id: targetUserId, action_type: action, details: { from: current, to: role } });
    // Blocked: what the Network was already told from this room comes out of their dot and their bell.
    if (role === 'blocked') require('../chat/activity-notify').withdrawLater(targetUserId);
    if (role !== 'blocked' && role !== 'none' && current !== role && Number(targetUserId) !== Number(actor.id)) {
        await require('../chat/activity').roleGiven({ targetUserId, actor, role, roomId: room.id });
    }
    return role;
}

/** A screen share link from OpenVibe.Bot (screen_url), or null to clear; anything else is refused. */
const SCREEN_RE = /^https:\/\/openvibe\.bot\/screen\/[A-Za-z0-9_-]{40,60}$/;
function screenUrlOf(v) {
    const s = String(v == null ? '' : v).trim();
    if (!s) return null;
    if (!SCREEN_RE.test(s)) fail(422, 'rooms.screen_url', 'A shared screen is a link from OpenVibe.Bot: https://openvibe.bot/screen/…');
    return s;
}

async function update(room, actor, { name, topic, visibility, slow_seconds, join_role, screen_url, workspace, ai_insight, link_previews } = {}, { fromServer = false, minName = 3 } = {}) {
    if (!(await access(room, actor)).manage) fail(403, 'rooms.not_owner', 'Only the owner changes the room');
    // A server's channel follows the server's visibility, and is changed through the server (servers.js).
    if (room.server_id && !fromServer && visibility != null && visibility !== room.visibility) fail(409, 'rooms.server_channel', 'A channel is as public as its server: change the server instead');
    const next = { ...room };
    if (name != null) { const n = String(name).replace(/\s+/g, ' ').trim(); if (n.length < minName || n.length > 40 || !wordFilter.check(n).safe) fail(422, 'rooms.name', `Room names are ${minName} to 40 characters`); next.name = n; }
    if (topic != null) next.topic = String(topic).replace(/\s+/g, ' ').trim().slice(0, 200) || null;
    if (visibility != null) { if (!['public', 'private'].includes(visibility)) fail(422, 'rooms.visibility', 'Visibility is public or private'); next.visibility = visibility; }
    if (Number(room.assistant) === 1 && next.visibility !== 'private') fail(409, 'vibe.private', 'A chat with Vibe stays private');
    if (slow_seconds != null) { const v = Number(slow_seconds); if (!Number.isInteger(v) || v < 0 || v > 600) fail(422, 'rooms.slow', 'Slow mode is 0 to 600 seconds'); next.slow_seconds = v; }
    if (link_previews != null) next.link_previews = link_previews === true || link_previews === 1 || link_previews === '1' || link_previews === 'on';
    if (join_role != null && join_role !== '') {
        if (kindOf(room) !== 'call' || !JOIN_ROLES_CALL.includes(join_role)) fail(422, 'rooms.join_role', 'People join a call room as speakers, participants or viewers');
        next.join_role = join_role;
    }
    // A community room's owner makes it a workspace (a work queue beside the conversation, alerts, a shared screen) or
    // a plain room again; the staff room stays one, and a call, a channel or a chat with Vibe never becomes one.
    if (workspace !== undefined && workspace !== null) {
        const on = workspace === true || workspace === 1 || workspace === '1' || workspace === 'on';
        if (on !== isWorkspace(room)) {
            if (room.slug === 'staff') fail(409, 'rooms.staff_room', 'The staff room stays a workspace');
            if (on && (kindOf(room) !== 'community' || room.server_id || Number(room.assistant) === 1)) fail(409, 'rooms.workspace_kind', 'Only a community room becomes a workspace');
            next.workspace = on ? 1 : 0;
            if (!on) next.screen_url = null;
        }
    }
    if (screen_url !== undefined && isWorkspace(next)) next.screen_url = screenUrlOf(screen_url);
    else if (screen_url !== undefined && screen_url !== '' && screen_url !== null) fail(409, 'rooms.not_workspace', 'Only a workspace room shows a shared screen');
    // The room's AI insight (plan 2026-11-10, part 2): the owner turns it on or off; without a choice the
    // default (public on, private off) applies. A chat with Vibe never records one.
    if (ai_insight !== undefined && ai_insight !== null) {
        if (Number(room.assistant) === 1 && (ai_insight === true || ai_insight === 1 || ai_insight === '1' || ai_insight === 'on')) fail(409, 'rooms.insight_vibe', 'A chat with Vibe is never summarised');
        next.ai_insight = (ai_insight === true || ai_insight === 1 || ai_insight === '1' || ai_insight === 'on') ? 1 : 0;
    }
    const sv = require('../web/server-views');
    await db.tx(async () => {
        await db.run('UPDATE rooms SET name = ?, topic = ?, visibility = ?, slow_seconds = ?, join_role = ?, screen_url = ?, workspace = ?, ai_insight = ?, link_previews = ? WHERE id = ?', [next.name, next.topic, next.visibility, next.slow_seconds, next.join_role == null ? null : next.join_role, next.screen_url == null ? null : next.screen_url, Number(next.workspace) === 1 ? 1 : 0, next.ai_insight == null ? null : Number(next.ai_insight), next.link_previews !== false, room.id]);
        // Public → private: everything the room published stops being replayable on the realtime plane.
        if (room.visibility === 'public' && next.visibility === 'private') {
            await announceDeleted(room, (await db.all('SELECT id FROM room_messages WHERE room_id = ? AND is_deleted = 0 ORDER BY id', [room.id])).map((r) => r.id));
        }
        // A public room is bound to its owner in Media (a server's channel to its server's): a change of visibility is
        // queued with the update itself, so a withdrawal Media misses is sent again (migration 0164).
        if (room.visibility !== next.visibility) await sv.queueOwnership(await sv.refsOfRooms([room.id]));
    });
    // A server's own update sends once for all its channels (fromServer); a room changed by itself sends now. Not
    // awaited: the callers refresh the room's sockets (applyRoomChange) as soon as this returns, so a guest following a
    // room just made private is out of it at once, not after Media answers or times out. The send is in the outbox
    // with the change, so the drain needs nobody to wait for it.
    if (room.visibility !== next.visibility && !fromServer) void sv.flushOwnershipOutbox().catch(() => false);
    return await publicRoom(await db.get('SELECT * FROM rooms WHERE id = ?', [room.id]));
}

/**
 * The room's link previews switch: its owner and its moderators set it (server/rooms/routes.js). Off: no new
 * address in the room is fetched, and the reads show no previews. The room's own setting, not the PATCH above
 * (which only the owner may use).
 */
async function setLinkPreviews(room, actor, on) {
    const a = await access(room, actor);
    if (!a.moderate) fail(403, 'rooms.not_mod', 'Only the room\'s owner and moderators change this');
    const value = on === true || on === 1 || on === '1' || on === 'on';
    await db.run('UPDATE rooms SET link_previews = ? WHERE id = ?', [value, room.id]);
    return await publicRoom(await db.get('SELECT * FROM rooms WHERE id = ?', [room.id]));
}

/** The room's people, by role. `seen` adds last_seen_at (moderators only: it is presence). */
async function members(room, { seen = false, subjects = false } = {}) {
    // A server's channel: the server's people, with the role each has in the channel.
    if (room.server_id) {
        const server = await require('./servers').byId(room.server_id);
        if (!server) return [];
        const as = (r) => (r === 'owner' ? 'owner' : r === 'admin' || r === 'mod' ? 'mod' : kindOf(room) === 'call' ? joinRoleOf(room) : 'member');
        return (await require('./servers').members(server, { subjects })).map((m) => ({ user_id: m.user_id, subject_id: m.subject_id, role: as(m.role), server_role: m.role, username: m.username, display_name: m.display_name }));
    }
    const order = `CASE m.role ${Object.entries(ROLE_ORDER).map(([r, n]) => `WHEN '${r}' THEN ${n}`).join(' ')} ELSE 9 END`;
    return await db.all(`SELECT m.user_id${subjects ? ', u.subject_id' : ''}, m.role, u.username, u.display_name${seen ? ', m.last_seen_at' : ''} FROM room_members m LEFT JOIN ctx_users u ON u.id = m.user_id
        WHERE m.room_id = ? ORDER BY ${order}, lower(u.username) LIMIT 500`, [room.id]);
}

// ── Attachments: the room's side of a link from another service (a Community space) ──
// The other service keeps the link (Community stores the room on the space) and checks its own side
// (the space's owner or staff); Chat checks that the person attaching manages this room. So one person
// holding both ends makes the link, with their own Network token: no service grant is involved.

function attachmentShape(r) {
    return { service: r.service, resource: r.resource, title: r.title || null, attached_by: r.attached_by, created_at: r.created_at };
}

/** Attach the room to { service, resource, title? }. Idempotent: → { attachment, created }. Managers only. */
async function attach(room, user, { service, resource, title } = {}) {
    await ensureSchema();
    if (!user) fail(401, 'rooms.sign_in', 'Sign in first');
    if (!(await access(room, user)).manage) fail(403, 'rooms.not_owner', 'Only the room\'s owner attaches it elsewhere');
    const svc = ATTACH_SERVICES[service];
    if (!svc) fail(422, 'rooms.attach_service', `A room attaches to: ${Object.keys(ATTACH_SERVICES).join(', ')}`);
    const res = String(resource || '').toLowerCase();
    if (!svc.resource.test(res)) fail(422, 'rooms.attach_resource', `That is not a ${service} ${svc.noun}`);
    const t = title == null ? null : String(title).replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80) || null;
    const existing = await db.get('SELECT * FROM room_attachments WHERE room_id = ? AND service = ? AND resource = ?', [room.id, service, res]);
    if (existing) {
        if (t && t !== existing.title) await db.run('UPDATE room_attachments SET title = ? WHERE room_id = ? AND service = ? AND resource = ?', [t, room.id, service, res]);
        return { attachment: attachmentShape({ ...existing, title: t || existing.title }), created: false };
    }
    await db.run('INSERT INTO room_attachments (room_id, service, resource, title, attached_by, attached_by_subject) VALUES (?, ?, ?, ?, ?, ?)', [room.id, service, res, t, user.id, user.subject_id || null]);
    return { attachment: attachmentShape(await db.get('SELECT * FROM room_attachments WHERE room_id = ? AND service = ? AND resource = ?', [room.id, service, res])), created: true };
}

/** Remove an attachment: the room's managers, or the person who made it. Idempotent: → { removed }. */
async function detach(room, user, service, resource) {
    await ensureSchema();
    if (!user) fail(401, 'rooms.sign_in', 'Sign in first');
    const row = await db.get('SELECT * FROM room_attachments WHERE room_id = ? AND service = ? AND resource = ?', [room.id, String(service || ''), String(resource || '').toLowerCase()]);
    // Refused before "not attached": otherwise a member could tell which attachments exist (only the
    // owner may list them) from 403 versus { removed: false }.
    if (!(await access(room, user)).manage && !(row && row.attached_by === user.id)) fail(403, 'rooms.not_owner', 'Only the room\'s owner, or whoever attached it, detaches it');
    if (!row) return { removed: false };
    await db.run('DELETE FROM room_attachments WHERE room_id = ? AND service = ? AND resource = ?', [room.id, row.service, row.resource]);
    return { removed: true };
}

async function attachments(room) {
    await ensureSchema();
    return (await db.all('SELECT * FROM room_attachments WHERE room_id = ? ORDER BY created_at, service, resource', [room.id])).map(attachmentShape);
}

function _reset() { _rate.clear(); }

// What every room's page states about posting (market outcome: "every room shows its rules and rate limits").
const LIMITS = Object.freeze({ maxText: MAX_TEXT, rateMax: RATE.max, rateSeconds: RATE.windowMs / 1000 });

module.exports = {
    LIMITS,
    isWorkspace, isStaffRoom,
    postAsAi,
    ensureSchema, create, list, bySlug, byId, access, viewsCounted, join, leave, post, editMessage, history, historyPage, markRead, deleteMessage, setRole, update, setLinkPreviews, members, publicRoom, messageById,
    attach, detach, attachments, joinRoleOf, unreadTotal, isStaff, siteBanned, insightOn, POSTERS, TALKERS,
    RoomError, SLUG_RE, KINDS, ROLES, KIND_ROLES, JOIN_ROLE, JOIN_ROLES_CALL, ATTACH_SERVICES, _reset,
};
