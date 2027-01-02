/** Typed, service-token ingress for writes that Live still originates. */
'use strict';

const crypto = require('crypto');
const express = require('express');
const contracts = require('openvibe-contracts');
const { isIP } = require('net');
const db = require('../db/database');
const ctx = require('../live-context');
const dm = require('./dm');
const expiry = require('./expiry');
const helpNotice = require('./help-notice');
const serviceAuth = require('../net/service-auth');
const streamEvents = require('./stream-events');
const twins = require('./relay-twins');
const { createRelayClaims, CLAIM_CODE_RE, platformOf, relaySender } = require('../archive/claims');
const relayClaims = createRelayClaims(db);
const roomClaims = require('../archive/room-claims').createRoomClaims(db);
// A line of a platform whose support was removed, from an older Live: answered as taken, kept nowhere, shown nowhere.
const { gone } = require('../db/frozen-rs');

const locks = new Map();
const int = (v) => Number.isSafeInteger(v) && v > 0;
const str = (v, max = 2000) => typeof v === 'string' && v.length > 0 && v.length <= max;
const obj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const optionalId = (v) => v == null || int(v);
const bool = (v) => v == null || typeof v === 'boolean';
const bad = (message) => { const e = new Error(message); e.status = 400; throw e; };
const missing = (message) => { const e = new Error(message); e.status = 404; throw e; };
function fields(v, allowed) {
    if (!obj(v) || Object.keys(v).some((k) => !allowed.includes(k))) bad('Invalid fields');
}
function stable(v) {
    if (Array.isArray(v)) return v.map(stable);
    if (obj(v)) return Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])]));
    return v;
}
function hash(v) { return crypto.createHash('sha256').update(JSON.stringify(stable(v))).digest('hex'); }

// Reserve the key before the domain write, in the same transaction. A concurrent process waits
// on the unique index and returns the committed result; a failed write rolls the key back.
async function once(req, family, body, write, deliver) {
    const principal = req.principal.sub;
    const key = body.key;
    const bodyHash = hash(body);
    const lockKey = `${principal}|${family}|${key}`;
    while (locks.has(lockKey)) await locks.get(lockKey);
    let unlock;
    locks.set(lockKey, new Promise((resolve) => { unlock = resolve; }));
    try {
        const result = await db.tx(async () => {
            const inserted = await db.run(
                `INSERT INTO chat_ingress_applied (principal, family, key, body_hash, result, applied_at)
                 VALUES (?, ?, ?, ?, '{}', ?) ON CONFLICT DO NOTHING`,
                [principal, family, key, bodyHash, Date.now()]
            );
            if (!inserted.changes) {
                const old = await db.get('SELECT body_hash, result FROM chat_ingress_applied WHERE principal = ? AND family = ? AND key = ?', [principal, family, key]);
                if (!old || old.body_hash !== bodyHash) { const e = new Error('Idempotency key reused with a different body'); e.status = 409; throw e; }
                return JSON.parse(old.result);
            }
            const value = await write();
            await db.run('UPDATE chat_ingress_applied SET result = ? WHERE principal = ? AND family = ? AND key = ?', [JSON.stringify(value), principal, family, key]);
            return value;
        });
        // The claim prevents two Chat processes from broadcasting the same retry at once. A
        // crashed process leaves a lease that another retry can reclaim after five minutes.
        const claimed = await db.run(
            `UPDATE chat_ingress_applied SET delivered = 2, delivery_claimed_at = ?
             WHERE principal = ? AND family = ? AND key = ?
               AND (delivered = 0 OR (delivered = 2 AND delivery_claimed_at < ?))`,
            [Date.now(), principal, family, key, Date.now() - 5 * 60_000]
        );
        if (claimed.changes) {
            try {
                await deliver(result);
                await db.run('UPDATE chat_ingress_applied SET delivered = 1 WHERE principal = ? AND family = ? AND key = ?', [principal, family, key]);
            } catch (err) {
                await db.run('UPDATE chat_ingress_applied SET delivered = 0 WHERE principal = ? AND family = ? AND key = ? AND delivered = 2', [principal, family, key]).catch(() => {});
                throw err;
            }
        } else {
            // Another process holds the claim, or one crashed holding it: the caller must retry
            // rather than take a 200 for a broadcast that may never happen.
            const row = await db.get('SELECT delivered FROM chat_ingress_applied WHERE principal = ? AND family = ? AND key = ?', [principal, family, key]);
            if (Number(row?.delivered) !== 1) { const e = new Error('Delivery in progress; retry with the same key'); e.status = 503; throw e; }
        }
        return result;
    } finally { locks.delete(lockKey); unlock(); }
}

function endpoint(family, validate, write, deliver) {
    return async (req, res) => {
        try {
            const body = req.body;
            if (!obj(body) || !str(body.key, 160) || !/^[A-Za-z0-9:._-]+$/.test(body.key)) bad('A valid idempotency key is required');
            validate(body);
            const result = await once(req, family, body, () => write(body, req), (saved) => deliver(body, saved, req));
            const { rows, ...publicResult } = result;
            res.json({ ok: true, ...publicResult });
        } catch (err) {
            if (err.status) return res.status(err.status).json({ ok: false, error: err.message });
            console.error(`[ChatIngress] ${family}:`, err);
            res.status(503).json({ ok: false, error: 'Chat ingress unavailable; retry with the same key' });
        }
    };
}

