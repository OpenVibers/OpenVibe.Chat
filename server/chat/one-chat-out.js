'use strict';
/**
 * One chat everywhere (design "One system for every outside platform", step 4 CHATOR, the way out): what is said on
 * OpenVibe in a stream's chat also shows on its Twitch, Kick and YouTube chats, when the streamer wants it.
 * OpenRestream writes it there (POST /api/v1/chat/lines, openre.chat-lines-request@1, capability openre.chat.write):
 * it shortens, paces and marks the line (who said it, "on OpenVibe"), never sends it back where it was born, and
 * knows its own copies when they come back (echo, left out by ./openre-lines.js).
 *
 * Chat hands over only what may go out (offer): a line said in a stream's room by a person or an anon, shown in the
 * room and fit for Global, for a streamer who switched it on (one_chat_settings), while CHAT_OPENRE_OUT and
 * CHAT_OPENRE_LINES are on. Never a line that is held or hidden (the caller does not offer those), a command (they
 * never reach the save), a direct message, a line meant to vanish (auto delete) or stay covered (a spoiler), an anon's
 * when the streamer said no anons, nor one of somebody who chose "Keep mine on OpenVibe" (one_chat_keep_home).
 * A line deleted here afterwards (a moderator, its writer, a purge, a later hold) is taken back there where the platform
 * lets us: database.js _announceDeleted marks it in one_chat_out, and flush() tells OpenRestream every few seconds. So
 * is a line its writer edits (message-edits.js takeBack: the platforms cannot change a line, so the old words go and the
 * corrected line stays on OpenVibe), and every line of a person who deletes their account (account-data.js erase). A
 * deletion not told yet is kept until it is told (flush never prunes it). No words are kept or logged here.
 * A streamer who also shows their Twitch, Kick or YouTube chat here reads their own copy back from it: isOwnCopy knows it
 * (internal-ingress.js leaves it out of the room and of the public log).
 */
const config = require('../config');
const db = require('../db/database');
const ctx = require('../live-context');

const KEEP_MS = 24 * 3600_000;
const FLUSH_MS = 5000;
let _client = null;
let timer = null;
let prunedAt = 0;

/** The server's switch: both halves (the session events name each stream's slot). */
const available = () => !!(config.openre.chatOut && config.events.openreLines);

function client() {
    if (_client) return _client;
    if (!config.oauth.clientSecret) throw new Error('OV_OAUTH_CLIENT_SECRET is not set');
    const { createClient } = require('openvibe-sdk');
    const { createServiceTokenClient } = require('openvibe-sdk/auth');
    const tokens = createServiceTokenClient({ tokenUrl: `${config.networkInternalUrl}/oauth/token`, clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret, audience: 'openvibe.openre', scope: 'openre.chat.write' });
    _client = createClient({ tokenProvider: tokens, timeoutMs: 5000 });
    return _client;
}
const post = (json) => client().json({ service: 'openre', baseUrl: config.openre.url, audience: 'openvibe.openre', method: 'POST',
    path: '/api/v1/chat/lines', json, idempotent: true, retries: 1 });

/** A streamer's setting: { on, anons, banOnce } (banOnce: ./ban-once.js). No row: off, anons yes, ban once off. */
async function settingsOf(userId) {
    const row = userId ? await db.get('SELECT enabled, anons, ban_once FROM one_chat_settings WHERE channel_user_id = ?', [Number(userId)]) : null;
    return { on: !!(row && row.enabled), anons: row ? !!row.anons : true, banOnce: !!(row && row.ban_once) };
}
/** One statement: a field left out keeps what the row has, also when two saves meet. */
async function saveSettings(userId, { on, anons, ban_once: banOnce }) {
    const b = (v) => (v === undefined ? null : !!v);
    const [e, a, m] = [b(on), b(anons), b(banOnce)];
    await db.run(`INSERT INTO one_chat_settings (channel_user_id, enabled, anons, ban_once, updated_at)
        VALUES (?, COALESCE(?::boolean, false), COALESCE(?::boolean, true), COALESCE(?::boolean, false), ov_now())
        ON CONFLICT (channel_user_id) DO UPDATE SET enabled = COALESCE(?::boolean, one_chat_settings.enabled),
            anons = COALESCE(?::boolean, one_chat_settings.anons), ban_once = COALESCE(?::boolean, one_chat_settings.ban_once),
            updated_at = excluded.updated_at`, [Number(userId), e, a, m, e, a, m]);
}
async function keepsMine(userId) {
    return !!(userId && await db.get('SELECT 1 AS x FROM one_chat_keep_home WHERE user_id = ?', [Number(userId)]));
}
async function setKeepMine(userId, keep) {
    if (keep) await db.run('INSERT INTO one_chat_keep_home (user_id) VALUES (?) ON CONFLICT (user_id) DO NOTHING', [Number(userId)]);
    else await db.run('DELETE FROM one_chat_keep_home WHERE user_id = ?', [Number(userId)]);
    return !!keep;
}

/** The OpenRestream stream (std_…) that shows the Live stream, as its session last said, or null. */
async function openreStreamOf(streamId) {
    const stream = await ctx.getStreamById(streamId).catch(() => null);
    if (!stream || !stream.managed_stream_id) return null;
    const row = await db.get('SELECT stream_id FROM openre_streams WHERE managed_stream_id = ? ORDER BY updated_at DESC LIMIT 1', [Number(stream.managed_stream_id)]);
    return row ? row.stream_id : null;
}

