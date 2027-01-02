'use strict';
/**
 * The lines of outside platforms from OpenRestream (design "One system for every outside platform", step 4 CHATOR), from
 * OpenVibe.Events, with CHAT_OPENRE_LINES on (off by default; ../events/consumer.js hands these events here).
 *
 *   openre.session.*     a session names the Live slot its stream shows on (external_refs live:managed_stream): kept in
 *                        openre_streams, so a line finds the Live stream that is live on that slot.
 *   openre.chat.message  goes the way a line from Live's relay goes (Live server/integrations/chat-relay-service.js
 *                        _broadcastMessage): into the public log, hidden senders too; then, unless the channel hid or
 *                        banned the name, a channel's !sound plays, or the line goes to the stream's room and Global,
 *                        is read aloud, counts for the name's notes, and a first line gets its welcome. It takes the
 *                        same write and delivery as Live's requests (internal-ingress applyAs) under keys made of the
 *                        platform's id, so a redelivery changes nothing. What the platform says was paid, gifted or a
 *                        membership's months (paid, gift, member_months: openvibe-contracts PR #665, all optional) is
 *                        kept with the line in the contract's shapes (openvibe-shared/ov-relay-lines.js shape), so the room
 *                        shows it apart; nothing is granted for it. While Live's relay still reads the same chat, the
 *                        copy that comes second is left out (relay-twins.js). Our own copies (echo) are left out.
 *   openre.chat.deleted  the platform took lines away (some, one writer's, all): they leave the room, Global and the
 *                        public log (openre_log_lines maps each platform line to its log row, a hidden name's too),
 *                        found by the OpenRestream stream they came on, also when the Live stream is over.
 *   openre.chat.status   connected, reconnecting or stopped: kept for the operator (/ready), never shown.
 * No line's words are written to the console or kept here.
 */
const crypto = require('crypto');
const db = require('../db/database');
const ctx = require('../live-context');

const platforms = require('./platforms');
const paidLines = require('openvibe-shared/ov-relay-lines');

const PRINCIPAL = 'openre';
/**
 * A line of every platform OpenRestream reads (the catalogue, openvibe-sdk/platforms, by way of ./platforms.js): the id
 * Chat stores, its name and colour, and the label in front of a name. A listed platform's name is "[Label] name" as Live's
 * relay writes it (chat-relay-service.js PLATFORM_LABELS: YouTube's is "YT"), which the room, the log and the claims read
 * back as that platform. One not listed yet has no label they read back: its name stands alone, and source_platform
 * carries the platform, shown with the general mark and the platform's name. null only for a word that is no platform.
 */
