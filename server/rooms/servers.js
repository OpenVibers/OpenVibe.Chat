'use strict';
/**
 * Servers (migration 0013; owner 2026-09-28 Q14: friend groups and couples first, then communities with servers,
 * channels and voice). A server is a group of rooms, its channels, with one membership and one set of roles:
 *
 *   chat_servers         slug (/s/<slug>), name, description, visibility (public: listed, anyone reads, signed-in
 *                        people join; private: only people with an invite), owner
 *   chat_server_members  role: owner (the creator, one), admin, mod, member, blocked (banned from the server)
 *   chat_server_invites  /join/<code>: any number of uses or a cap, never expiring or after a while, revocable
 *   rooms.server_id      a channel: a text channel is a community room, a voice channel a call room (its call is
 *                        the room's call, so voice works like any call room: who talks follows the role)
 *
 * What a person may do in a channel comes from the server (channelAccess, which rooms.access() calls for any room
 * with a server): the room's own room_members rows only keep where each person read up to.
 *
 *   server role   read  post  voice: talk                 moderate (delete, kick, ban)   manage (channels, settings, invites)
 *   owner         yes   yes   yes                         yes                            yes, and appoints admins
 *   admin         yes   yes   yes                         yes                            yes, and appoints mods
 *   mod           yes   yes   yes                         yes (members only)             -
 *   member        yes   yes   as the channel says (speakers by default)  -                -
 *   none          public server: read and listen; private server: nothing, not even that it exists
 *   blocked       nothing
 *   chat staff (staff.moderation.chat): read, moderate and manage every server; a site ban: no posting, no talking
 *
 * Every action on another person is logged with db.logModerationAction (scope server:<slug>).
 */
const crypto = require('crypto');
const db = require('../db/database');
const ctx = require('../live-context');
const wordFilter = require('../chat/word-filter');
const rooms = require('./rooms');
const contracts = require('openvibe-contracts');

const { RoomError } = rooms;
const fail = (status, code, message) => { throw new RoomError(status, code, message); };

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/;
const RESERVED = new Set(['new', 'servers', 'settings', 'join', 'invite', 'invites', 'api', 'admin', 'staff', 'help', 'explore', 'discover', 'openvibe']);
// OpenVibe's own server (/s/openvibe): only chat staff may take this reserved address, and the pages mark it Official
// and list it first, so the official place is never a look-alike someone else registered.
const OFFICIAL_SLUG = 'openvibe';
const ROLES = ['owner', 'admin', 'mod', 'member', 'blocked'];
const RANK = { owner: 0, admin: 1, mod: 2, member: 3, blocked: 4 };
const CHANNEL_KINDS = { text: 'community', voice: 'call', forum: 'community', stage: 'call' };
/** Channel names the server's own pages use (/s/<server>/settings …). */
const CHANNEL_RESERVED = new Set(['settings', 'join', 'leave', 'channels', 'invites', 'members', 'delete']);
const MAX_SERVERS_PER_OWNER = 5;
const MAX_CHANNELS = 50;
const MAX_INVITES = 25;
const MAX_RULES = 4000;
const MAX_SELF_ROLES = 10;
const INVITE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

const isStaff = (user) => rooms.isStaff(user);