/**
 * A line said and shown in a stream's room (chat-server.js): handed to OpenRestream when it may go out. → why it stayed
 * ('off', 'stays', 'anon', 'kept', 'no_stream', 'deleted', 'edited') or 'offered'. Never throws into the chat's own path.
 */
async function offer({ id, streamId, roomOwner, text, user = null, name, autoDelete = false, replyToName = null }) {
    if (!available() || !id || !streamId || !roomOwner) return 'off';
    if (autoDelete || /\|\|/.test(text) || text.startsWith('!') || text.startsWith('/')) return 'stays';
    const settings = await settingsOf(roomOwner);
    if (!settings.on) return 'off';
    if (!user && !settings.anons) return 'anon';
    if (user && await keepsMine(user.id)) return 'kept';
    const std = await openreStreamOf(streamId);
    if (!std) return 'no_stream';
    const now = Date.now();
    // Noted first, so a deletion, an edit or an erasure that comes while this is on its way is still taken back (flush).
    // The line is read under a share lock: a delete, edit or erasure of it in flight (each locks the row, then marks
    // one_chat_out) ends first and is seen here, or waits for this and then finds the row noted.
    const row = await db.tx(async () => {
        await db.run('INSERT INTO one_chat_out (message_id, at) VALUES (?, ?) ON CONFLICT (message_id) DO NOTHING', [Number(id), now]);
        return db.get('SELECT is_deleted, edited_at FROM chat_messages WHERE id = ? FOR SHARE', [Number(id)]);
    });
    if (!row || row.is_deleted) return 'deleted';
    if (row.edited_at) return 'edited';
    await post({ lines: [{ id: `openvibe:${id}`, stream_id: std, born_on: 'openvibe', text: [...text].slice(0, 500).join(''), may_go_out: true, echo: false,
        // The name the room shows, and no account id: the other platforms only ever see the name.
        writer: { id: null, name: String(name || 'anon').slice(0, 100), bot: false },
        emotes: [], reply_to_name: replyToName ? String(replyToName).slice(0, 100) : null, picture_url: null }] });
    return 'offered';
}

/**
 * Inside the caller's write: these lines are taken back on the other platforms (an edit: the old words must not stay
 * there). Only lines that went out have a row; the others change nothing.
 */
async function takeBack(ids, at = Date.now()) {
    const list = [...new Set((ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    if (list.length) await db.run('UPDATE one_chat_out SET deleted_at = ? WHERE message_id = ANY(?) AND deleted_at IS NULL', [at, list]);
}

// OpenRestream writes "name: words" (name cut at 25, "name (OpenVibe): words" where the platform allows it, "→ name" before a
// reply, a link as "[link]", several lines gathered with " · "), so a copy is known by a name and the words up to a link.
const COPY_MS = 3 * 60_000;
const LINK = /\b(?:https?:\/\/|www\.)\S+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\b/i;
const flat = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
const opening = (s, n) => [...flat(s)].slice(0, n).join('').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A line a platform's chat brought back: is it one we put there a moment ago? Only when the platform says the channel's own
 * account wrote it, or cannot say who owns the room (owns is not false): the same words from anybody else are theirs.
 */
async function isOwnCopy({ streamId, text, owns, now = Date.now() }) {
    if (!available() || owns === false || !streamId || !text || !String(text).includes(': ')) return false;
    const rows = await db.all(`SELECT m.username, m.message FROM one_chat_out o JOIN chat_messages m ON m.id = o.message_id
        WHERE m.stream_id = ? AND o.at > ? ORDER BY o.at DESC LIMIT 300`, [Number(streamId), now - COPY_MS]);
    const said = flat(text);
    return rows.some((r) => {
        const words = String(r.message || '').split(LINK)[0];
        return new RegExp(`(?:^|: | · )${opening(r.username || 'someone', 25)}(?: \\([^)]{1,40}\\))?: (?:→ .{1,25} )?${opening(words, 40)}`).test(said);
    });
}

/** The deletions OpenRestream was not told yet, 100 a request. → how many it took. */
async function flush({ now = Date.now() } = {}) {
    if (!available()) return 0;
    // A day old and never deleted, or told: forgotten. A deletion not told yet stays until OpenRestream takes it.
    if (now - prunedAt > 3600_000) { prunedAt = now; await db.run('DELETE FROM one_chat_out WHERE at < ? AND (deleted_at IS NULL OR told_at IS NOT NULL)', [now - KEEP_MS]); }
    const ids = (await db.all('SELECT message_id FROM one_chat_out WHERE deleted_at IS NOT NULL AND told_at IS NULL ORDER BY message_id LIMIT 100')).map((r) => Number(r.message_id));
    if (!ids.length) return 0;
    await post({ deleted: ids.map((i) => `openvibe:${i}`) });
    await db.run('UPDATE one_chat_out SET told_at = ? WHERE message_id = ANY(?)', [now, ids]);
    return ids.length;
}

function start({ intervalMs = FLUSH_MS, log = console } = {}) {
    if (timer) return;
    timer = setInterval(() => { flush().catch((err) => log.warn('[OneChat] deletions not taken yet:', err && err.message)); }, intervalMs);
    if (timer.unref) timer.unref();
}
function stop() { if (timer) clearInterval(timer); timer = null; }

module.exports = { available, offer, isOwnCopy, takeBack, flush, settingsOf, saveSettings, keepsMine, setKeepMine, openreStreamOf, start, stop };
