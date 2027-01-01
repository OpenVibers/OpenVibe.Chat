'use strict';
/**
 * Ban once (design "One system for every outside platform", further 4), the half people see: a ban, a time-out or a lift
 * in a stream's room also counts on Twitch and Kick, as the streamer's connected account. OpenRestream does it there
 * (POST /api/v1/streams/:id/moderation, openre.chat-moderate-request@1, capability openre.chat.moderate, the streamer
 * named in X-OV-Subject; off there unless OPENRE_CHAT_MODERATION).
 *
 * Carried only when all of it holds: the server has the lines of OpenRestream on (CHAT_OPENRE_LINES); the streamer switched
 * "Ban once" on (one_chat_settings.ban_once, PUT /api/chat/one-chat); the act is in that streamer's room (never a global
 * ban); and whoever acted is the streamer or one of their channel's moderators. OpenVibe staff acting for the platform
 * are neither, so theirs stays here. The person is known there only as
 *   - a relayed Twitch or Kick name the room showed: openre_lines keeps each line's platform writer id for a day; or
 *   - an OpenVibe person whose own Twitch or Kick account wrote in this stream, linked and shown in chats: Network's
 *     /internal/identity/chatters answers only those (in_chats on), so a name that only looks the same is never taken.
 * A hidden or held line by itself is no act and sends nothing.
 *
 * Sent after the act's own write, never waited for, tried three times while OpenRestream is away, in order for one person.
 * What a platform refused (not connected, no right to moderate) is told quietly to the person who acted, in OpenRestream's
 * plain words, once for the same refusal in six hours; so is OpenRestream away, refusing the call, or not saying a place
 * was done. The switch and the right are asked again right before each try. The act here stands either way. No reason, name or id is written to the console.
 */
const config = require('../config');
const db = require('../db/database');
const ctx = require('../live-context');
const out = require('./one-chat-out');

const PLATFORMS = ['twitch', 'kick'];
const LABEL = { twitch: 'Twitch', kick: 'Kick' };
const SEEN_MS = 24 * 3600_000;      // openre_lines is kept a day
const TOLD_MS = 6 * 3600_000;
const AWAY = 'OpenRestream did not answer, so it was not done there.';
const DECLINED = 'OpenRestream did not take it, so it was not done there.';
const UNCONFIRMED = 'OpenRestream did not say it was done there.';
const ID_RE = /^[0-9]{1,20}$/;
const LOGIN_RE = /^[A-Za-z0-9_.-]{1,40}$/;
const tries = { waits: [2000, 10_000] };   // between the three tries (tests make them short)
const told = new Map();                    // `${user}|${platform}|${why}` -> when it was told
const queues = new Map();                  // one person in one place -> the act on its way
const clients = {};

const available = () => !!config.events.openreLines;

function client(audience, scope) {
    if (clients[audience]) return clients[audience];
    if (!config.oauth.clientSecret) throw new Error('OV_OAUTH_CLIENT_SECRET is not set');
    const { createClient } = require('openvibe-sdk');
    const { createServiceTokenClient } = require('openvibe-sdk/auth');
    const tokens = createServiceTokenClient({ tokenUrl: `${config.networkInternalUrl}/oauth/token`, clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret, audience, scope });
    clients[audience] = createClient({ tokenProvider: tokens, timeoutMs: 5000 });
    return clients[audience];
}

/** The platform account of a line's writer, as OpenRestream takes it: the id, else the login. */
function accountOf(platform, row) {
    if (row.writer_id && ID_RE.test(String(row.writer_id))) return { platform, id: String(row.writer_id) };
    if (row.writer_login && LOGIN_RE.test(String(row.writer_login))) return { platform, login: String(row.writer_login) };
    return null;
}

/** A relayed name the room showed: the latest of its lines in one of this channel's streams. → { streamId, std, account } */
async function relayed(channel, platform, name) {
    const rows = await db.all(`SELECT l.stream_id, l.openre_stream, l.writer_id, l.writer_login FROM openre_lines l
        JOIN chat_messages m ON m.id = l.message_id
        WHERE l.platform = ? AND (m.username = ? OR l.writer_login = ?) AND l.at > ? ORDER BY l.at DESC LIMIT 20`,
    [platform, `[${LABEL[platform]}] ${name}`, String(name).toLowerCase(), Date.now() - SEEN_MS]);
    for (const r of rows) {
        const s = await ctx.getStreamById(r.stream_id).catch(() => null);
        const account = accountOf(platform, r);
        if (account && s && (Number(s.channel_id) === Number(channel.id) || Number(s.user_id) === Number(channel.user_id))) {
            return { streamId: Number(r.stream_id), std: r.openre_stream || null, account };
        }
    }
    return null;
}

