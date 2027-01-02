'use strict';
/**
 * Somebody in a stream's chat may need help: the person whose room it is hears it at once.
 *
 * Every line a person types in a stream's or a channel's chat goes past arrived() first, whatever becomes of it after. The
 * check is text only (server/ai/hard-moments.js: hardLine, and its pair over the same person's last lines): no model, no
 * query, nothing kept but the person's last few lines in memory. A hit makes one private notice, { type: 'help_notice',
 * notice }, once the line has gone where it goes:
 *   - to the room's owner, on every socket of theirs; a socket of their own integration token only when the token has the
 *     moderation_read scope (their own bot), no other token;
 *   - to the room's moderators, on every socket of theirs signed in with a session (their dashboard's too), asked of
 *     channel_moderators at each send: a moderator who was removed gets nothing from then on, also on an open socket;
 *   - through the Network's notifications to the same people, as a critical moderation notice;
 *   - on their dashboard: GET /api/chat/channels/:channelId/moderation/help-notices, the open ones, newest first
 *     (chat_help_notices, migration 0168).
 * Never to its writer, nor to a moderator of another room. One notice per person per room in ten minutes: what they write
 * after that counts on the same notice (`more`), and the notice goes out again with the new count.
 *
 * Done (POST …/help-notices/:noticeId/done, done()): the owner or a moderator closes it for everybody. Who and when are
 * kept, and the notice goes out again to the same people with done_at and done_by, so every dashboard closes it. Done
 * twice answers the first Done; a notice of another room is not found. A line after Done makes a new notice.
 * A notice goes by itself a week after it was made (prune()); an erased writer's notices go at once
 * (server/chat/account-data.js).
 *
 * The notice says who (the name as the chat shows it), the whole line, the two lines they wrote before it, the room, a link
 * to the moderation view and one row of help numbers to pass on. Nothing is decided by it: no line is let through or taken
 * away, nobody is looked up, no account changes. Nothing of it is logged, counted, put in an AI note or on a public page.
 * The owner can switch it off in the room's moderation settings (help_notice_enabled, on from the start).
 *
 * Lines that come over a relay or a bridge (Twitch, Kick, YouTube: server/chat/internal-ingress.js) have no
 * socket: relayed() takes the room (the stream's owner) and the person (the platform and the name) from the line, and the
 * notice names the platform, so the streamer knows where to answer. One message reaches Chat twice (the bridge's chat copy
 * and the log's line, or two listeners): the same text from the same person in a minute is one line. A bot's or an
 * integration's own lines (an API token's socket, a relayed line marked as a bot's or the AI's) never raise one.
 */
const hard = require('../ai/hard-moments');
const config = require('../config');
const ctx = require('../live-context');
const db = require('../db/database');
const { isApiTokenUser } = require('../auth/auth');
const { relaySender, senderKeyOf } = require('../archive/claims');
const guestLabels = require('./guest-labels');

const QUIET_MS = 10 * 60 * 1000;          // one notice per person per room in this time
const KEEP_LINES = 3;                     // a person's last lines in a room: the pair rule, and the two before the line
const KEEP_NOTICES = 20;                  // a room's open notices on the dashboard
const KEEP_MS = 7 * 24 * 3600 * 1000;     // a notice goes by itself after a week
const ID_RE = /^hn_[0-9]{1,15}_[0-9a-z]{1,12}_[0-9a-z]{1,8}$/;
const MAX_PEOPLE = 5000;
const TWICE_MS = 60 * 1000;               // a relayed message seen again (bridge and log, two listeners, a retry)
// Every platform Live relays (server/chat/platforms.js), and one a newer Live sends that is not listed yet.
const platforms = require('./platforms');
const SCOPE = 'moderation_read';          // the integration token scope that gets the event
const HELP = Object.freeze({
    text: 'Help lines to pass on: findahelpline.com · US 988 · Australia 000 or 13 11 14 · 112',
    href: 'https://findahelpline.com',
});

const lines = new Map();     // room|person → [{ text, at }], newest last
const quiet = new Map();     // room|person → { at, more, notice }
const byMsg = new WeakMap(); // the frame a line came in → its hit, so the send path can say where the line went
const pending = new Set();