const ROLES = ['admin', 'global_mod', 'streamer', 'user', 'anon', 'external'];
function validateMessage(b) {
    fields(b, ['key', 'stream_id', 'channel_user_id', 'user_id', 'anon_id', 'username', 'message', 'message_type', 'is_global', 'reply_to_id', 'source_platform', 'auto_delete_at', 'metadata', 'mirror', 'dm', 'tts', 'frame', 'first_chat_key', 'owns_channel']);
    // owns_channel (relay copies, also on relay-log): the platform says the sender owns the room. Absent when not known.
    if ('owns_channel' in b && typeof b.owns_channel !== 'boolean') bad('Invalid owns_channel');
    if (!str(b.message) || !b.message.trim() || !str(b.username, 120)) bad('Invalid message or username');
    // An ISO 8601 instant (no zone means UTC, as Chat's database reads it). Date.parse also took shapes the
    // database cannot read and read a zone-less time as local, so the fanout and the readers could disagree.
    if (b.auto_delete_at != null && (!str(b.auto_delete_at, 40) || !expiry.valid(b.auto_delete_at))) bad('Invalid expiry');
    if (b.dm) {
        fields(b.dm, ['to_user_id']);
        if (!int(b.user_id) || !int(b.dm.to_user_id) || b.stream_id != null || b.channel_user_id != null || b.mirror || b.tts || b.frame) bad('Invalid DM');
    } else {
        if (!optionalId(b.stream_id) || !optionalId(b.channel_user_id) || !optionalId(b.user_id) || !optionalId(b.reply_to_id)) bad('Invalid message ID');
        if (b.anon_id != null && !str(b.anon_id, 80)) bad('Invalid anonymous ID');
        if (b.message_type != null && !['chat', 'system', 'donation', 'command', 'tts', 'channel-sound', 'soundboard', 'clip'].includes(b.message_type)) bad('Invalid message type');
        if (b.mirror != null && typeof b.mirror !== 'boolean') bad('Invalid mirror flag');
        if (b.is_global != null && typeof b.is_global !== 'boolean') bad('Invalid global flag');
        if (b.source_platform != null && !str(b.source_platform, 80)) bad('Invalid source platform');
        if (b.first_chat_key != null && (!str(b.first_chat_key, 160) || !/^(?:user|anon|ext):./.test(b.first_chat_key))) bad('Invalid first-chat key');
        if (b.metadata != null && (!obj(b.metadata) || JSON.stringify(b.metadata).length > 8192)) bad('Invalid metadata');
        if (b.frame != null) {
            const f = b.frame;
            fields(f, ['role', 'profile_color', 'avatar_url', 'is_ai', 'is_bot', 'filtered', 'core_username', 'display_name']);
            if ((f.role != null && !ROLES.includes(f.role)) || (f.profile_color != null && !/^#[0-9a-fA-F]{3,8}$/.test(f.profile_color))
                || (f.avatar_url != null && !str(f.avatar_url, 500)) || !bool(f.is_ai) || !bool(f.is_bot) || !bool(f.filtered)
                || (f.core_username != null && !str(f.core_username, 120)) || (f.display_name != null && !str(f.display_name, 120))) bad('Invalid frame');
        }
        if (b.tts != null) {
            fields(b.tts, ['voice', 'identity_key', 'key']);
            if (b.tts.voice != null && !str(b.tts.voice, 80)) bad('Invalid TTS voice');
            if (b.tts.identity_key != null && !str(b.tts.identity_key, 120)) bad('Invalid TTS identity');
            if (b.tts.key != null && !str(b.tts.key, 160)) bad('Invalid TTS key');
            if (!b.stream_id && !b.channel_user_id) bad('TTS needs a room');
        }
    }
}

// A relayed name's claim proof (plan-public-chat piece 6): the claimant posts their one-time
// code in their own platform chat; relay ingest suppresses that one message everywhere (no chat
// copy, no archive row — a hidden row would still publish in /logs — and no sound announce).
// The same provider message reaches Chat on the archive log (the raw name), the chat copy and a
// sound command (the name Live prefixed "[Label] "). Whichever arrives first verifies the claim;
// every other arrival, in any order and however late a retry, is matched against the code that
// verified it (claims.codeMatchesVerified). Non-relay messages and non-proofs pass untouched; the
// lookups run only when the code pattern is present.
// A room code (ov-room-, ../archive/room-claims.js) is matched the same way; `room` says where this copy was typed and
// whether the platform says the sender owns it (owns_channel).
async function isClaimProof(platform, name, text, room = { via: 'sound' }) {
    if (platformOf(platform) && text && await roomClaims.seen({ platform, name, text, ...room })) return true;
    if (!platformOf(platform) || !text || !CLAIM_CODE_RE.test(text)) return false;
    if (await relayClaims.match({ platform, name, codeText: text })) return true;
    return relayClaims.codeMatchesVerified(platform, name, text);
}

async function writeMessage(b, req) {
    if (b.dm) {
        if (await dm.isBlockedEither(b.user_id, b.dm.to_user_id)) { const e = new Error('DM participants are blocked'); e.status = 403; throw e; }
        if (!await ctx.getUserById(b.user_id) || !await ctx.getUserById(b.dm.to_user_id)) { const e = new Error('DM participant not found'); e.status = 404; throw e; }
        const conversationId = await dm.getOrCreateDirect(b.user_id, b.dm.to_user_id);
        const message = await dm.sendMessage(conversationId, b.user_id, b.message);
        if (!message) bad('Invalid message');
        return { id: Number(message.id), conversation_id: Number(conversationId), to_user_id: b.dm.to_user_id };
    }
    if (gone(b.source_platform, b.username, b.user_id)) return { suppressed: true };
    if (b.source_platform) {
        const sender = relaySender(b.source_platform, b.username);
        if (await isClaimProof(sender.platform, sender.name, b.message, { via: 'chat', stream: b.stream_id, owns: b.owns_channel })) return { suppressed: true };
        // One chat everywhere put this line there itself (one-chat-out.js): it is in the room already.
        if (await require('./one-chat-out').isOwnCopy({ streamId: b.stream_id, text: b.message, owns: b.owns_channel })) return { suppressed: true };
        // The same platform line from Live's relay and from OpenRestream (relay-twins.js): the second copy is left out.
        if ((b.message_type || 'chat') === 'chat') {
            const first = await twins.second({ kind: 'line', streamId: b.stream_id, platform: b.source_platform, username: b.username, text: b.message, from: req.principal.sub, id: b.key });
            // Only OpenRestream's half is told which message it is: it keeps the platform's id for a later deletion.
            if (first) return req.principal.sub === 'openre' ? { suppressed: true, twin_of: twins.messageOf(first) } : { suppressed: true };
        }
    }
    if (b.stream_id && !await ctx.ensureStream(b.stream_id)) missing('Stream not found');
    const saved = await db.saveChatMessage({
        ...b,
        is_global: b.is_global ?? (!b.stream_id && !b.channel_user_id),
        is_filtered: b.frame?.filtered === true ? 1 : 0,
        ...(req.held ? { held: { why: req.held, hide: true } } : {}),
    });
    const id = Number(saved.lastInsertRowid);
    if (b.source_platform) await twins.saved(req.principal.sub, b.key, id);
    const channelUserId = b.channel_user_id || (b.stream_id ? (await ctx.getStreamById(b.stream_id))?.user_id : null) || null;
    // first_chat (chat.send-result 1.2.0): the save records the welcome in the resolved
    // channel, so its answer already says whether this line used it up.
    return { id, stream_id: b.stream_id || null, channel_user_id: channelUserId, first_chat: !!saved.first_chat, ...(req.held && saved.held ? { held: saved.held.why } : {}) };
}

// A relayed person's line goes past the help check first, whatever becomes of it (shown, hidden, expired), as a line typed
// here does (server/chat/help-notice.js): a hit tells the room's owner and moderators once the line went where it goes.
// A claim proof, a DM, a bot's or the AI's line and every other type are not a person's chat line there.
async function deliverMessage(chatServer, b, result) {
    const person = !result.suppressed && !b.dm && (b.message_type || 'chat') === 'chat' && b.source_platform;
    const hit = person ? await helpNotice.relayed({ platform: b.source_platform, username: b.username, text: b.message,
        streamId: result.stream_id, channelUserId: result.channel_user_id, lineId: result.id, bot: !!(b.frame && (b.frame.is_bot || b.frame.is_ai)) },
    chatServer._now ? chatServer._now() : Date.now()).catch(() => null) : null;
    try { return await fanoutMessage(chatServer, b, result); }
    finally { if (hit) await helpNotice.tell(chatServer, hit).catch(() => console.warn('[HelpNotice] not told')); }
}

async function fanoutMessage(chatServer, b, result) {
    if (result.suppressed) return;
    if (b.dm) {
        // The same message shape as dm-routes: the saved row plus the sender's account fields.
        // A retry after the row was deleted has nothing left to deliver.
        const row = await db.get('SELECT * FROM dm_messages WHERE id = ?', [result.id]);
        if (!row) return;
        const { sender_subject_id, ...message } = row;
        const sender = await ctx.getUserById(b.user_id);
        Object.assign(message, { username: sender?.username, display_name: sender?.display_name, avatar_url: sender?.avatar_url, profile_color: sender?.profile_color });
        const frame = { type: 'dm', conversation_id: result.conversation_id, message };
        await chatServer.sendDm(b.dm.to_user_id, frame);
        await chatServer.sendDm(b.user_id, frame);
        return;
    }
    // A line already past its expiry (a relay's short-lived line, or a retry that lands late) is never shown: the save
    // kept only its settlement (an already-retired row with its id and room, nothing it said), so the live fanout
    // (rooms, the Global mirror, TTS) sends nothing either; the body is not kept past this request.
    // The expiry is the one the save stored (expiry.normalize), read the way the history reads read it.
    const expiresAt = expiry.normalize(b.auto_delete_at);
    if (expiry.expired(expiresAt)) return;
    const frame = { type: 'chat', id: result.id, stream_id: result.stream_id, channel_user_id: result.channel_user_id,
        user_id: b.user_id || null, anon_id: b.anon_id || null, username: b.username, message: b.message,
        message_type: b.message_type || 'chat', is_global: b.is_global ?? (!result.stream_id && !result.channel_user_id),
        reply_to_id: b.reply_to_id || null, auto_delete_at: expiresAt, metadata: b.metadata || null,
        source_platform: b.source_platform || null, timestamp: new Date().toISOString(), ...(b.frame || {}) };
    // Bridge-side policy caches can lag a ban. Check Chat's policy once for all fanout,
    // including the Global mirror and the TTS queue.
    if (!(await require('./relay-visibility').filter([frame])).length) return;
    // Saved held (applyAs `held`): every way out below (the room, Global, the streamer's other rooms, TTS) finds it held by
    // its id, so it reaches only who moderates there, in red, as a line the room's words held.
    if (result.held) chatServer._rememberHeld([result.id], { why: result.held, user_id: null, anon_id: null, room: result.channel_user_id || null });
    if (result.channel_user_id || result.stream_id) await chatServer.broadcastToChannelRoom(result.channel_user_id, result.stream_id, frame);
    // A Global card line from Live: older go-live cards of the channel end where a new one begins, and a recording
    // that joins its ended go-live card changes that card instead of standing beside it (live-cards.js).
    else if (!(await require('./live-cards').globalLine(chatServer, frame))) await chatServer.broadcastGlobal(frame);
    // Its link cards, after the line is out, as a line typed here gets them (12-28: a line that came over from another site's
    // chat never had one).
    if (frame.message_type === 'chat' && !frame.filtered) {
        const place = result.channel_user_id ? `c${result.channel_user_id}` : result.stream_id ? `s${result.stream_id}` : 'global';
        require('./link-previews').schedule({ scope: 'chat', messageId: result.id, text: b.message, place, onReady: (embeds) => {
            if (!embeds.length) return;
            const cards = { type: 'chat_embeds', id: result.id, embeds };
            if (result.channel_user_id || result.stream_id) chatServer.broadcastToChannelRoom(result.channel_user_id, result.stream_id, cards).catch(() => {});
            else chatServer.broadcastGlobal(cards).catch(() => {});
        } });
    }
    if (b.mirror && result.stream_id) {
        await chatServer.forwardToGlobal(result.stream_id, frame);
        await chatServer.forwardToStreamerRooms(result.stream_id, frame);
    } else if (b.mirror && result.channel_user_id) await chatServer.forwardToGlobalByChannel(result.channel_user_id, frame);
    if (b.tts) await chatServer.synthesizeAndBroadcastTTS(result.stream_id, b.username, b.message, b.tts.voice || null, b.source_platform || null, b.tts.identity_key || null, result.channel_user_id, b.tts.key || `m${result.id}`);
}

const TARGETS = new Set(['stream', 'channel', 'owner-streams', 'global', 'all']);
// Live no longer sends call frames (`voice-channels`, `vc-call-invite`, `vc-call-response`: Chat's
// own call server pushes them) or `vibe-coding` (feeds moved here and Chat cleans and delays them
// itself, server/feeds/), so those types are refused rather than delivered past Chat's own checks.
const FRAMES = new Set(['chat', 'system', 'donation', 'goal-update', 'goal-reached', 'update', 'alert', 'channel-sound', 'server_restart',
    'media_queue_update', 'media_now_playing', 'redemption', 'overlay-alert', 'stream-event', 'element-state']);
// The overlay alert feed (Live's server/overlay/overlay-alerts.js): one moment per message, in the
// streamer's own room. The shape is closed — a name, an avatar, an amount and a tipper's words, and
// nothing else: no account, no email, no internals.
const OVERLAY_KINDS = ['follow', 'tip', 'sub', 'raid', 'goal'];
const OVERLAY_UNITS = ['vibes', 'usd', 'viewers'];
const OVERLAY_FRAME = ['type', 'kind', 'id', 'at', 'who', 'amount', 'text'];
function validateOverlayFrame(f, target) {
    fields(f, OVERLAY_FRAME);
    if (!OVERLAY_KINDS.includes(f.kind)) bad('Invalid overlay alert');
    if (!str(f.id, 160) || !/^[A-Za-z0-9:._-]+$/.test(f.id)) bad('Invalid overlay alert id');
    if (!str(f.at, 40) || !Number.isFinite(Date.parse(f.at))) bad('Invalid overlay alert time');
    if (f.who != null) {
        if (!obj(f.who)) bad('Invalid overlay alert person');
        fields(f.who, ['name', 'avatar']);
        if (!str(f.who.name, 120)) bad('Invalid overlay alert person');
        // An avatar is a picture, not a script: only a real image URL (or a path on this site).
        if (f.who.avatar != null && (!str(f.who.avatar, 500) || !/^(?:https?:\/\/|\/)/i.test(f.who.avatar))) bad('Invalid overlay alert avatar');
    }
    if (f.amount != null) {
        if (!obj(f.amount)) bad('Invalid overlay alert amount');
        fields(f.amount, ['value', 'unit']);
        if (!Number.isFinite(f.amount.value) || f.amount.value < 0) bad('Invalid overlay alert amount');
        if (!OVERLAY_UNITS.includes(f.amount.unit)) bad('Invalid overlay alert unit');
    }
    if (f.text != null && !str(f.text, 200)) bad('Invalid overlay alert text');
    // The room is the channel's own: the overlay feed never reaches a global room or another channel.
    if (target.kind !== 'channel' || !int(target.id)) bad('Overlay alert target must be a channel');
}
// An element's state for the Viewer Deck (Live server/elements/press.js announceState): exactly the public
// live.element.state@1 payload (openvibe-contracts) under `type`. The contract is what bounds it, not the 16 KB
// cap of the other frames: up to 32 keys, each a boolean, a number, a string of 200 characters or a list of 64 of
// those, so an ordinary store the SDK accepts (a wheel of 64 long entries) is far over 16 KB. A value is never an
// object, so no account or other nested data can ride along. The room is the channel's own, checked against the
// channel the frame names (writeEvent), and nothing is saved.
const ELEMENT_STATE_PAYLOAD = 'live.element.state@1';
function validateElementStateFrame(f, target) {
    const payload = { ...f };
    delete payload.type;
    if (!contracts.validate(ELEMENT_STATE_PAYLOAD, payload).valid) bad('Invalid element state');
    // RFC 3339 allows any number of second fractions; Live's toISOString has three. This keeps the frame bounded.
    if (!str(f.updated_at, 40)) bad('Invalid element time');
    if (target.kind !== 'channel' || !int(target.id)) bad('Element state target must be a channel');
}
// The largest element-state body the contract admits: 32 keys of 32 characters, each a list of 64 strings of 200
// characters that JSON writes as six bytes each (\u0000), is 2,465,664 bytes, under 2,500 KB with its key and
// target. The events route reads up to this, and only for a caller whose service token already checked; everything
// else on the internal routes keeps 64 KB, and every other event frame keeps its 16 KB cap.
const EVENTS_BODY_LIMIT = 2500 * 1024;
const readEventBody = express.json({ limit: EVENTS_BODY_LIMIT });
// A body past the bound (or not JSON) is the caller's mistake: answered like the ingress's other refusals, not a 500
// that a caller retries.
function eventBody(req, res, next) {
    readEventBody(req, res, (err) => {
        if (!err) return next();
        const status = err.status >= 400 && err.status < 500 ? err.status : 400;
        res.status(status).json({ ok: false, error: status === 413 ? 'Event too large' : 'Invalid JSON body' });
    });
}
function validateEvent(b) {
    fields(b, ['key', 'target', 'frame']);
    fields(b.target, ['kind', 'id']);
    if (!TARGETS.has(b.target.kind) || (['stream', 'channel', 'owner-streams'].includes(b.target.kind) ? !int(b.target.id) : b.target.id != null)) bad('Invalid target');
    if (!obj(b.frame) || !FRAMES.has(b.frame.type) || (b.frame.type !== 'element-state' && JSON.stringify(b.frame).length > 16384) || Object.keys(b.frame).some((k) => /^(?:__proto__|constructor|prototype)$/.test(k))) bad('Invalid frame');
    if (['system', 'server_restart'].includes(b.frame.type) && !str(b.frame.message, 4000)) bad('Invalid frame message');
    // The transient news card (Live news-service): a chat frame that is never saved, so only news.
    if (b.frame.type === 'chat') {
        fields(b.frame, ['type', 'message_type', 'username', 'message', 'url', 'news_source', 'timestamp', 'source_platform', 'system']);
        if (b.frame.message_type !== 'news' || !str(b.frame.username, 120) || !str(b.frame.message, 4000) || (b.frame.url != null && !str(b.frame.url, 500))
            || (b.frame.news_source != null && !str(b.frame.news_source, 120)) || (b.frame.source_platform != null && b.frame.source_platform !== 'news')
            || !bool(b.frame.system) || !str(b.frame.timestamp, 40) || !Number.isFinite(Date.parse(b.frame.timestamp))) bad('Invalid news card');
        if (b.target.kind !== 'stream') bad('News target must be a stream');
    }
    if (b.frame.type === 'alert' && (!int(b.frame.streamerId) || !optionalId(b.frame.streamId) || !['goal', 'donation'].includes(b.frame.kind))) bad('Invalid alert');
    if (b.frame.type === 'overlay-alert') validateOverlayFrame(b.frame, b.target);
    if (b.frame.type === 'element-state') validateElementStateFrame(b.frame, b.target);
    if (b.frame.type === 'channel-sound' && (!int(b.frame.streamId) || !str(b.frame.command, 120) || (b.frame.userId != null && !int(b.frame.userId)) || (b.frame.anonId != null && !str(b.frame.anonId, 80)) || (b.frame.args != null && (!Array.isArray(b.frame.args) || b.frame.args.length > 20 || b.frame.args.some((a) => !str(a, 120)))) || (b.frame.relay != null && (!obj(b.frame.relay) || !str(b.frame.relay.username, 120))))) bad('Invalid channel sound');
    if (b.frame.type === 'alert' && (b.target.kind !== 'channel' || b.target.id !== b.frame.streamerId)) bad('Alert target must be its channel owner');
    if (b.frame.type === 'channel-sound' && (b.target.kind !== 'stream' || b.target.id !== b.frame.streamId)) bad('Sound target must be its stream');
    if (b.frame.type === 'media_queue_update' && !obj(b.frame.state)) bad('Invalid media queue');
    if (b.frame.type === 'media_now_playing' && b.frame.request !== null && !obj(b.frame.request)) bad('Invalid media request');
    if (b.frame.type.startsWith('media_') && b.target.kind !== 'owner-streams') bad('Media target must be the owner streams');
    if (b.frame.type === 'redemption' && (!str(b.frame.username, 120) || !str(b.frame.reward_title, 200) || !Number.isFinite(b.frame.cost) || (b.frame.user_input != null && typeof b.frame.user_input !== 'string'))) bad('Invalid redemption');
    if (b.frame.type === 'redemption' && b.target.kind !== 'stream') bad('Stream event target must be a stream');
    if (b.frame.type === 'stream-event') {
        if (b.target.kind !== 'stream') bad('Stream event target must be a stream');
        const event = streamEvents.normalizeFrame(b.frame);
        if (!event) bad('Invalid stream event');
        b.frame = { type: 'stream-event', ...event };
    }
}
// Verified channel delivery: the frame names its channel, and the room it reaches is that channel's. Asked on the
// write and again right before each delivery: a retry of a failed delivery reuses the stored write, and by then the
// owner may be erased or the channel renamed.
async function checkElementChannel(b) {
    const owner = await ctx.getUserById(b.target.id);
    if (!owner || !owner.username) missing('Channel not found');
    if (String(owner.username).toLowerCase() !== b.frame.channel.username.toLowerCase()) bad('Element state channel is not its target');
}
async function writeEvent(b, req) {
    // A relayed "!sound args" is the same provider message as its archive log line: a claim proof in
    // the arguments would otherwise be stored in the announce's metadata and broadcast to the stream
    // and Global. Decided here, inside the idempotent write, so a retry gets the same answer.
    if (b.frame && b.frame.type === 'channel-sound' && b.frame.relay) {
        const f = b.frame;
        if (gone(f.relay.sourcePlatform, f.relay.username)) return { suppressed: true };
        const sender = relaySender(f.relay.sourcePlatform, f.relay.username);
        const text = [`!${f.command}`, ...(Array.isArray(f.args) ? f.args : [])].join(' ');
        if (await isClaimProof(sender.platform, sender.name, text)) return { suppressed: true };
        return await twins.second({ kind: 'line', streamId: f.streamId, platform: sender.platform, username: f.relay.username, text, from: req.principal.sub, id: b.key }) ? { suppressed: true } : {};
    }
    if (b.frame && b.frame.type === 'element-state') { await checkElementChannel(b); return {}; }
    // The welcome of a relayed name, once: the copy of its line that came second does not welcome it again (relay-twins.js).
    if (b.frame && b.frame.type === 'system' && b.target.kind === 'stream' && /^Welcome .+ from (?:Twitch|Kick|YT)! 👋$/u.test(b.frame.message)
        && await twins.welcomed(b.target.id, b.frame.message, req.principal.sub, b.key)) return { suppressed: true };
    if (!b.frame || b.frame.type !== 'stream-event') return {};
    const streamId = b.target.id;
    const stream = await ctx.ensureStream(streamId);
    if (!stream) missing('Stream not found');
    // The chain key: the one Live put in the frame (validated in normalizeFrame), else Live's projection
    // (streams.broadcast_id) of this part.
    const event = await streamEvents.record(streamId, b.frame, { broadcastId: stream.broadcast_id });
    return { id: event.id, event };
}
async function deliverEvent(chatServer, b, saved) {
    if (saved && saved.suppressed) return;
    const { kind, id } = b.target;
    const f = b.frame;
    if (f.type === 'stream-event') {
        const event = saved && saved.event ? saved.event : { ...f, stream_id: id };
        return chatServer.broadcastToStream(id, { type: 'stream-event', ...event });
    }
    if (f.type === 'alert') return require('./alert-sounds').playAlertSound(chatServer, f.streamerId, f.streamId || null, f.kind);
    // The overlay alert feed: the streamer's own room, with the tipper's text moderated (chat/overlay-alerts.js).
    if (f.type === 'overlay-alert') return require('./overlay-alerts').deliver(chatServer, f, id);
    // The deck's state line: kept for the moments a deck takes to re-join, so it gets it back (element-states.js).
    if (f.type === 'element-state') {
        await checkElementChannel(b);
        require('./element-states').remember(id, f, chatServer._now ? chatServer._now() : Date.now());
        return chatServer.broadcastToChannelRoom(id, null, f);
    }
    if (f.type === 'channel-sound') {
        const stream = await ctx.ensureStream(f.streamId);
        if (!stream) missing('Stream not found');
        if (f.relay && !(await require('./relay-visibility').filter(
            [{ username: f.relay.username, source_platform: f.relay.sourcePlatform }],
            { stream, ownerId: stream.user_id, scoped: true },
        )).length) return;
        const client = { streamId: f.streamId, user: f.userId ? await ctx.getUserById(f.userId) : null, anonId: f.anonId || null };
        return chatServer.triggerChannelSound(null, client, stream, f.command, Array.isArray(f.args) ? f.args : [], f.relay || null);
    }
    if (kind === 'stream') { if (!await ctx.ensureStream(id)) missing('Stream not found'); return chatServer.broadcastToStream(id, f); }
    if (kind === 'channel') return chatServer.broadcastToChannelRoom(id, null, f);
    if (kind === 'owner-streams') {
        for (const stream of await ctx.getLiveStreamsByUserId(id) || []) await chatServer.broadcastToStream(stream.id, f);
        return;
    }
    if (kind === 'global') return chatServer.broadcastGlobal(f);
    return chatServer.broadcastAll(f);
}

async function broadcastDeletes(chatServer, rows) {
    const rooms = new Map();
    for (const row of rows) {
        const streamId = row.stream_id || null;
        const channelUserId = row.channel_user_id || (streamId ? (await ctx.getStreamById(streamId))?.user_id : null) || null;
        const key = `${streamId || ''}|${channelUserId || ''}`;
        if (!rooms.has(key)) rooms.set(key, { streamId, channelUserId, ids: [] });
        rooms.get(key).ids.push(Number(row.id));
    }
    for (const { streamId, channelUserId, ids } of rooms.values()) {
        const frame = { type: 'delete-messages', ids };
        if (streamId || channelUserId) await chatServer.broadcastToChannelRoom(channelUserId, streamId, frame);
        if (streamId) await chatServer.forwardToGlobal(streamId, frame);
        else if (channelUserId) await chatServer.forwardToGlobalByChannel(channelUserId, frame);
        else await chatServer.broadcastGlobal(frame);
    }
}

const MOD_FIELDS = {
    'delete-message': ['id', 'deleted_by'],
    'delete-user-messages': ['user_id', 'stream_id', 'deleted_by'],
    'delete-anon-messages': ['anon_id', 'stream_id', 'deleted_by'],
    'delete-relay-messages': ['username', 'stream_id', 'deleted_by'],
    'delete-by-range': ['stream_id', 'from', 'to', 'deleted_by'],
    'review-pending-ip': ['id', 'status', 'reviewed_by', 'channel_id'],
    'approve-ip-messages': ['channel_id', 'ip', 'reviewed_by'],
    'deny-ip-messages': ['channel_id', 'ip', 'reviewed_by'],
    'relay-hide': ['channel_id', 'platform', 'external_username', 'reason', 'created_by', 'mode'],
    'relay-unhide': ['id', 'channel_id', 'platform', 'external_username'],
    'relay-record': ['platform', 'username'],
    // paid, gift, member_months: what the platform said was paid (openre.chat.message's fields, optional); only their contract
    // shapes are logged, and a line with any other shape is logged without them (database.js logRelayMessage).
    'relay-log': ['platform', 'channel', 'channel_name', 'username', 'message', 'avatar_url', 'sent_at', 'stream_id', 'hidden', 'owns_channel', 'paid', 'gift', 'member_months'],
    'archive-removal-decide': ['id', 'decision', 'decided_by', 'note'],
    'tts-voice-override': ['identity_key', 'params', 'set_by'],
    disconnect: ['user_id', 'ip', 'stream_id'],
    log: ['scope_type', 'scope_id', 'actor_user_id', 'target_user_id', 'action_type', 'details'],
};
function validateModeration(b) {
    const allowed = MOD_FIELDS[b.action];
    if (!allowed) bad('Unknown moderation action');
    fields(b, ['key', 'action', ...allowed]);
    if (['delete-message', 'review-pending-ip', 'relay-unhide'].includes(b.action) && b.id != null && !int(b.id)) bad('Invalid ID');
    for (const name of ['user_id', 'stream_id', 'channel_id', 'reviewed_by', 'actor_user_id', 'target_user_id', 'created_by', 'set_by']) if (b[name] != null && !int(b[name])) bad(`Invalid ${name}`);
    // chat_messages.deleted_by is text: Live sends the moderator's id or username.
    if (b.deleted_by != null && !int(b.deleted_by) && !str(b.deleted_by, 120)) bad('Invalid deleted_by');
    if (b.action === 'relay-hide' && b.reason != null && !str(b.reason, 500)) bad('Invalid reason');
    if ('owns_channel' in b && typeof b.owns_channel !== 'boolean') bad('Invalid owns_channel');
    const deleteSubject = { 'delete-message': () => int(b.id), 'delete-user-messages': () => int(b.user_id), 'delete-anon-messages': () => str(b.anon_id, 80), 'delete-relay-messages': () => str(b.username, 120) }[b.action];
    if (deleteSubject && !deleteSubject()) bad('Missing delete subject');
    if (b.action === 'delete-by-range' && (!str(b.from, 40) || !str(b.to, 40) || !Number.isFinite(Date.parse(b.from)) || !Number.isFinite(Date.parse(b.to)))) bad('Invalid time range');
    if (b.action === 'review-pending-ip' && (!int(b.id) || !['approved', 'denied'].includes(b.status))) bad('Invalid review');
    if (['approve-ip-messages', 'deny-ip-messages'].includes(b.action) && (!int(b.channel_id) || !isIP(b.ip))) bad('Invalid IP review');
    if (b.action.startsWith('relay-') && b.action !== 'relay-unhide' && (!str(b.platform, 80) || !str(b.external_username || b.username, 120))) bad('Invalid relay identity');
    if (b.action === 'relay-hide' && b.mode != null && !['hide', 'ban'].includes(b.mode)) bad('Invalid relay action');
    if (b.action === 'relay-unhide' && !int(b.id) && (!str(b.platform, 80) || !str(b.external_username, 120))) bad('Invalid relay identity');
    if (b.action === 'archive-removal-decide') {
        if (!int(b.id) || !['remove', 'decline'].includes(b.decision)) bad('Invalid removal decision');
        if (b.decided_by != null && !int(b.decided_by) && !str(b.decided_by, 120)) bad('Invalid decided_by');
        if (b.note != null && !str(b.note, 500)) bad('Invalid note');
    }
    // The voice's numbers are clamped by tts-engine (pitch 0-99, speed 80-450 wpm, gap 0-20, rate 0.5-2, semitones -12 to
    // 12); here only their shape (12-02: this refused every pitch and speed above 10, so no admin's voice was ever saved).
    if (b.action === 'tts-voice-override' && (!str(b.identity_key, 120) || (b.params != null && (!obj(b.params) || Object.keys(b.params).some((k) => !['voice', 'pitch', 'speed', 'gap', 'voice_id', 'rate', 'semitones', '_voiceInList'].includes(k)) || !str(b.params.voice, 80) || (b.params.voice_id != null && !str(b.params.voice_id, 80)) || ['pitch', 'speed', 'gap', 'rate', 'semitones'].some((k) => b.params[k] != null && !Number.isFinite(b.params[k])))))) bad('Invalid TTS override');
    if (b.action === 'disconnect' && ((!int(b.user_id) && !isIP(b.ip)) || (b.ip != null && !isIP(b.ip)))) bad('Invalid disconnect target');
    if (b.action === 'log' && (!str(b.action_type, 120) || (b.scope_type != null && !['site', 'channel', 'stream', 'room'].includes(b.scope_type)) || (b.scope_id != null && !(b.scope_type === 'room' ? str(b.scope_id, 120) : int(b.scope_id))) || (b.details != null && (!obj(b.details) || JSON.stringify(b.details).length > 8192)))) bad('Invalid moderation log');
}

async function writeModeration(b, req) {
    if (b.action.startsWith('relay-') && b.platform && gone(b.platform)) return { changes: 0, id: null };
    // An unhide by row id names no platform (and the id wins over one that is sent): the row's own platform is asked.
    if (b.action === 'relay-unhide' && b.id) {
        const row = await db.get('SELECT platform FROM hidden_relay_users WHERE id = ?', [b.id]);
        if (row && gone(row.platform)) return { changes: 0, id: null };
    }
    let rows = [];
    const deletedBy = b.deleted_by == null ? null : String(b.deleted_by);
    if (b.action === 'archive-removal-decide') {
        const out = await require('../archive/removal').createRemovalRequests({ database: db })
            .decide(b.id, b.decision, { by: b.decided_by == null ? null : String(b.decided_by), note: b.note || null });
        if (!out.ok) {
            const err = new Error(out.notFound ? 'Removal request not found' : out.state ? `Request already ${out.state}` : 'Invalid removal decision');
            err.status = out.notFound ? 404 : out.state ? 409 : 400;
            throw err;
        }
        // Archive-only approval: no native chat row is deleted and no native delete broadcast is delivered.
        return { request: { id: out.id, status: out.status, ref: out.ref }, removed: out.removed || null };
    }
    if (b.action.startsWith('delete-')) {
        if (b.action === 'delete-message') rows = await db.all('SELECT id, stream_id, channel_user_id FROM chat_messages WHERE id = ? AND is_deleted = 0', [b.id]);
        else if (b.action === 'delete-user-messages') rows = await db.all(`SELECT id, stream_id, channel_user_id FROM chat_messages WHERE user_id = ? AND is_deleted = 0${b.stream_id ? ' AND stream_id = ?' : ''}`, b.stream_id ? [b.user_id, b.stream_id] : [b.user_id]);
        else if (b.action === 'delete-anon-messages') rows = await db.all(`SELECT id, stream_id, channel_user_id FROM chat_messages WHERE anon_id = ? AND is_deleted = 0${b.stream_id ? ' AND stream_id = ?' : ''}`, b.stream_id ? [b.anon_id, b.stream_id] : [b.anon_id]);
        else if (b.action === 'delete-relay-messages') rows = await db.all(`SELECT id, stream_id, channel_user_id FROM chat_messages WHERE username = ? AND is_deleted = 0${b.stream_id ? ' AND stream_id = ?' : ''}`, b.stream_id ? [b.username, b.stream_id] : [b.username]);
        else if (b.action === 'delete-by-range') {
            const where = b.stream_id ? 'stream_id = ?' : 'is_global = 1';
            rows = await db.all(`SELECT id, stream_id, channel_user_id FROM chat_messages WHERE ${where} AND timestamp >= datetime(?) AND timestamp <= datetime(?) AND is_deleted = 0`, b.stream_id ? [b.stream_id, b.from, b.to] : [b.from, b.to]);
        }
        if (b.action === 'delete-message' && rows.length) await db.deleteChatMessage(b.id, deletedBy);
        if (b.action === 'delete-user-messages') await db.deleteUserChatMessages(b.user_id, { streamId: b.stream_id, deletedBy });
        if (b.action === 'delete-anon-messages') await db.deleteAnonChatMessages(b.anon_id, { streamId: b.stream_id, deletedBy });
        if (b.action === 'delete-relay-messages') await db.deleteRelayUserMessages(b.username, { streamId: b.stream_id, deletedBy });
        if (b.action === 'delete-by-range') await db.deleteChatMessagesByTimeRange(b.stream_id || null, b.from, b.to, deletedBy);
        return { ids: rows.map((r) => Number(r.id)), rows };
    }
    let result;
    if (b.action === 'review-pending-ip') result = await db.reviewPendingIpMessage(b.id, { status: b.status, reviewedBy: b.reviewed_by, channelId: b.channel_id });
    else if (b.action === 'approve-ip-messages') result = await db.approveAllFromIp(b.channel_id, b.ip, b.reviewed_by);
    else if (b.action === 'deny-ip-messages') result = await db.denyAllFromIp(b.channel_id, b.ip, b.reviewed_by);
    else if (b.action === 'relay-hide') result = await db.hideRelayUser({ channelId: b.channel_id, platform: b.platform, externalUsername: b.external_username, action: b.mode || 'hide', reason: b.reason, createdBy: b.created_by });
    else if (b.action === 'relay-unhide') result = b.id ? await db.unhideRelayUser(b.id) : await db.unhideRelayUserByIdentity(b.channel_id, b.platform, b.external_username);
    else if (b.action === 'relay-record') result = await db.recordRelayUser(b.platform, b.username);
    // 12-19: every public relay message is logged where it was sent, hidden or banned senders included (relay_log)
    else if (b.action === 'relay-log') {
        // The other way's log copy came first: this one is left out, and OpenRestream's half is told which row stands, so
        // the platform's deletion takes it out of the log (openre-lines.js).
        const own = await require('./one-chat-out').isOwnCopy({ streamId: b.stream_id, text: b.message, owns: b.owns_channel });
        const first = own ? null : await twins.second({ kind: 'log', streamId: b.stream_id, platform: b.platform, username: b.username, text: b.message, from: req.principal.sub, id: b.key });
        if (own) result = { changes: 0, lastInsertRowid: null };   // our own copy (one chat everywhere): the line is in our log as it was said here
        else if (first) {
            result = { changes: 0, lastInsertRowid: req.principal.sub === 'openre' ? twins.messageOf(first) : null };
            // Live's copy stands but knows nothing of what was paid: the row that stands keeps what OpenRestream says.
            const paid = result.lastInsertRowid && require('openvibe-shared/ov-relay-lines').shape({ paid: b.paid, gift: b.gift, member_months: b.member_months });
            if (paid) await db.run('UPDATE relay_log SET paid = ?::jsonb WHERE id = ? AND paid IS NULL', [JSON.stringify(paid), result.lastInsertRowid]);
        }
        else {
            result = await isClaimProof(b.platform, b.username, b.message, { via: 'log', channel: b.channel, channelName: b.channel_name, stream: b.stream_id, owns: b.owns_channel }) ? { changes: 0 } : await db.logRelayMessage({ platform: b.platform, channel: b.channel, channelName: b.channel_name, username: b.username, message: b.message, avatarUrl: b.avatar_url, sentAt: b.sent_at, viaStreamId: b.stream_id, hidden: b.hidden === true, paid: { paid: b.paid, gift: b.gift, member_months: b.member_months } });
            await twins.saved(req.principal.sub, b.key, result.changes ? result.lastInsertRowid : null);
        }
    }
    else if (b.action === 'tts-voice-override') result = b.params ? await db.setTtsVoiceOverride(b.identity_key, require('./tts-engine').clampVoiceParams(b.params), b.set_by) : await db.deleteTtsVoiceOverride(b.identity_key);
    else if (b.action === 'log') {
        // The Live delete precheck gets only the scope. Chat can still attribute
        // its audit entry from the soft-deleted row without sending the author.
        let target = null;
        if (b.action_type === 'message_delete' && b.target_user_id == null && int(b.details?.message_id)) {
            target = await db.get('SELECT user_id FROM chat_messages WHERE id = ?', [b.details.message_id]);
        }
        result = await db.logModerationAction(target?.user_id == null ? b : { ...b, target_user_id: Number(target.user_id) });
    }
    return { changes: result?.changes || 0, id: result?.lastInsertRowid ? Number(result.lastInsertRowid) : null };
}

async function deliverModeration(chatServer, b, result) {
    if (result.rows) return broadcastDeletes(chatServer, result.rows);
    // A logged relay line (a hidden sender's too) is a person's line in the stream it came through: the help check, as for
    // the bridge's copy of it (deliverMessage), which makes the same message one line. A repeat the log did not keep: nothing.
    if (b.action === 'relay-log' && result.changes && b.stream_id) {
        const hit = await helpNotice.relayed({ platform: b.platform, username: b.username, text: b.message, streamId: b.stream_id },
            chatServer._now ? chatServer._now() : Date.now()).catch(() => null);
        if (hit) await helpNotice.tell(chatServer, hit).catch(() => console.warn('[HelpNotice] not told'));
    }
    // A relayed name banned from a channel (not only hidden) by the streamer or their moderator: ban once (./ban-once.js), not awaited.
    if (b.action === 'relay-hide' && b.mode === 'ban' && result.changes && b.channel_id && b.created_by) {
        require('./ban-once').carry({ act: 'ban', reason: b.reason || '', by: { id: b.created_by }, channelId: b.channel_id,
            target: { platform: b.platform, name: b.external_username }, chatServer });
    }
    if (b.action === 'disconnect') { await ctx.invalidateBans(); return chatServer.disconnectUser({ userId: b.user_id, ip: b.ip, streamId: b.stream_id }); }
    if (['approve-ip-messages', 'deny-ip-messages', 'review-pending-ip'].includes(b.action) && b.channel_id) ctx.invalidateApprovals(b.channel_id);
}

const NAME_FX_RE = /^name-fx-[a-z]{2,24}$/;
const PX_RE = /^px-[a-z]{2,24}$/;
const BADGE_RE = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const HAT_MOTIONS = ['float', 'pulse', 'warp'];
function validateDecor(decor) {
    if (!obj(decor)) bad('Invalid decor');
    fields(decor, ['nameFX', 'particleFX', 'hatFX', 'badgeFX', 'voiceFX']);
    if (decor.nameFX != null) {
        fields(decor.nameFX, ['itemId', 'cssClass']);
        if (!NAME_FX_RE.test(String(decor.nameFX.cssClass || '')) || (decor.nameFX.itemId != null && !str(decor.nameFX.itemId, 80))) bad('Invalid name effect');
    }
    if (decor.particleFX != null) {
        fields(decor.particleFX, ['itemId', 'cssClass', 'chars']);
        if (!PX_RE.test(String(decor.particleFX.cssClass || '')) || !str(decor.particleFX.chars, 16) || (decor.particleFX.itemId != null && !str(decor.particleFX.itemId, 80))) bad('Invalid particle effect');
    }
    if (decor.hatFX != null) {
        fields(decor.hatFX, ['itemId', 'hatChar', 'cssClass', 'animated', 'mediaId']);
        if (!str(decor.hatFX.hatChar, 8) || (decor.hatFX.cssClass != null && !str(decor.hatFX.cssClass, 8))
            || (decor.hatFX.animated != null && !HAT_MOTIONS.includes(decor.hatFX.animated))
            || (decor.hatFX.itemId != null && !str(decor.hatFX.itemId, 80))
            || (decor.hatFX.mediaId != null && !BADGE_RE.test(String(decor.hatFX.mediaId)))) bad('Invalid hat effect');
    }
    if (decor.badgeFX != null) {
        fields(decor.badgeFX, ['mediaId']);
        if (!BADGE_RE.test(String(decor.badgeFX.mediaId || ''))) bad('Invalid badge');
    }
    if (decor.voiceFX != null) {
        fields(decor.voiceFX, ['itemId', 'pitch', 'rate']);
        if (!str(decor.voiceFX.itemId, 80) || !Number.isFinite(decor.voiceFX.pitch) || decor.voiceFX.pitch < 0 || decor.voiceFX.pitch > 2
            || !Number.isFinite(decor.voiceFX.rate) || decor.voiceFX.rate < 0.1 || decor.voiceFX.rate > 3) bad('Invalid voice effect');
    }
}
function validateInvalidate(b) {
    fields(b, ['key', 'user', 'user_data', 'approvals', 'bans', 'channel', 'decor']);
    if (b.user == null && b.approvals == null && b.bans !== true && b.channel == null) bad('No cache hint');
    if (!optionalId(b.user) || !optionalId(b.approvals) || !optionalId(b.channel) || (b.bans != null && typeof b.bans !== 'boolean')) bad('Invalid cache hint');
    if (b.user_data != null) {
        fields(b.user_data, ['id', 'username', 'display_name', 'role', 'avatar_url', 'profile_color']);
        if (!int(b.user) || b.user_data.id !== b.user || !str(b.user_data.username, 120) || (b.user_data.display_name != null && !str(b.user_data.display_name, 120))) bad('Invalid user update');
    }
    if (b.decor != null) {
        if (!int(b.user)) bad('Decor update needs a user');
        validateDecor(b.decor);
    }
}
async function deliverInvalidate(chatServer, b) {
    // A channel's element-state frames name it (its username, its display name): Live changing the channel or its
    // owner ends their replay at once (element-states.js).
    const elementStates = require('./element-states');
    if (b.user) elementStates.forgetChannel(b.user);
    if (b.channel) { try { const ch = await ctx.getChannelById(b.channel); if (ch && ch.user_id) elementStates.forgetChannel(ch.user_id); } catch { /* the window ends them anyway */ } }
    if (b.user_data) await chatServer.sendUserUpdate(b.user, b.user_data);
    else if (b.user && b.decor == null) await chatServer.refreshUserNames(b.user);
    if (b.decor != null) {
        ctx.invalidateDecor(b.user, b.decor);
        await chatServer.broadcastDecorUpdate(b.user, b.decor);
    }
    if (b.channel) await ctx.invalidateChannel(b.channel);
    if (b.approvals) ctx.invalidateApprovals(b.approvals);
    if (b.bans) await ctx.invalidateBans();
}

// Chat's own callers (./openre-lines.js: OpenRestream's lines come as Events, not as requests) take the same validation,
// write and delivery as a service's request. `principal` keeps their idempotency keys apart from every service's.
const FAMILIES = {
    messages: [validateMessage, writeMessage, deliverMessage],
    events: [validateEvent, writeEvent, deliverEvent],
    moderation: [validateModeration, writeModeration, deliverModeration],
};
// `held` (messages only, Chat's own callers only, never a request's body): the line is saved held for that reason and goes
// out as a held line does (./openre-lines.js: a linked writer banned in that stream, ./linked-people.js heldBefore).
async function applyAs(chatServer, principal, family, body, { held = null } = {}) {
    const [validate, write, deliver] = FAMILIES[family];
    const req = { principal: { sub: principal }, ...(family === 'messages' && held ? { held: String(held) } : {}) };
    validate(body);
    const { rows, ...result } = await once(req, family, body, () => write(body, req), (saved) => deliver(chatServer, body, saved));
    return result;
}

function createInternalIngress({ chatServer }) {
    const r = express.Router();
    r.post('/messages', serviceAuth.guard('chat.message.send'), endpoint('messages', validateMessage, writeMessage, (b, result) => deliverMessage(chatServer, b, result)));
    r.post('/events', serviceAuth.guard('chat.event.publish'), eventBody, endpoint('events', validateEvent, writeEvent, (b, saved) => deliverEvent(chatServer, b, saved)));
    r.post('/moderation', serviceAuth.guard('chat.moderation.write'), endpoint('moderation', validateModeration, writeModeration, (b, result) => deliverModeration(chatServer, b, result)));
    r.post('/invalidate', serviceAuth.guard('chat.cache.invalidate'), endpoint('invalidate', validateInvalidate, async () => ({}), (b) => deliverInvalidate(chatServer, b)));
    r.get('/presence', serviceAuth.guard('chat.presence.read'), async (req, res) => {
        res.json(await require('./presence').snapshot(chatServer));
    });
    return r;
}

module.exports = { createInternalIngress, applyAs, EVENTS_BODY_LIMIT };