/** An OpenVibe person's own Twitch and Kick accounts that wrote in this stream, as Network answers (in_chats only). */
async function linked(streamId, subject) {
    const person = [];
    for (const platform of PLATFORMS) {
        const ids = (await db.all(`SELECT writer_id, max(at) AS last FROM openre_lines WHERE stream_id = ? AND platform = ? AND writer_id IS NOT NULL
            AND at > ? GROUP BY writer_id ORDER BY last DESC LIMIT 100`, [Number(streamId), platform, Date.now() - SEEN_MS]))
            .map((r) => String(r.writer_id)).filter((id) => ID_RE.test(id));
        if (!ids.length) continue;
        const res = await client('openvibe.network', 'identity.subject.resolve').json({ service: 'network', baseUrl: config.networkInternalUrl,
            audience: 'openvibe.network', method: 'POST', path: '/internal/identity/chatters', json: { platform, ids }, idempotent: true, retries: 1 });
        for (const [id, s] of Object.entries((res && res.people) || {})) if (s === subject && ID_RE.test(id)) person.push({ platform, id });
    }
    return person;
}

/** A system line to every open socket of this person (quietly: nobody else sees it). */
function tellPerson(chatServer, userId, message) {
    if (!chatServer || !chatServer.clients) return;
    for (const [ws, c] of chatServer.clients) {
        if (c && c.user && Number(c.user.id) === Number(userId)) chatServer.sendTo(ws, { type: 'system', kind: 'ban_once', message });
    }
}

/** The places not told yet for this person: each the same place and why once in six hours. */
function fresh(places, userId, now) {
    return places.filter((p) => {
        const key = `${userId}|${p.platform}|${p.why}`;
        if (now - (told.get(key) || 0) < TOLD_MS) return false;
        told.set(key, now);
        if (told.size > 2000) told.delete(told.keys().next().value);
        return true;
    });
}
function tellNot(places, userId, chatServer) {
    const whys = [...new Set(places.map((p) => p.why.slice(0, 200)))];
    const message = `Done here, not on ${places.map((p) => LABEL[p.platform]).join(' or ')}: ${whys.join(' ')}`;
    tellPerson(chatServer, userId, message);
    return message;
}

/**
 * OpenRestream's answer: each place we asked for that was not done, told once in six hours. A place the answer says
 * nothing of (an answer of another shape) is not taken as done either. → { refused, missing }
 */
function heard(answer, asked, userId, chatServer, now = Date.now()) {
    const list = answer && Array.isArray(answer.places) ? answer.places : [];
    const refused = list.filter((p) => p && p.done === false && asked.has(p.platform) && typeof p.why === 'string' && p.why);
    const missing = [...asked].filter((platform) => !list.some((p) => p && p.platform === platform && typeof p.done === 'boolean'))
        .map((platform) => ({ platform, why: UNCONFIRMED }));
    const news = fresh([...refused, ...missing], userId, now);
    if (news.length) tellNot(news, userId, chatServer);
    return { refused: refused.length > 0, missing: missing.length > 0 };
}

/**
 * The act to OpenRestream, tried three times while it is away. still() is asked right before each try: switched off,
 * or whoever acted no longer the streamer's moderator, while a try waited, and the rest is not sent.
 */
async function send(std, subject, body, userId, chatServer, still) {
    const asked = new Set(body.person.map((p) => p.platform));
    for (let i = 0; ; i++) {
        const stop = await still();
        if (stop) return stop;
        try {
            const answer = await client('openvibe.openre', 'openre.chat.moderate').json({ service: 'openre', baseUrl: config.openre.url,
                audience: 'openvibe.openre', method: 'POST', path: `/api/v1/streams/${encodeURIComponent(std)}/moderation`, json: body,
                headers: { 'X-OV-Subject': subject }, idempotent: true, retries: 0 });
            const h = heard(answer, asked, userId, chatServer);
            return h.refused ? 'refused' : h.missing ? 'unconfirmed' : 'carried';
        } catch (err) {
            const status = (err && err.status) || 0;
            const declined = status >= 400 && status < 500 && status !== 429;   // off there, no grant, not the streamer's stream
            if (declined || i >= tries.waits.length) {
                console.warn(`[BanOnce] not carried (${status || 'no answer'})`);
                // Not done there: told as a refusal is, so the person who acted does not take silence for done.
                const news = fresh([...asked].map((platform) => ({ platform, why: declined ? DECLINED : AWAY })), userId, Date.now());
                if (news.length) tellNot(news, userId, chatServer);
                return declined ? 'declined' : 'away';
            }
            await new Promise((r) => { const t = setTimeout(r, tries.waits[i]); if (t.unref) t.unref(); });
        }
    }
}