function placeOf(raw) {
    const id = platforms.fromCatalogue(raw);
    const e = id ? platforms.get(id) : null;
    if (!e) return null;
    const label = e.unlisted ? '' : id === 'youtube' ? 'YT' : /^[A-Za-z]+$/.test(e.name) && platforms.canon(e.name) === id ? e.name : id;
    return { id, name: e.name, label, color: /^#[0-9a-f]{6}$/i.test(e.colour) ? e.colour : null };
}
const STREAM_RE = /^std_[0-9A-HJKMNP-TV-Z]{26}$/;
// A chat's room as OpenRestream names it (store/outputs.js: 200 at most, a Nostr stream's naddr is ~140), kept whole in the log.
const ROOM_MAX = 200;
const RETRY_MS = 2 * 60_000;       // a line whose room is not known yet is asked again (Events retries) this long
const KEEP_MS = 24 * 3600_000;     // openre_lines: a platform deletes a line within a day or never
const status = new Map();          // destination id -> { platform, room, state, error, at }
let prunedAt = 0;

const str = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
const keyOf = (p, part) => `openre:${p.place}:${crypto.createHash('sha256').update(String(p.id)).digest('hex').slice(0, 40)}:${part}`;
// A refusal (a shape the ingress does not take, a stream Live no longer has, a key already used for other words) ends
// that step: Events would only deliver it again and again. Anything else throws, and Events delivers it again.
const apply = (chatServer, family, body, opts) => require('./internal-ingress').applyAs(chatServer, PRINCIPAL, family, body, opts)
    .catch((err) => { if (err.status >= 400 && err.status < 500) return { refused: err.status }; throw err; });

function slotOf(p) {
    const ref = (Array.isArray(p.external_refs) ? p.external_refs : []).find((r) => r && r.service === 'live' && r.type === 'managed_stream');
    const id = ref ? Number(ref.id) : NaN;
    return Number.isSafeInteger(id) && id > 0 ? id : null;
}

async function session(p, now) {
    const slot = slotOf(p);
    if (!STREAM_RE.test(String(p.stream_id || ''))) return 'ignored:payload';
    if (!slot) return 'ignored:no_slot';
    await db.run(`INSERT INTO openre_streams (stream_id, managed_stream_id, updated_at) VALUES (?, ?, ?)
        ON CONFLICT (stream_id) DO UPDATE SET managed_stream_id = excluded.managed_stream_id, updated_at = excluded.updated_at`, [p.stream_id, slot, now]);
    return 'noted';
}

/** The Live stream live on the slot this OpenRestream stream shows on, or null. */
async function streamOf(p) {
    const row = await db.get('SELECT managed_stream_id FROM openre_streams WHERE stream_id = ?', [String(p.stream_id)]);
    const live = row && await ctx.liveStreamForSlot(Number(row.managed_stream_id));
    return live ? await ctx.ensureStream(live.id) : null;
}

async function message(chatServer, p, now) {
    const w = p.writer && typeof p.writer === 'object' ? p.writer : {};
    const place = placeOf(p.platform);
    if (!place || !str(p.id, 100) || !str(p.text, 500) || !p.text.trim() || !str(w.name, 100) || !str(p.room, ROOM_MAX) || !str(p.born_at, 40)) return 'ignored:payload';
    if (p.echo === true) return 'ignored:echo';
    const stream = await streamOf(p);
    if (!stream) {
        // The session's event may come after its first lines: Events asks again for a while, then the line is let go.
        if (now - Date.parse(p.born_at) < RETRY_MS) { const e = new Error('The room of this line is not known yet'); e.retry = true; throw e; }
        return 'ignored:no_stream';
    }
    p = { ...p, place: place.id };
    const name = w.name;
    const prefixed = place.label ? `[${place.label}] ${name}` : name;
    const color = place.color ? { profile_color: place.color } : {};
    const picture = str(w.picture, 500) && /^https:\/\//.test(w.picture) ? w.picture : null;
    // The platform says whether the writer owns the room (OpenRestream's writer.owner): a known false is passed on too, so
    // a viewer's line is never taken for our own copy (one-chat-out.js isOwnCopy: only "not false" may be ours).
    const owns = typeof w.owner === 'boolean' ? { owns_channel: w.owner } : {};
    const channel = stream.channel_id ? await ctx.getChannelById(stream.channel_id) : await ctx.getChannelByUserId(stream.user_id);
    const hidden = !!(channel && await db.isRelayUserHidden(channel.id, place.id, name));
    // The log is given the name as the room shows it: it takes off only the platform's own label, the one added here, so a
    // writer's own "[Twitch] Sam" (Vaughn Live) or "[GoodGame] Pat" (GoodGame) stays whole (database.js logRelayMessage).
    const log = await apply(chatServer, 'moderation', { key: keyOf(p, 'log'), action: 'relay-log', platform: place.id, channel: p.room, channel_name: p.room,
        username: prefixed, message: p.text, avatar_url: picture, sent_at: p.born_at, stream_id: stream.id, hidden, ...owns, ...paidLines.shape(p) });
    // The log row that stands (ours, or Live's copy that came first), so the platform's deletion takes it out of the log.
    if (log.id) await db.run(`INSERT INTO openre_log_lines (line_id, stream_id, openre_stream, platform, writer_id, writer_login, log_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (line_id) DO NOTHING`, [`${place.id}:${p.id}`.slice(0, 120), stream.id, p.stream_id, place.id, w.id || null, w.login ? String(w.login).toLowerCase() : null, log.id, now]);
    if (hidden) return 'hidden';
    const relay = { username: prefixed, role: 'external', ...color, avatar_url: picture, sourcePlatform: place.id };
    const parts = p.text.trim().split(/\s+/);
    const command = parts[0].startsWith('!') ? parts[0].slice(1).toLowerCase() : '';
    if (command && await db.getChannelSoundByCommand(stream.user_id, command)) {
        await apply(chatServer, 'events', { key: keyOf(p, 'sound'), target: { kind: 'stream', id: stream.id },
            frame: { type: 'channel-sound', streamId: stream.id, command, args: parts.slice(1).map((a) => a.slice(0, 120)).slice(0, 20), relay } });
        return 'sound';
    }
    const paid = paidLines.shape(p);
    const linked = require('./linked-people');
    // A linked writer Network answered about already, banned or timed out in this stream: the line is saved held, so it goes
    // to nobody but who moderates there (linked-people.js heldBefore). One not known yet is held once the answer comes.
    const banned = str(w.id, 100) && await linked.heldBefore({ platform: place.id, id: w.id, streamId: stream.id });
    const saved = await apply(chatServer, 'messages', { key: keyOf(p, 'line'), stream_id: stream.id, username: prefixed, message: p.text,
        message_type: 'chat', is_global: false, source_platform: place.id, mirror: true, ...owns, ...(paid ? { metadata: paid } : {}),
        frame: { role: 'external', ...color, ...(picture ? { avatar_url: picture } : {}) },
        tts: { identity_key: `${place.id}:${prefixed}` } }, banned ? { held: 'banned' } : undefined);
    // Live's copy came first: this one is left out, and the platform's id is kept for the line that stands, so a deletion finds it.
    const message = saved.id || saved.twin_of;
    if (message) await db.run(`INSERT INTO openre_lines (line_id, stream_id, openre_stream, platform, writer_id, writer_login, message_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (line_id) DO NOTHING`, [`${place.id}:${p.id}`.slice(0, 120), stream.id, p.stream_id, place.id, w.id || null, w.login ? String(w.login).toLowerCase() : null, message, now]);
    // The writer's linked OpenVibe person, if they show it in chats (linked-people.js): the line that stands becomes them a
    // moment later; it is never waited for. The platform's own id only, never the name somebody else may take over.
    if (message && !saved.refused) linked.line(chatServer, { platform: place.id, id: str(w.id, 100) ? w.id : null, name, messageId: message, streamId: stream.id,
        text: p.text, logId: log.id || null, held: saved.held === 'banned' });
    if (saved.suppressed || saved.refused || !saved.id) return 'left_out';
    if (now - prunedAt > 3600_000) {
        prunedAt = now;
        await db.run('DELETE FROM openre_lines WHERE at < ?', [now - KEEP_MS]);
        await db.run('DELETE FROM openre_log_lines WHERE at < ?', [now - KEEP_MS]);
    }
    await apply(chatServer, 'moderation', { key: keyOf(p, 'record'), action: 'relay-record', platform: place.id, username: name });
    if (saved.first_chat) {
        await apply(chatServer, 'events', { key: keyOf(p, 'welcome'), target: { kind: 'stream', id: stream.id },
            frame: { type: 'system', message: `Welcome ${name} from ${place.label || place.name}! 👋`, timestamp: p.born_at } });
    }
    return saved.held === 'banned' ? 'held' : 'shown';
}

/**
 * The platform's deletion, found by the OpenRestream stream each line came on (openre_stream): also after the Live stream
 * ended or left the slot, when a moderator still clears a name's lines (the mapping is kept a day either way).
 */
async function deleted(chatServer, event, p) {
    const place = placeOf(p.platform);
    if (!place || !STREAM_RE.test(String(p.stream_id || ''))) return 'ignored:payload';
    const ids = (Array.isArray(p.ids) ? p.ids : []).filter((x) => str(x, 100)).slice(0, 100).map((x) => `${place.id}:${x}`);
    const w = p.writer && typeof p.writer === 'object' ? p.writer : null;
    // Some lines, one writer's or all: the same choice over the room's lines and over the log's rows.
    const which = (base) => (p.all === true ? db.all(base, [p.stream_id, place.id])
        : ids.length ? db.all(`${base} AND l.line_id = ANY(?)`, [p.stream_id, place.id, ids])
            : w && (w.id || w.login) ? db.all(`${base} AND (l.writer_id = ? OR l.writer_login = ?)`, [p.stream_id, place.id, w.id || '', String(w.login || '').toLowerCase()])
                : []);
    const rows = await which('SELECT l.message_id FROM openre_lines l JOIN chat_messages m ON m.id = l.message_id WHERE m.is_deleted = 0 AND l.openre_stream = ? AND l.platform = ?');
    for (const r of rows) {
        await apply(chatServer, 'moderation', { key: `openre:deleted:${event.event_id}:${r.message_id}`, action: 'delete-message', id: Number(r.message_id), deleted_by: PRINCIPAL });
    }
    // The public log keeps every line a platform shows; one the platform took away leaves it too (as an approved
    // removal does, archive/removal.js: archive_removed_at, and the AI summaries that quote it forget its words).
    const logs = (await which(`SELECT l.log_id FROM openre_log_lines l JOIN relay_log r ON r.id = l.log_id
        WHERE r.archive_removed_at IS NULL AND l.openre_stream = ? AND l.platform = ?`)).map((r) => Number(r.log_id));
    if (logs.length) {
        await db.transaction(async () => {
            await db.run('UPDATE relay_log SET archive_removed_at = ov_now() WHERE id = ANY(?) AND archive_removed_at IS NULL', [logs]);
            await require('../ai/forget-words').lines(db, { relay: logs });
        });
        require('../archive/pages').invalidateSitemap();
    }
    return rows.length || logs.length ? 'deleted' : 'unchanged';
}

/** One openre.* envelope: an outcome, or throws (a storage failure, or a room not known yet) so Events delivers it again. */
async function handle(chatServer, event, now = Date.now()) {
    if (event.source !== 'openre') return 'ignored:source';
    const p = event.payload && typeof event.payload === 'object' ? event.payload : {};
    if (event.event_type.startsWith('openre.session.')) return session(p, now);
    if (event.event_type === 'openre.chat.message') return message(chatServer, p, now);
    if (event.event_type === 'openre.chat.deleted') return deleted(chatServer, event, p);
    if (event.event_type === 'openre.chat.status') {
        if (!str(p.destination_id, 40) || !['connected', 'reconnecting', 'stopped'].includes(p.state)) return 'ignored:payload';
        if (p.state === 'stopped') status.delete(p.destination_id);
        else status.set(p.destination_id, { platform: p.platform, room: p.room, state: p.state, error: str(p.error, 300) ? p.error : null, at: new Date(now).toISOString() });
        while (status.size > 500) status.delete(status.keys().next().value);
        return 'noted';
    }
    return 'ignored:type';
}

module.exports = { handle, PRINCIPAL, TOPICS: ['openre.session.*', 'openre.chat.*'], status: () => Object.fromEntries(status) };