const roomOf = (c) => (c.channelUserId ? `c${c.channelUserId}` : c.streamId ? `s${c.streamId}` : null);
const personOf = (c) => (c.relay ? `r${c.relay.platform}:${c.relay.key}` : c.user && c.user.id ? `u${c.user.id}` : c.anonId ? `a${c.anonId}` : null);
function keep(map, key, value) {
    map.delete(key);
    map.set(key, value);
    if (map.size > MAX_PEOPLE) map.delete(map.keys().next().value);
}

/** Every line as it arrives (msg: the frame it came in). → the hit for tell(), or null. Memory only, no query. */
function arrived(client, text, msg = null, at = Date.now()) {
    const room = client && roomOf(client), who = client && personOf(client);
    const line = typeof text === 'string' ? text.trim() : '';
    if (!room || !who || !line || line.length > 6000 || isApiTokenUser(client.user)) return null;   // an integration's own line: never
    const key = `${room}|${who}`;
    const before = (lines.get(key) || []).filter((l) => at - l.at <= hard.WINDOW_MS);
    if (client.relay && before.some((l) => l.text === line && at - l.at < TWICE_MS)) return null;   // the same message again
    keep(lines, key, [...before, { text: line, at }].slice(-KEEP_LINES));
    if (!hard.hardAmong(line, before.map((l) => l.text))) return null;
    let last = quiet.get(key);
    const follows = !!last && at - last.at < QUIET_MS;
    if (follows) last.more++;
    else keep(quiet, key, last = { at, more: 0, notice: null });
    const hit = {
        key, at, line, follows, last, before: before.slice(-2).map((l) => l.text),
        userId: client.user ? Number(client.user.id) : null, platform: client.relay ? client.relay.platform : null,
        name: client.relay ? client.relay.name : client.user ? client.user.display_name || client.user.username : guestLabels.nameOf(client),
        streamId: Number(client.streamId) || null, channelUserId: Number(client.channelUserId) || null, lineId: null, pendingId: null,
    };
    if (msg && typeof msg === 'object') byMsg.set(msg, hit);
    return hit;
}

/**
 * A line that came over a relay or a bridge: { platform, username, text, streamId, channelUserId, lineId, bot }. The room is
 * the stream's owner's; the person is the platform and the name (Live's own "[Label] " off). → the hit for tell(), or null.
 */
async function relayed({ platform, username, text, streamId = null, channelUserId = null, lineId = null, bot = false } = {}, at = Date.now()) {
    const pf = platforms.canon(platform, { unknown: true });
    if (!pf || bot || typeof text !== 'string' || !text.trim()) return null;
    const name = relaySender(pf, username).name.trim().slice(0, 80), key = senderKeyOf(pf, username);
    if (!name || !key) return null;
    const owner = Number(channelUserId) || Number((streamId && (await ctx.getStreamById(Number(streamId)).catch(() => null)) || {}).user_id) || 0;
    if (!owner) return null;
    const hit = arrived({ channelUserId: owner, streamId: Number(streamId) || null, user: null, relay: { platform: pf, key, name } }, text, null, at);
    if (hit && lineId) hit.lineId = Number(lineId);
    return hit;
}

/** Where the line went: { lineId } once it is saved, { pendingId } when it waits for the streamer's review. */
function saw(msg, where) {
    const hit = msg && typeof msg === 'object' ? byMsg.get(msg) : null;
    if (hit) Object.assign(hit, where);
}

/** The room's moderators now (channel_moderators, no cache): a removed one is out from this moment. */
async function modsOf(channelId) {
    if (!channelId) return new Set();
    return new Set((await db.getChannelModeratorIds(channelId).catch(() => [])).map(Number));
}

/** The sockets that get it, and the people the Network tells: the owner, and the room's moderators with a session socket. */
async function recipients(server, writerId, owner, channelId) {
    const sockets = [], people = new Set(owner !== writerId ? [owner] : []), mods = await modsOf(channelId);
    for (const [ws, c] of [...server.clients]) {
        const u = c.user, id = u && Number(u.id);
        if (!id || id === writerId) continue;   // never the writer
        const token = isApiTokenUser(u);
        if (id === owner) {
            if (!token || (Array.isArray(u.scopes) && u.scopes.includes(SCOPE))) sockets.push(ws);
        } else if (!token && mods.has(id)) { sockets.push(ws); people.add(id); }
    }
    return { sockets, people: [...people] };
}