/**
 * An act in a stream's room, after its own write. act: 'ban' | 'timeout' | 'lift'; seconds for a time-out; reason as
 * typed; by: who acted ({ id }); streamId and/or channelId: where; target: { user } (an OpenVibe person) or
 * { platform, name } (a relayed one). → a promise of why it stayed here ('off', 'global', 'no_right', 'unknown',
 * 'no_stream') or what OpenRestream did ('carried', 'refused', 'unconfirmed', 'declined', 'away'). Never throws; nobody awaits it.
 */
function carry(a) {
    // In the order they were made, one after the other for the same person: a lift never overtakes a ban still retried.
    const t = a && a.target;
    const key = `${a && (a.streamId || `c${a.channelId}`)}|${t && t.user ? `u${t.user.id}` : `${t && t.platform}:${String((t && t.name) || '').toLowerCase()}`}`;
    const next = (queues.get(key) || Promise.resolve()).then(() => carryNow(a));
    queues.set(key, next);
    next.then(() => { if (queues.get(key) === next) queues.delete(key); });
    return next;
}

async function carryNow({ act, seconds = null, reason = '', by, streamId = null, channelId = null, target, chatServer = null } = {}) {
    try {
        if (!available()) return 'off';
        if (!by || !by.id || (!streamId && !channelId) || !target || !['ban', 'timeout', 'lift'].includes(act)) return 'global';
        const stream = streamId ? await ctx.getStreamById(streamId) : null;
        const channel = channelId ? await ctx.getChannelById(channelId)
            : stream && (stream.channel_id ? await ctx.getChannelById(stream.channel_id) : await ctx.getChannelByUserId(stream.user_id));
        if (!channel || !channel.user_id) return 'global';
        // Asked now and again right before each try (send): the streamer's switch, and whether whoever acted still may.
        const still = async () => {
            if (!available() || !(await out.settingsOf(channel.user_id)).banOnce) return 'off';
            const mine = Number(by.id) === Number(channel.user_id) || !!await ctx.isChannelModerator(by.id, channel.id);
            return mine ? null : 'no_right';
        };
        const stop = await still();
        if (stop) return stop;
        const [owner, actor] = await Promise.all([ctx.getUserById(channel.user_id), by.username ? by : ctx.getUserById(by.id)]);
        if (!owner || !owner.subject_id) return 'unknown';
        let person = [];
        let std = null;
        if (target.user) {
            if (!stream || !target.user.subject_id || target.user.subject_id === owner.subject_id) return 'unknown';
            person = await linked(stream.id, target.user.subject_id);
            std = await out.openreStreamOf(stream.id);
        } else if (PLATFORMS.includes(String(target.platform || '').toLowerCase()) && target.name) {
            const hit = await relayed(channel, String(target.platform).toLowerCase(), String(target.name));
            if (hit) { person = [hit.account]; std = hit.std || await out.openreStreamOf(hit.streamId); }
        }
        if (!person.length) return 'unknown';
        if (!std) return 'no_stream';
        const who = String((actor && (actor.display_name || actor.username)) || 'a moderator').slice(0, 60);
        const typed = String(reason || '').trim();
        const body = { act, person: person.slice(0, 10), reason: `By ${who} on OpenVibe${typed ? `: ${typed}` : ''}`.slice(0, 500) };
        if (act === 'timeout') body.minutes = Math.min(20160, Math.max(1, Math.ceil((Number(seconds) || 300) / 60)));
        return await send(std, owner.subject_id, body, by.id, chatServer, still);
    } catch (err) {
        console.warn('[BanOnce] not carried:', err && err.message ? String(err.message).slice(0, 120) : 'error');
        return 'away';
    }
}

module.exports = { available, carry, tries, _reset: () => told.clear() };