/** A JSON text column of names ({ name, color } for a server's roles, plain names for a member's picks). */
function parseList(v) {
    try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a : []; } catch { return []; }
}
/** The roles a server offers its members: [{ name, color }], names unique, at most MAX_SELF_ROLES. */
function selfRolesOf(server) {
    return parseList(server && server.self_roles)
        .map((r) => ({ name: String((r && r.name) || '').slice(0, 24), color: /^#[0-9a-f]{3,8}$/i.test(String((r && r.color) || '')) ? r.color : null }))
        .filter((r) => r.name)
        .slice(0, MAX_SELF_ROLES);
}
/** Does a server ask anyone joining to read its rules or pick roles? */
function hasOnboarding(server) {
    return !!(server && typeof server.rules === 'string' && server.rules.trim()) || selfRolesOf(server).length > 0;
}

function slugify(name) {
    return String(name || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/g, '');
}
const cleanName = (v, min, max) => {
    const n = String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    return n.length >= min && n.length <= max ? n : null;
};
const randomCode = (n) => Array.from(crypto.randomBytes(n), (b) => INVITE_ALPHABET[b % INVITE_ALPHABET.length]).join('');
// Shared thread ids (common.thread-reference@1, plan-connected-content-1219): minted once at
// channel creation, never a service-local integer. 26 Crockford-base32 chars after the prefix.
const THREAD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const mintThreadId = () => `thr_${Array.from(crypto.randomBytes(26), (b) => THREAD_ALPHABET[b % 32]).join('')}`;
// The reference itself is common.thread-reference@1 (OpenVibe.Contracts#545). Chat mints and keeps the
// id from now on, but publishes the reference only once the pinned openvibe-contracts carries that
// contract and the reference validates against it: no consumer reads a shape that no released,
// pinned contract defines. Until the pin round brings it in, every channel shows `thread: null`.
const THREAD_CONTRACT = 'common.thread-reference@1';
let threadCheck;   // undefined: not looked up yet; null: the pinned contracts lack it; else a validator
function threadContract() {
    if (threadCheck === undefined) {
        try { contracts.resolve(THREAD_CONTRACT); threadCheck = (ref) => contracts.validate(THREAD_CONTRACT, ref).valid; } catch { threadCheck = null; }
    }
    return threadCheck;
}
function threadRef(r) {
    const check = r.thread_id ? threadContract() : null;
    if (!check) return null;
    const ref = {
        id: r.thread_id, kind: 'channel',
        // The owner id is the room's immutable globally-unique slug (ch<random>), never the
        // per-server channel_slug: two servers both have a 'general', and an archived channel's
        // slug is reused by its replacement -- a channel_slug owner id would collide both ways.
        owner: { service: 'chat', type: 'channel', id: r.slug },
        // A linked Community space holds independent topic threads with their own thread refs;
        // this Chat conversation is never one of them, so no 'forum' view is claimed (the
        // forum_space link serves the /forum routes only).
        views: ['channel'],
    };
    return check(ref) ? ref : null;
}

async function bySlug(slug) { return await db.get('SELECT * FROM chat_servers WHERE slug = ? AND archived_at IS NULL', [String(slug || '').toLowerCase()]) || null; }
async function byId(id) { return await db.get('SELECT * FROM chat_servers WHERE id = ? AND archived_at IS NULL', [Number(id)]) || null; }
async function roleIn(serverId, userId) {
    if (!userId) return null;
    return (await db.get('SELECT role FROM chat_server_members WHERE server_id = ? AND user_id = ?', [serverId, userId]) || {}).role || null;
}

/** What `user` may do in the server itself: { role, read, member, moderate, manage, owner }. */
async function access(server, user) {
    const role = user ? await roleIn(server.id, user.id) : null;
    const staff = isStaff(user);
    const blocked = role === 'blocked';
    const member = !!role && !blocked;
    return {
        role, member, staff,
        read: !blocked && (server.visibility === 'public' || member || staff),
        moderate: !!user && !blocked && (['owner', 'admin', 'mod'].includes(role) || staff),
        manage: !!user && !blocked && (['owner', 'admin'].includes(role) || staff),
        owner: !!user && role === 'owner',
    };
}

/**
 * What `user` may do in a channel (a room with server_id): the room's access shape (rooms.access), decided by the
 * server role. A channel of a server that is gone reads as nothing.
 */
async function channelAccess(room, user) {
    const kind = room.kind === 'call' ? 'call' : 'community';
    const server = await byId(room.server_id);
    if (!server) return { role: null, kind, read: false, post: false, join: false, talk: false, moderate: false, manage: false, server: null, server_role: null };
    const a = await access(server, user);
    const srole = a.role;
    // Server owner → room owner; admins and moderators → room moderators; members → the channel's member role.
    let stageSpeaker = false;
    if (room.stage_channel && user && a.member) stageSpeaker = !!await db.get('SELECT 1 FROM chat_stage_speakers WHERE room_id = ? AND user_id = ?', [room.id, user.id]);
    const vrole = !a.member ? null : srole === 'owner' ? 'owner' : RANK[srole] <= RANK.mod ? 'mod' : kind === 'call' ? (room.stage_channel ? (stageSpeaker ? 'speaker' : 'participant') : rooms.joinRoleOf(room)) : 'member';
    const banned = rooms.siteBanned(user);
    const timedOut = !!user && !!await db.get('SELECT 1 FROM chat_server_timeouts WHERE server_id = ? AND user_id = ? AND expires_at > now()', [server.id, user.id]);
    const post = !!user && a.read && !banned && !timedOut && a.member && rooms.POSTERS[kind].has(vrole);
    const join = kind === 'call' && a.read;
    const talk = join && !!user && !banned && ((a.member && rooms.TALKERS.has(vrole)) || a.staff);
    return { role: vrole, kind, read: a.read, post, join, talk, moderate: a.moderate, manage: a.manage, server: server.slug, server_role: srole };
}

function publicServer(s, extra = {}) {
    if (!s) return null;
    return {
        id: Number(s.id), slug: s.slug, name: s.name, description: s.description || null, visibility: s.visibility,
        official: s.slug === OFFICIAL_SLUG, members: Number(s.member_count) || 0, created_at: s.created_at,
        category: s.category || null, picture_url: s.picture_url || null, template: s.template || null, ...extra,
        rules: typeof s.rules === 'string' && s.rules.trim() ? s.rules : null, self_roles: selfRolesOf(s),
        featured: !!s.featured_at,
    };
}

/** A channel as the server shows it. */
function publicChannel(r, extra = {}) {
    return {
        slug: r.channel_slug, room: r.slug, name: r.name, topic: r.topic || null, kind: r.forum_space ? 'forum' : r.stage_channel ? 'stage' : r.kind === 'call' ? 'voice' : 'text',
        thread: threadRef(r),
        position: Number(r.position) || 0, message_count: Number(r.message_count) || 0, last_message_at: r.last_message_at || null,
        category: r.category || null,
        ...(r.kind === 'call' ? { call_channel: `room-${r.slug}`, join_role: r.stage_channel ? 'participant' : rooms.joinRoleOf(r) } : {}), ...extra,
    };
}

/** The server's channels, text first, each kind in its order. `user` adds unread counts (members). */
async function channels(server, user = null) {
    const rows = await db.all(`SELECT r.* ${user ? ', m.last_read_id' : ''} FROM rooms r
        ${user ? 'LEFT JOIN room_members m ON m.room_id = r.id AND m.user_id = ?' : ''}
        WHERE r.server_id = ? AND r.archived_at IS NULL ORDER BY CASE r.kind WHEN 'call' THEN 1 ELSE 0 END, r.position, r.id`,
    user ? [user.id, server.id] : [server.id]);
    if (!user) return rows.map((r) => publicChannel(r));
    const out = [];
    for (const r of rows) {
        const unread = r.kind === 'call' && !r.message_count ? 0 : Number((await db.get(
            'SELECT COUNT(*) AS n FROM room_messages WHERE room_id = ? AND id > ? AND is_deleted = 0 AND user_id != ?', [r.id, Number(r.last_read_id) || 0, user.id]) || {}).n) || 0;
        out.push(publicChannel(r, { unread: r.last_read_id == null ? Math.min(unread, 99) : unread }));
    }
    return out;
}
async function channelBySlug(server, channelSlug) {
    return await db.get('SELECT * FROM rooms WHERE server_id = ? AND channel_slug = ? AND archived_at IS NULL', [server.id, String(channelSlug || '').toLowerCase()]) || null;
}

async function insertChannel(server, user, { name, kind, topic = null, position = null, community_space = null }) {
    const n = cleanName(name, 1, 40);
    if (!n) fail(422, 'servers.channel_name', 'Channel names are 1 to 40 characters');
    if (wordFilter.check(n).safe === false) fail(422, 'servers.channel_name_filtered', 'That channel name is not allowed');
    const roomKind = CHANNEL_KINDS[kind];
    if (!roomKind) fail(422, 'servers.channel_kind', 'A channel is text, voice, forum or stage');
    if (kind === 'forum' && require('../settings').value('forum_channels_enabled', null, true) !== true) fail(403, 'servers.forum_disabled', 'Forum channels are not enabled');
    if (kind === 'forum' && !require('./community-forum').slugOf(community_space)) fail(422, 'servers.forum_space', 'Connect a valid Community forum address');
    if (kind === 'stage' && require('../settings').value('stage_channels_enabled', null, true) !== true) fail(403, 'servers.stage_disabled', 'Stage channels are not enabled');
    const count = Number((await db.get('SELECT COUNT(*) AS n FROM rooms WHERE server_id = ? AND archived_at IS NULL', [server.id]) || {}).n) || 0;
    if (count >= MAX_CHANNELS) fail(429, 'servers.too_many_channels', `A server has up to ${MAX_CHANNELS} channels`);
    let cs = slugify(n) || (kind === 'voice' ? 'voice' : 'chat');
    if (cs.length < 2 || CHANNEL_RESERVED.has(cs)) cs = `${cs}-${kind}`;
    for (let i = 2; await channelBySlug(server, cs); i++) cs = `${slugify(n).slice(0, 28) || kind}-${i}`;
    let roomSlug;
    do { roomSlug = `ch${randomCode(12)}`; } while (await db.get('SELECT 1 FROM rooms WHERE slug = ?', [roomSlug]));
    const pos = position != null ? position : Number((await db.get('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM rooms WHERE server_id = ? AND kind = ?', [server.id, roomKind]) || {}).p) || 0;
    const t = topic ? String(topic).replace(/\s+/g, ' ').trim().slice(0, 200) || null : null;
    // The server owns its channels: owner_subject stays empty, so a person's own-room tools never act on one.
    // Text and forum channels are threads (plan-connected-content-1219): mint the shared id here,
    // once, so every view and service names the same conversation. Voice/stage channels carry none.
    let threadId = null;
    if (kind === 'text' || kind === 'forum') {
        do { threadId = mintThreadId(); } while (await db.get('SELECT 1 FROM rooms WHERE thread_id = ?', [threadId]));
    }
    const r = await db.run(`INSERT INTO rooms (slug, name, topic, kind, visibility, owner_id, owner_subject, join_role, server_id, channel_slug, position, forum_space, stage_channel, thread_id)
                            VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
    [roomSlug, n, t, roomKind, server.visibility, server.owner_id, roomKind === 'call' ? (kind === 'stage' ? 'participant' : 'speaker') : null, server.id, cs, pos, kind === 'forum' ? String(community_space).toLowerCase() : null, kind === 'stage', threadId]);
    if (kind === 'stage') await db.run('INSERT INTO chat_stage_sessions (room_id, topic) VALUES (?, ?)', [r.lastInsertRowid, t]);
    return await db.get('SELECT * FROM rooms WHERE id = ?', [r.lastInsertRowid]);
}

async function create(user, { name, slug, description, visibility = 'public', category = null, picture_url = null, template = null } = {}) {
    if (!user) fail(401, 'servers.sign_in', 'Sign in to create a server');
    if (rooms.siteBanned(user)) fail(403, 'servers.banned', 'Your account is banned from chat');
    const n = cleanName(name, 2, 40);
    if (!n) fail(422, 'servers.name', 'Server names are 2 to 40 characters');
    if (wordFilter.check(n).safe === false) fail(422, 'servers.name_filtered', 'That server name is not allowed');
    const s = slug ? String(slug).toLowerCase().trim() : slugify(n);
    if (!SLUG_RE.test(s) || (RESERVED.has(s) && !(s === OFFICIAL_SLUG && isStaff(user)))) fail(422, 'servers.slug', 'Server addresses are 3 to 32 lowercase letters, numbers and dashes (and not a reserved word)');
    if (!['public', 'private'].includes(visibility)) fail(422, 'servers.visibility', 'A server is public or private');
    const d = description ? String(description).replace(/\s+/g, ' ').trim().slice(0, 300) || null : null;
    if (d && wordFilter.check(d).safe === false) fail(422, 'servers.description_filtered', 'That description is not allowed');
    const owned = Number((await db.get('SELECT COUNT(*) AS n FROM chat_servers WHERE owner_id = ? AND archived_at IS NULL', [user.id]) || {}).n) || 0;
    if (owned >= MAX_SERVERS_PER_OWNER && !isStaff(user)) fail(429, 'servers.too_many', `You can own up to ${MAX_SERVERS_PER_OWNER} servers`);
    if (await db.get('SELECT 1 FROM chat_servers WHERE slug = ?', [s])) fail(409, 'servers.taken', 'That server address is taken');
    // The template decides the channels a new server starts with (server/rooms/server-templates.js); a blank
    // server keeps #general and the Lounge.
    const tpl = require('./server-templates').byId(template);
    const cat = require('./server-templates').category(category);
    const pic = picture_url ? String(picture_url).slice(0, 500) : null;
    const id = await db.tx(async () => {
        const r = await db.run('INSERT INTO chat_servers (slug, name, description, visibility, owner_id, owner_subject, member_count, category, picture_url, template) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)',
            [s, n, d, visibility, user.id, user.subject_id || null, cat, pic, tpl ? tpl.id : null]);
        const server = await db.get('SELECT * FROM chat_servers WHERE id = ?', [r.lastInsertRowid]);
        await db.run("INSERT INTO chat_server_members (server_id, user_id, role) VALUES (?, ?, 'owner')", [server.id, user.id]);
        const channels = (tpl ? tpl.channels : [{ name: 'general', kind: 'text', topic: 'Say hello' }, { name: 'Lounge', kind: 'voice' }]);
        for (const [i, c] of channels.entries()) await insertChannel(server, user, { name: c.name, kind: c.kind, topic: c.topic || (i === 0 ? 'Say hello' : null), position: i });
        await db.run("INSERT INTO room_members (room_id, user_id, role, last_read_id, last_seen_at) SELECT id, ?, 'member', 0, ov_now() FROM rooms WHERE server_id = ?", [user.id, server.id]);
        return Number(server.id);
    });
    return publicServer(await byId(id), { role: 'owner' });
}

/** The servers `user` is in (with unread counts), and public servers by size. */
async function list(user, { limit = 50 } = {}) {
    const lim = Math.min(100, Math.max(1, Number(limit) || 50));
    const pub = (await db.all("SELECT * FROM chat_servers WHERE visibility = 'public' AND archived_at IS NULL ORDER BY (slug = ?) DESC, member_count DESC, id DESC LIMIT ?", [OFFICIAL_SLUG, lim])).map((s) => publicServer(s));
    if (!user) return { public: pub, mine: [] };
    const rows = await db.all(`SELECT s.*, m.role FROM chat_server_members m JOIN chat_servers s ON s.id = m.server_id
        WHERE m.user_id = ? AND m.role != 'blocked' AND s.archived_at IS NULL ORDER BY m.joined_at, s.id`, [user.id]);
    const mine = [];
    for (const s of rows) {
        const unread = Number((await db.get(`SELECT COUNT(*) AS n FROM rooms r JOIN room_members rm ON rm.room_id = r.id AND rm.user_id = ?
            JOIN room_messages x ON x.room_id = r.id AND x.id > rm.last_read_id AND x.is_deleted = 0 AND x.user_id != ?
            WHERE r.server_id = ? AND r.archived_at IS NULL`, [user.id, user.id, s.id]) || {}).n) || 0;
        mine.push(publicServer(s, { role: s.role, unread }));
    }
    return { public: pub, mine };
}

async function syncCount(server) {
    await db.run("UPDATE chat_servers SET member_count = (SELECT COUNT(*) FROM chat_server_members WHERE server_id = ? AND role != 'blocked'), updated_at = ov_now() WHERE id = ?", [server.id, server.id]);
}

/** A valid invite by its code (with its server), or null. */
async function inviteByCode(code) {
    const c = String(code || '').toLowerCase();
    if (!/^[a-z0-9]{6,16}$/.test(c)) return null;
    const inv = await db.get('SELECT * FROM chat_server_invites WHERE code = ? AND revoked_at IS NULL', [c]);
    if (!inv) return null;
    if (inv.expires_at && Date.parse(inv.expires_at) <= Date.now()) return null;
    if (inv.max_uses != null && inv.uses >= inv.max_uses) return null;
    const server = await byId(inv.server_id);
    return server ? { invite: inv, server } : null;
}

/** Join: a public server, or any server with a valid invite. → the caller's role. */
async function join(server, user, { invite = null } = {}) {
    if (!user) fail(401, 'servers.sign_in', 'Sign in to join a server');
    const role = await roleIn(server.id, user.id);
    if (role === 'blocked') fail(403, 'servers.blocked', 'You are banned from this server');
    if (role) return role;
    let inv = null;
    if (invite) {
        const found = await inviteByCode(invite);
        if (!found || Number(found.server.id) !== Number(server.id)) fail(410, 'servers.invite_invalid', 'That invite has expired or was used up');
        inv = found.invite;
    }
    // A private server is not there for someone without an invite (the same answer as a missing one).
    if (server.visibility !== 'public' && !inv && !isStaff(user)) fail(404, 'servers.not_found', 'No such server');
    await db.tx(async () => {
        await db.run("INSERT INTO chat_server_members (server_id, user_id, role) VALUES (?, ?, 'member') ON CONFLICT DO NOTHING", [server.id, user.id]);
        // Everything already in the channels counts as read: a new member starts with nothing unread.
        await db.run(`INSERT INTO room_members (room_id, user_id, role, last_read_id, last_seen_at)
                      SELECT r.id, ?, 'member', COALESCE((SELECT MAX(x.id) FROM room_messages x WHERE x.room_id = r.id), 0), ov_now()
                        FROM rooms r WHERE r.server_id = ? AND r.archived_at IS NULL
                      ON CONFLICT (room_id, user_id) DO NOTHING`, [user.id, server.id]);
        if (inv) await db.run('UPDATE chat_server_invites SET uses = uses + 1 WHERE code = ?', [inv.code]);
        await syncCount(server);
    });
    return 'member';
}

async function dropFromChannels(server, userId) {
    await db.run('DELETE FROM room_members WHERE user_id = ? AND room_id IN (SELECT id FROM rooms WHERE server_id = ?)', [userId, server.id]);
}

async function leave(server, user) {
    const role = await roleIn(server.id, user && user.id);
    if (role === 'owner') fail(409, 'servers.owner_leaves', 'The owner cannot leave their server');
    if (!role || role === 'blocked') return;
    await db.tx(async () => {
        await db.run('DELETE FROM chat_server_members WHERE server_id = ? AND user_id = ?', [server.id, user.id]);
        await dropFromChannels(server, user.id);
        await syncCount(server);
    });
}

/**
 * Change someone's role: admin, mod, member, blocked (a ban) or none (kick). The owner appoints and removes admins;
 * admins appoint mods; mods kick and ban members. Nobody acts on someone of their own rank or above, and nobody
 * changes the owner.
 */
async function setRole(server, actor, targetUserId, role) {
    if (!ROLES.includes(role) && role !== 'none') fail(422, 'servers.role', 'Unknown role');
    if (role === 'owner') fail(422, 'servers.role', 'A server has one owner');
    const a = await access(server, actor);
    if (!a.moderate) fail(403, 'servers.not_mod', 'Only the server\'s owner, admins and moderators manage members');
    const target = await ctx.getUserById(Number(targetUserId));
    if (!target) fail(404, 'servers.no_user', 'No such person');
    const current = await roleIn(server.id, target.id);
    if (current === 'owner') fail(403, 'servers.owner', 'The owner\'s role does not change');
    const mine = a.staff ? -1 : RANK[a.role];
    const need = (r) => (r === 'admin' ? RANK.owner : r === 'mod' ? RANK.admin : RANK.mod);
    const RANK_REFUSAL = { admin: 'Only the owner appoints admins', mod: 'Only the owner and admins appoint moderators' };
    if (mine > need(role === 'none' || role === 'blocked' || role === 'member' ? 'member' : role)) fail(403, 'servers.rank', RANK_REFUSAL[role] || 'Only the owner, admins and moderators manage members');
    if (current && current !== 'blocked' && current !== 'member' && mine >= RANK[current]) fail(403, 'servers.rank', 'You cannot change someone of your own rank or above');
    if (!current && role !== 'blocked' && role !== 'none' && server.visibility !== 'public' && !a.manage) fail(403, 'servers.invite_first', 'Invite them first');
    await db.tx(async () => {
        if (role === 'none') {
            if (current && current !== 'blocked') { await db.run('DELETE FROM chat_server_members WHERE server_id = ? AND user_id = ?', [server.id, target.id]); await dropFromChannels(server, target.id); }
            else if (current === 'blocked') await db.run('DELETE FROM chat_server_members WHERE server_id = ? AND user_id = ?', [server.id, target.id]);
        } else if (current) {
            await db.run('UPDATE chat_server_members SET role = ? WHERE server_id = ? AND user_id = ?', [role, server.id, target.id]);
            if (role === 'blocked') await dropFromChannels(server, target.id);
        } else {
            await db.run('INSERT INTO chat_server_members (server_id, user_id, role) VALUES (?, ?, ?)', [server.id, target.id, role]);
        }
        await syncCount(server);
    });
    const action = role === 'blocked' && current !== 'blocked' ? 'server_ban'
        : current === 'blocked' && role !== 'blocked' ? 'server_unban'
            : role === 'none' && current ? 'server_kick'
                : role !== current ? `server_role_${role}` : null;
    if (action) await db.logModerationAction({ scope_type: 'server', scope_id: server.slug, actor_user_id: actor.id, target_user_id: target.id, action_type: action, details: { from: current, to: role } });
    // Banned: what the Network was already told from its channels comes out of their dot and their bell.
    if (role === 'blocked') require('../chat/activity-notify').withdrawLater(target.id);
    if (current !== role && current !== 'blocked' && role !== 'blocked' && role !== 'none' && target.id !== actor.id) {
        await require('../chat/activity').roleGiven({ targetUserId: target.id, actor, role, serverId: server.id });
    }
    return role === 'none' ? null : role;
}

/** The public servers staff have featured, newest first (Explore's row above the categories). */
async function featured({ limit = 12 } = {}) {
    const lim = Math.min(50, Math.max(1, Number(limit) || 12));
    return (await db.all(`SELECT * FROM chat_servers WHERE visibility = 'public' AND archived_at IS NULL AND featured_at IS NOT NULL
        ORDER BY featured_at DESC, member_count DESC, id DESC LIMIT ?`, [lim])).map((s) => publicServer(s));
}

/** Feature or unfeature a server on Explore. OpenVibe staff only (the plan, 2026-11-09, stage V3). */
async function setFeatured(server, actor, on) {
    if (!isStaff(actor)) fail(403, 'servers.staff', 'Only OpenVibe staff feature a server');
    if (on) await db.run('UPDATE chat_servers SET featured_at = COALESCE(featured_at, ov_now()), updated_at = ov_now() WHERE id = ?', [server.id]);
    else await db.run('UPDATE chat_servers SET featured_at = NULL, updated_at = ov_now() WHERE id = ?', [server.id]);
    return await byId(server.id);
}

/** The server's people by rank (blocked last, only for moderators). A member's picked roles ride along. */
async function members(server, { blocked = false, limit = 1000, subjects = false } = {}) {
    const order = `CASE m.role ${Object.entries(RANK).map(([r, n]) => `WHEN '${r}' THEN ${n}`).join(' ')} ELSE 9 END`;
    const rows = await db.all(`SELECT m.user_id, m.role, m.roles, m.joined_at, u.username, u.display_name, u.profile_color, u.subject_id, u.avatar_url FROM chat_server_members m
        LEFT JOIN ctx_users u ON u.id = m.user_id WHERE m.server_id = ? ${blocked ? '' : "AND m.role != 'blocked'"}
        ORDER BY ${order}, lower(u.username) LIMIT ?`, [server.id, Math.min(5000, Math.max(1, Number(limit) || 1000))]);
    return rows.map((p) => ({ ...p, roles: parseList(p.roles).map(String).filter(Boolean) }));
}

/** The roles one member picked in this server (empty when none). */
async function memberRoles(server, userId) {
    const row = await db.get('SELECT roles FROM chat_server_members WHERE server_id = ? AND user_id = ?', [server.id, Number(userId)]);
    return row ? parseList(row.roles).map(String).filter(Boolean) : [];
}

/** A member picks their own roles: only names the server offers, and only while they are in it. */
async function setMemberRoles(server, user, names) {
    if (!user) fail(401, 'servers.sign_in', 'Sign in to pick your roles');
    const role = await roleIn(server.id, user.id);
    if (!role || role === 'blocked') fail(403, 'servers.member', 'Join the server first');
    const offered = new Set(selfRolesOf(server).map((r) => r.name));
    const picked = [...new Set((Array.isArray(names) ? names : [names]).map((n) => String(n || '').slice(0, 24)).filter((n) => offered.has(n)))];
    await db.run('UPDATE chat_server_members SET roles = ? WHERE server_id = ? AND user_id = ?', [JSON.stringify(picked), server.id, user.id]);
    return picked;
}

async function update(server, actor, { name, description, visibility, rules, self_roles } = {}) {
    if (!(await access(server, actor)).manage) fail(403, 'servers.not_admin', 'Only the server\'s owner and admins change it');
    const next = { name: server.name, description: server.description, visibility: server.visibility, rules: server.rules || null, self_roles: selfRolesOf(server) };
    if (name != null) { const n = cleanName(name, 2, 40); if (!n || wordFilter.check(n).safe === false) fail(422, 'servers.name', 'Server names are 2 to 40 characters'); next.name = n; }
    if (description != null) next.description = String(description).replace(/\s+/g, ' ').trim().slice(0, 300) || null;
    if (visibility != null) { if (!['public', 'private'].includes(visibility)) fail(422, 'servers.visibility', 'A server is public or private'); next.visibility = visibility; }
    if (rules != null) {
        const r = String(rules).replace(/\r\n?/g, '\n').trim();
        if (r.length > MAX_RULES) fail(422, 'servers.rules', `The rules are up to ${MAX_RULES} characters`);
        next.rules = r || null;
    }
    if (self_roles != null) {
        if (!Array.isArray(self_roles)) fail(422, 'servers.roles', 'The roles are a list');
        if (self_roles.length > MAX_SELF_ROLES) fail(422, 'servers.roles', `A server offers up to ${MAX_SELF_ROLES} roles`);
        const seen = new Set();
        next.self_roles = [];
        for (const raw of self_roles) {
            const n = String((raw && raw.name) || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24);
            if (!n || seen.has(n.toLowerCase())) continue;
            if (ROLES.includes(n.toLowerCase())) fail(422, 'servers.roles', `“${n}” is a server permission, not a role to pick`);
            if (wordFilter.check(n).safe === false) fail(422, 'servers.roles', `“${n}” is not allowed`);
            seen.add(n.toLowerCase());
            next.self_roles.push({ name: n, color: /^#[0-9a-f]{3,8}$/i.test(String((raw && raw.color) || '')) ? raw.color : null });
        }
    }
    const sv = require('../web/server-views');
    await db.tx(async () => {
        await db.run('UPDATE chat_servers SET name = ?, description = ?, visibility = ?, rules = ?, self_roles = ?, updated_at = ov_now() WHERE id = ?',
            [next.name, next.description, next.visibility, next.rules, JSON.stringify(next.self_roles), server.id]);
        // Publishing binds the owner in Media and withdrawing revokes it: queued with the change itself (migration 0164),
        // so a Media that is down for it still gets the revocation later. Every room of the server, not only the active
        // ones read below, so a change cut short between here and the channels still leaves the refs to send.
        if (next.visibility !== server.visibility) {
            await sv.queueOwnership(sv.ownershipRefsForServer(server, await db.all('SELECT id, channel_slug FROM rooms WHERE server_id = ?', [server.id]), null));
        }
    });
    // The channels follow the server: going private redacts what public channels had published (rooms.update).
    if (next.visibility !== server.visibility) {
        for (const r of await db.all('SELECT * FROM rooms WHERE server_id = ? AND archived_at IS NULL', [server.id])) {
            await rooms.update(r, actor, { visibility: next.visibility }, { fromServer: true });
        }
        // Not awaited: the callers refresh every channel's sockets (applyServerChange) as soon as this returns, so a
        // guest in a channel of a server just made private is out at once, not after Media answers (it is queued).
        void sv.flushOwnershipOutbox().catch(() => false);
    }
    return await byId(server.id);
}

async function createChannel(server, actor, { name, kind = 'text', topic = null, community_space = null } = {}) {
    if (!(await access(server, actor)).manage) fail(403, 'servers.not_admin', 'Only the server\'s owner and admins add channels');
    const room = await insertChannel(server, actor, { name, kind, topic, community_space });
    // Every member reads the new channel from its first message on.
    await db.run(`INSERT INTO room_members (room_id, user_id, role, last_read_id, last_seen_at)
                  SELECT ?, user_id, 'member', 0, NULL FROM chat_server_members WHERE server_id = ? AND role != 'blocked'
                  ON CONFLICT (room_id, user_id) DO NOTHING`, [room.id, server.id]);
    return room;
}

/** Rename, retopic, slow mode, a voice channel's join role, or move it up/down within its kind. */
async function updateChannel(server, actor, room, { name, topic, slow_seconds, join_role, move } = {}) {
    if (!(await access(server, actor)).manage) fail(403, 'servers.not_admin', 'Only the server\'s owner and admins change channels');
    if (Number(room.server_id) !== Number(server.id)) fail(404, 'servers.no_channel', 'No such channel');
    if (name != null) {
        const n = cleanName(name, 1, 40);
        if (!n || wordFilter.check(n).safe === false) fail(422, 'servers.channel_name', 'Channel names are 1 to 40 characters');
    }
    await rooms.update(room, actor, { name: name != null ? name : null, topic, slow_seconds, join_role }, { fromServer: true, minName: 1 });
    if (move === 'up' || move === 'down') {
        const siblings = await db.all('SELECT id, position FROM rooms WHERE server_id = ? AND kind = ? AND archived_at IS NULL ORDER BY position, id', [server.id, room.kind]);
        const i = siblings.findIndex((x) => Number(x.id) === Number(room.id));
        const j = move === 'up' ? i - 1 : i + 1;
        if (i >= 0 && j >= 0 && j < siblings.length) {
            const order = siblings.map((x) => x.id);
            [order[i], order[j]] = [order[j], order[i]];
            await db.tx(async () => { for (let k = 0; k < order.length; k++) await db.run('UPDATE rooms SET position = ? WHERE id = ?', [k, order[k]]); });
        }
    }
    return await db.get('SELECT * FROM rooms WHERE id = ?', [room.id]);
}

/** Archived rooms: every socket following one is told it left (server/chat/chat-server.js closeRoom). */
function leaveArchived(roomIds) {
    let chat;
    try { chat = require('../chat/chat-server'); } catch { return; }
    for (const id of roomIds) { try { chat.closeRoom(id); } catch (err) { console.warn('[Servers] room close:', err && err.message); } }
}

/** Delete a channel (archived: its page goes, its messages stay for moderation). A server keeps one text channel. */
async function deleteChannel(server, actor, room) {
    if (!(await access(server, actor)).manage) fail(403, 'servers.not_admin', 'Only the server\'s owner and admins delete channels');
    if (Number(room.server_id) !== Number(server.id)) fail(404, 'servers.no_channel', 'No such channel');
    if (room.kind !== 'call') {
        const texts = Number((await db.get("SELECT COUNT(*) AS n FROM rooms WHERE server_id = ? AND kind != 'call' AND archived_at IS NULL", [server.id]) || {}).n) || 0;
        if (texts <= 1) fail(409, 'servers.last_channel', 'A server keeps at least one text channel');
    }
    const sv = require('../web/server-views');
    await db.tx(async () => {
        await db.run('UPDATE rooms SET archived_at = ov_now() WHERE id = ? AND archived_at IS NULL', [room.id]);
        // Archived channel: Media's bindings for the room and its legacy channel ref are revoked (queued with the archive).
        const refs = [{ kind: 'room', id: String(room.id), owner: null }];
        if (room.channel_slug) refs.push({ kind: 'channel', id: `${server.slug}/${room.channel_slug}`, owner: null });
        await sv.queueOwnership(refs);
    });
    // Its open tabs leave it now: no later visibility change reaches an archived room's sockets.
    leaveArchived([room.id]);
    await sv.flushOwnershipOutbox().catch(() => false);
    await db.logModerationAction({ scope_type: 'server', scope_id: server.slug, actor_user_id: actor.id, target_user_id: null, action_type: 'server_channel_delete', details: { channel: room.channel_slug } });
}

function publicInvite(i) {
    return { code: i.code, uses: Number(i.uses) || 0, max_uses: i.max_uses == null ? null : Number(i.max_uses), expires_at: i.expires_at || null, created_at: i.created_at, revoked: !!i.revoked_at };
}

/** A new invite: `max_uses` (null or 1..1000) and `expires_hours` (null or 1..720). Managers make them; mods too in a public server. */
async function createInvite(server, actor, { max_uses = null, expires_hours = null } = {}) {
    const a = await access(server, actor);
    if (!(a.manage || (a.moderate && server.visibility === 'public'))) fail(403, 'servers.not_admin', 'Only the server\'s owner and admins invite people');
    const uses = max_uses == null || max_uses === '' ? null : Number(max_uses);
    if (uses != null && (!Number.isInteger(uses) || uses < 1 || uses > 1000)) fail(422, 'servers.invite_uses', 'An invite is used 1 to 1000 times, or without a limit');
    const hours = expires_hours == null || expires_hours === '' ? null : Number(expires_hours);
    if (hours != null && (!Number.isInteger(hours) || hours < 1 || hours > 720)) fail(422, 'servers.invite_expiry', 'An invite lasts 1 to 720 hours, or forever');
    const live = Number((await db.get('SELECT COUNT(*) AS n FROM chat_server_invites WHERE server_id = ? AND revoked_at IS NULL', [server.id]) || {}).n) || 0;
    if (live >= MAX_INVITES) fail(429, 'servers.too_many_invites', `A server has up to ${MAX_INVITES} invites: revoke one first`);
    let code;
    do { code = randomCode(10); } while (await db.get('SELECT 1 FROM chat_server_invites WHERE code = ?', [code]));
    const expires = hours ? new Date(Date.now() + hours * 3600_000).toISOString() : null;
    await db.run('INSERT INTO chat_server_invites (code, server_id, created_by, created_by_subject, max_uses, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
        [code, server.id, actor.id, actor.subject_id || null, uses, expires]);
    return publicInvite(await db.get('SELECT * FROM chat_server_invites WHERE code = ?', [code]));
}
/**
 * Invite one person (not just a link anyone may use): a single-use invite, and an activity row for them so the
 * invite is waiting in their Activity. Managers, and mods in a public server, as createInvite; the person must not
 * already be in the server.
 */
async function invitePerson(server, actor, targetUserId) {
    const a = await access(server, actor);
    if (!(a.manage || (a.moderate && server.visibility === 'public'))) fail(403, 'servers.not_admin', 'Only the server\'s owner and admins invite people');
    const target = await ctx.getUserById(Number(targetUserId));
    if (!target) fail(404, 'servers.no_user', 'No such person');
    const current = await roleIn(server.id, target.id);
    if (current === 'blocked') fail(403, 'servers.blocked', 'They are banned from this server');
    if (current) fail(409, 'servers.already_member', 'They are already in this server');
    const invite = await createInvite(server, actor, { max_uses: 1, expires_hours: 168 });
    await require('../chat/activity').serverInvite({ userId: target.id, actor, server, code: invite.code });
    return invite;
}

async function invites(server) {
    return (await db.all('SELECT * FROM chat_server_invites WHERE server_id = ? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 100', [server.id])).map(publicInvite);
}
async function revokeInvite(server, actor, code) {
    const a = await access(server, actor);
    const inv = await db.get('SELECT * FROM chat_server_invites WHERE code = ? AND server_id = ?', [String(code || '').toLowerCase(), server.id]);
    if (!inv) fail(404, 'servers.no_invite', 'No such invite');
    if (!a.manage && !(a.moderate && inv.created_by === actor.id)) fail(403, 'servers.not_admin', 'Only the server\'s owner and admins revoke invites');
    await db.run('UPDATE chat_server_invites SET revoked_at = ov_now() WHERE code = ? AND revoked_at IS NULL', [inv.code]);
}

/** Delete the whole server (the owner, or chat staff): it and its channels are archived. */
async function archive(server, actor) {
    const a = await access(server, actor);
    if (!a.owner && !a.staff) fail(403, 'servers.not_owner', 'Only the owner deletes the server');
    const sv = require('../web/server-views');
    let archived = [];
    await db.tx(async () => {
        await db.run('UPDATE rooms SET archived_at = ov_now() WHERE server_id = ? AND archived_at IS NULL', [server.id]);
        await db.run('UPDATE chat_server_invites SET revoked_at = ov_now() WHERE server_id = ? AND revoked_at IS NULL', [server.id]);
        await db.run('UPDATE chat_servers SET archived_at = ov_now() WHERE id = ?', [server.id]);
        // Archived server: no former owner may keep reading its Media audience rows (queued with the archive).
        archived = await db.all('SELECT id, channel_slug FROM rooms WHERE server_id = ?', [server.id]);
        await sv.queueOwnership(sv.ownershipRefsForServer(server, archived, null));
    });
    // The rooms read in the archive itself: once it is committed no further read may stand between it and the open
    // tabs, since a request failing here could not be retried (the server is no longer found).
    leaveArchived(archived.map((r) => r.id));
    await sv.flushOwnershipOutbox().catch(() => false);
    if (!a.owner) await db.logModerationAction({ scope_type: 'server', scope_id: server.slug, actor_user_id: actor.id, target_user_id: server.owner_id, action_type: 'server_delete', details: {} });
}

module.exports = {
    bySlug, byId, roleIn, access, channelAccess, publicServer, publicChannel, channels, channelBySlug,
    create, list, join, leave, setRole, members, update, createChannel, updateChannel, deleteChannel,
    createInvite, invitePerson, invites, revokeInvite, inviteByCode, archive,
    selfRolesOf, hasOnboarding, memberRoles, setMemberRoles,
    featured, setFeatured,
    _setThreadContract: (check) => { threadCheck = check; },
    SLUG_RE, ROLES, RANK, MAX_SERVERS_PER_OWNER, MAX_CHANNELS, OFFICIAL_SLUG, MAX_RULES, MAX_SELF_ROLES,
};