function push(notice, people) {
    const notify = require('../inbox/notify');
    if (!config.oauth.clientSecret && !notify._hasTestPush()) return;
    const p = (async () => {
        for (const id of people) {
            try {
                const subjectId = await ctx.subjectFor(id);
                if (!subjectId) continue;
                await notify.pushOne({
                    subjectId, type: 'CHAT_HELP_NOTICE', category: 'moderation', service: 'chat', priority: 'critical', icon: '🛟',
                    title: `${notice.who.name}${notice.who.platform ? ` on ${notice.who.platform_name}` : ''} may need help · ${notice.room.name}`.slice(0, 160),
                    message: `${notice.line}\n${HELP.text}`, url: notice.link, sender_name: notice.who.name,
                });
            } catch { console.warn('[HelpNotice] a notification was not sent'); }
        }
    })().finally(() => pending.delete(p));
    pending.add(p);
}

/** After the line went where it goes: the notice to whom it is for (a follow-up: the same notice with its new count). */
async function tell(server, hit) {
    const stream = !hit.channelUserId && hit.streamId ? await ctx.getStreamById(hit.streamId).catch(() => null) : null;
    const owner = hit.channelUserId || Number(stream && stream.user_id) || 0;
    if (!owner) return null;
    const channel = await ctx.getChannelByUserId(owner).catch(() => null);
    const settings = channel ? await ctx.getChannelModerationSettings(channel.id) : null;
    if (settings && Number(settings.help_notice_enabled ?? 1) === 0) return null;
    let notice = hit.last.notice;
    if (hit.follows && !notice) return null;   // the first is still on its way, or was not made
    if (notice) {
        notice.more = hit.last.more;
        await db.run('UPDATE chat_help_notices SET more = ? WHERE id = ?', [notice.more, notice.id]).catch(() => console.warn('[HelpNotice] count not kept'));
    } else {
        const host = await ctx.getUserById(owner).catch(() => null);
        const base = String(config.baseUrl || '').replace(/\/+$/, '');
        const where = hit.lineId ? `?line=${hit.lineId}` : hit.pendingId ? `?pending=${hit.pendingId}` : '';
        notice = hit.last.notice = {
            id: `hn_${owner}_${hit.at.toString(36)}_${Math.random().toString(36).slice(2, 8)}`, at: new Date(hit.at).toISOString(),
            who: whoOf(hit.name, !hit.userId && !hit.platform, hit.platform), line: hit.line, before: hit.before,
            room: { channel_id: channel ? Number(channel.id) : null, channel_user_id: owner, stream_id: hit.streamId, name: (host && (host.display_name || host.username)) || (channel && channel.title) || 'your chat' },
            link: `${base}/dashboard/moderation${where}`, help: HELP, more: hit.last.more, done_at: null, done_by: null,
        };
        // Kept for the dashboards; a store that fails still lets the notice go out now.
        await db.run(`INSERT INTO chat_help_notices (id, channel_user_id, channel_id, stream_id, room_name, writer_user_id, writer_name,
            writer_anon, writer_platform, line, before_lines, link, more, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?, ?)`,
        [notice.id, owner, notice.room.channel_id, hit.streamId, notice.room.name, hit.userId, String(hit.name || 'Somebody'), notice.who.anon,
            hit.platform, hit.line, JSON.stringify(hit.before), notice.link, notice.more, notice.at]).catch(() => console.warn('[HelpNotice] not kept'));
    }
    const to = await recipients(server, hit.userId, owner, channel ? Number(channel.id) : null);
    const frame = { type: 'help_notice', notice };
    for (const ws of to.sockets) server.sendTo(ws, frame);
    if (!hit.follows) push(notice, to.people);
    return notice;
}

/** Who wrote it: the name, a guest of the chat (anon), and the platform it came from (null: here). */
function whoOf(name, anon, platform) {
    const pf = platform ? platforms.canon(platform, { unknown: true }) || null : null;
    return { name, anon: !!anon, platform: pf, platform_name: pf ? platforms.nameOf(pf) : null };
}

const iso = (v) => (v == null ? null : new Date(v).toISOString());
function fromRow(r, doneBy = null) {
    let before = r.before_lines;
    if (typeof before === 'string') { try { before = JSON.parse(before); } catch { before = []; } }
    return {
        id: r.id, at: iso(r.created_at), who: whoOf(r.writer_name, r.writer_anon, r.writer_platform), line: r.line, before: Array.isArray(before) ? before : [],
        room: { channel_id: r.channel_id == null ? null : Number(r.channel_id), channel_user_id: Number(r.channel_user_id), stream_id: r.stream_id == null ? null : Number(r.stream_id), name: r.room_name },
        link: r.link, help: HELP, more: Number(r.more) || 0, done_at: iso(r.done_at), done_by: r.done_at ? { name: doneBy || 'A moderator' } : null,
    };
}

