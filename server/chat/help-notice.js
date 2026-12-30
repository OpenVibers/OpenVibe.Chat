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
 *   - to the room's moderators whose sockets are in the room;
 *   - through the Network's notifications to the same people, as a critical moderation notice;
 *   - on the owner's dashboard: GET /api/chat/channels/:channelId/moderation/help-notices, newest first.
 * Never to its writer, nor to a moderator of another room. One notice per person per room in ten minutes: what they write
 * after that counts on the same notice (`more`), and the notice goes out again with the new count.
 *
 * The notice says who (the name as the chat shows it), the whole line, the two lines they wrote before it, the room, a link
 * to the moderation view and one row of help numbers to pass on. Nothing is decided by it: no line is let through or taken
 * away, nobody is looked up, no account changes. Nothing of it is logged, counted, put in an AI note or on a public page.
 * The owner can switch it off in the room's moderation settings (help_notice_enabled, on from the start).
 */
const hard = require('../ai/hard-moments');
const config = require('../config');
const ctx = require('../live-context');
const permissions = require('../auth/permissions');
const { isApiTokenUser } = require('../auth/auth');
const guestLabels = require('./guest-labels');

const QUIET_MS = 10 * 60 * 1000;          // one notice per person per room in this time
const KEEP_LINES = 3;                     // a person's last lines in a room: the pair rule, and the two before the line
const KEEP_NOTICES = 20;                  // a room's notices on the dashboard
const NOTICE_MS = 24 * 3600 * 1000;       // and for how long
const MAX_PEOPLE = 5000;
const SCOPE = 'moderation_read';          // the integration token scope that gets the event
const HELP = Object.freeze({
    text: 'Help lines to pass on: findahelpline.com · US 988 · Australia 000 or 13 11 14 · 112',
    href: 'https://findahelpline.com',
});

const lines = new Map();     // room|person → [{ text, at }], newest last
const quiet = new Map();     // room|person → { at, more, notice }
const notices = new Map();   // owner's user id → [notice], newest first
const byMsg = new WeakMap(); // the frame a line came in → its hit, so the send path can say where the line went
const pending = new Set();

const roomOf = (c) => (c.channelUserId ? `c${c.channelUserId}` : c.streamId ? `s${c.streamId}` : null);
const personOf = (c) => (c.user && c.user.id ? `u${c.user.id}` : c.anonId ? `a${c.anonId}` : null);
function keep(map, key, value) {
    map.delete(key);
    map.set(key, value);
    if (map.size > MAX_PEOPLE) map.delete(map.keys().next().value);
}

/** Every line as it arrives (msg: the frame it came in). → the hit for tell(), or null. Memory only, no query. */
function arrived(client, text, msg = null, at = Date.now()) {
    const room = client && roomOf(client), who = client && personOf(client);
    const line = typeof text === 'string' ? text.trim() : '';
    if (!room || !who || !line || line.length > 6000) return null;
    const key = `${room}|${who}`;
    const before = (lines.get(key) || []).filter((l) => at - l.at <= hard.WINDOW_MS);
    keep(lines, key, [...before, { text: line, at }].slice(-KEEP_LINES));
    if (!hard.hardAmong(line, before.map((l) => l.text))) return null;
    let last = quiet.get(key);
    const follows = !!last && at - last.at < QUIET_MS;
    if (follows) last.more++;
    else keep(quiet, key, last = { at, more: 0, notice: null });
    const hit = {
        key, at, line, follows, last, before: before.slice(-2).map((l) => l.text),
        userId: client.user ? Number(client.user.id) : null, name: client.user ? client.user.display_name || client.user.username : guestLabels.nameOf(client),
        streamId: Number(client.streamId) || null, channelUserId: Number(client.channelUserId) || null, lineId: null, pendingId: null,
    };
    if (msg && typeof msg === 'object') byMsg.set(msg, hit);
    return hit;
}

/** Where the line went: { lineId } once it is saved, { pendingId } when it waits for the streamer's review. */
function saw(msg, where) {
    const hit = msg && typeof msg === 'object' ? byMsg.get(msg) : null;
    if (hit) Object.assign(hit, where);
}

/** The sockets that get it, and the people the Network tells: the owner, and the room's moderators who are in it. */
async function recipients(server, hit, owner, channel) {
    const sockets = [], people = new Set(owner !== hit.userId ? [owner] : []), mods = new Map();
    for (const [ws, c] of [...server.clients]) {
        const u = c.user;
        if (!u || !u.id || Number(u.id) === hit.userId) continue;   // never the writer
        const token = isApiTokenUser(u);
        if (Number(u.id) === owner) {
            if (!token || (Array.isArray(u.scopes) && u.scopes.includes(SCOPE))) sockets.push(ws);
            continue;
        }
        const here = hit.streamId ? Number(c.streamId) === hit.streamId : Number(c.channelUserId) === owner;
        if (token || !channel || !here) continue;
        if (!mods.has(u.id)) mods.set(u.id, await permissions.isChannelMod(u, channel.id).catch(() => false));
        if (mods.get(u.id)) { sockets.push(ws); people.add(Number(u.id)); }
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
                    title: `${notice.who.name} may need help · ${notice.room.name}`.slice(0, 160),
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
    if (notice) notice.more = hit.last.more;
    else {
        const host = await ctx.getUserById(owner).catch(() => null);
        const base = String(config.baseUrl || '').replace(/\/+$/, '');
        const where = hit.lineId ? `?line=${hit.lineId}` : hit.pendingId ? `?pending=${hit.pendingId}` : '';
        notice = hit.last.notice = {
            id: `hn_${owner}_${hit.at.toString(36)}_${Math.random().toString(36).slice(2, 8)}`, at: new Date(hit.at).toISOString(),
            who: { name: hit.name, anon: !hit.userId }, line: hit.line, before: hit.before,
            room: { channel_id: channel ? Number(channel.id) : null, channel_user_id: owner, stream_id: hit.streamId, name: (host && (host.display_name || host.username)) || (channel && channel.title) || 'your chat' },
            link: `${base}/dashboard/moderation${where}`, help: HELP, more: hit.last.more,
        };
        const list = [notice, ...(notices.get(owner) || [])].filter((n) => hit.at - Date.parse(n.at) < NOTICE_MS).slice(0, KEEP_NOTICES);
        keep(notices, owner, list);
    }
    const to = await recipients(server, hit, owner, channel);
    const frame = { type: 'help_notice', notice };
    for (const ws of to.sockets) server.sendTo(ws, frame);
    if (!hit.follows) push(notice, to.people);
    return notice;
}

/** The room's notices for its owner's dashboard, newest first. */
function recent(ownerUserId, at = Date.now()) {
    return (notices.get(Number(ownerUserId)) || []).filter((n) => at - Date.parse(n.at) < NOTICE_MS).map((n) => ({ ...n }));
}
/** May this signed-in person (owner checked by the caller) read them: a session, or a token with the scope. */
const mayRead = (user, scopes) => !isApiTokenUser(user) || (Array.isArray(scopes) ? scopes : user.scopes || []).includes(SCOPE);

/** Tests: wait for the Network pushes, forget everything. */
async function settled() { while (pending.size) await Promise.all([...pending]); }
function _reset() { lines.clear(); quiet.clear(); notices.clear(); }

module.exports = { arrived, saw, tell, recent, mayRead, settled, _reset, HELP, SCOPE, QUIET_MS };