/** Notices older than a week go. On every read, and from the server's loop (start()). */
async function prune(at = Date.now()) {
    return (await db.run('DELETE FROM chat_help_notices WHERE created_at < ?', [iso(at - KEEP_MS)])).changes || 0;
}

/** The room's open notices for its owner's and moderators' dashboards, newest first. */
async function recent(ownerUserId, at = Date.now()) {
    await prune(at).catch(() => 0);
    const rows = await db.all(`SELECT * FROM chat_help_notices WHERE channel_user_id = ? AND done_at IS NULL AND created_at >= ?
        ORDER BY created_at DESC LIMIT ?`, [Number(ownerUserId), iso(at - KEEP_MS), KEEP_NOTICES]);
    return rows.map((r) => fromRow(r));
}

/**
 * May this signed-in person read and close the room's notices: its owner (a session, or their token with the scope), or
 * one of its moderators now (a session; channel_moderators asked each time). Network staff are not the room's staff.
 */
async function mayAct(user, channel, scopes) {
    const id = Number(user && user.id);
    if (!id || !channel) return false;
    const token = isApiTokenUser(user);
    if (id === Number(channel.user_id)) return !token || (Array.isArray(scopes) ? scopes : user.scopes || []).includes(SCOPE);
    return !token && (await modsOf(Number(channel.id))).has(id);
}

/**
 * The owner or a moderator marks the room's notice Done: who and when are kept, and the room's staff get it again with
 * done_at, so it closes for everybody. → the notice, or null when this room has no such notice. Done twice answers the
 * first Done and sends nothing again.
 */
async function done(server, channel, id, user, at = Date.now()) {
    if (typeof id !== 'string' || !ID_RE.test(id)) return null;
    const owner = Number(channel.user_id);
    const changed = await db.get(`UPDATE chat_help_notices SET done_at = ?, done_by = ? WHERE id = ? AND channel_user_id = ? AND done_at IS NULL
        AND created_at >= ? RETURNING *`, [iso(at), Number(user.id), id, owner, iso(at - KEEP_MS)]);
    const row = changed || await db.get('SELECT * FROM chat_help_notices WHERE id = ? AND channel_user_id = ? AND created_at >= ?', [id, owner, iso(at - KEEP_MS)]);
    if (!row) return null;
    const by = row.done_by == null ? null : Number(row.done_by) === Number(user.id) ? user : await ctx.getUserById(Number(row.done_by)).catch(() => null);
    const notice = fromRow(row, by && (by.display_name || by.username));
    if (!changed) return notice;
    for (const [key, q] of quiet) if (q.notice && q.notice.id === id) quiet.delete(key);   // a line after Done is a new notice
    const to = await recipients(server, row.writer_user_id == null ? null : Number(row.writer_user_id), owner, Number(channel.id));
    for (const ws of to.sockets) server.sendTo(ws, { type: 'help_notice', notice });
    return notice;
}

/** An erased account: what memory holds of them goes too (the table: server/chat/account-data.js). */
function forget(userIds) {
    const gone = new Set((userIds || []).map((id) => `|u${Number(id)}`));
    for (const map of [lines, quiet]) for (const key of [...map.keys()]) if (gone.has(key.slice(key.indexOf('|')))) map.delete(key);
}

/** The server's loop (server/index.js): old notices go every hour. */
let timer = null;
function start({ intervalMs = 3600 * 1000 } = {}) {
    if (timer) return;
    timer = setInterval(() => { prune().catch(() => console.warn('[HelpNotice] old notices not removed')); }, intervalMs);
    if (timer.unref) timer.unref();
}
function stop() { clearInterval(timer); timer = null; }

/** Tests: wait for the Network pushes, forget everything. */
async function settled() { while (pending.size) await Promise.all([...pending]); }
async function _reset() { lines.clear(); quiet.clear(); await db.run('DELETE FROM chat_help_notices'); }

module.exports = { arrived, relayed, saw, tell, recent, mayAct, done, prune, forget, start, stop, settled, _reset, HELP, SCOPE, QUIET_MS, KEEP_MS };
