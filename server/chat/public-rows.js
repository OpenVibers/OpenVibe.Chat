'use strict';
/**
 * Public serialization of chat messages for HTTP and public WebSocket delivery.
 *
 * chat_messages.metadata is a general JSON sidecar shared by several writers: display payloads the chat
 * UIs draw (event cards, channel sounds, soundboards, donations/goals, clips, translations, VIP badges)
 * sit beside internal fields (viewer thread ids, Tips interaction ids, tokens, service markers, ...).
 * No HTTP chat route may send the raw column: this module parses it and keeps only an allowlisted,
 * shape-checked subset of the public display fields. Unknown keys, malformed JSON, arrays, scalars and
 * internal values are dropped. A row with no allowlisted public metadata retains a null wire field.
 *
 * publicRows() also strips Chat-internal column helpers (subject_id, edit_history, held) and walks the result
 * recursively, so a decoration added after enrichment/hydration cannot reintroduce raw metadata.
 */

const { publicGuest } = require('./guest-labels');
const { isSwitchedOff } = require('openvibe-shared/shipped');

const MAX_METADATA_TEXT = 2048;

const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

function text(value, max) {
    if (typeof value !== 'string') return undefined;
    return value.length > max ? value.slice(0, max) : value;
}

function httpsUrl(value, max = MAX_METADATA_TEXT) {
    if (typeof value !== 'string' || value.length > max) return undefined;
    const trimmed = value.trim();
    return /^https:\/\/[^\s"'<>]+$/.test(trimmed) ? trimmed : undefined;
}

/** The same public fields for a channel sound: command + parsed modifiers, never raw args or extra keys. */
function publicSound(value) {
    if (!isObject(value)) return null;
    const sound = {};
    const command = text(value.command, 80);
    if (command) sound.command = command;
    for (const key of ['pitch', 'speed', 'pitchShift']) {
        if (!has(value, key)) continue;
        const v = numberValue(value[key]);
        if (v !== undefined) sound[key] = v;
    }
    const emote = text(value.emoteCode, 80);
    if (emote) sound.emoteCode = emote;
    return Object.keys(sound).length ? sound : null;
}

/**
 * A goal media URL that a public card may show: an approved https address, or the site-relative path of a
 * Live-uploaded goal image/video (/data/offline/<safe basename>). Protocol-relative, other relative paths,
 * traversal and non-https schemes are refused so the client draws its safe fallback art instead.
 */
function goalMediaUrl(value, max = 1000) {
    const absolute = httpsUrl(value, max);
    if (absolute) return absolute;
    if (typeof value !== 'string' || value.length > max) return undefined;
    const trimmed = value.trim();
    if (!/^\/data\/offline\/[A-Za-z0-9][A-Za-z0-9._-]{0,160}$/.test(trimmed) || trimmed.includes('..')) return undefined;
    return trimmed;
}

function numberValue(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())) {
        const n = Number(value.trim());
        if (Number.isFinite(n)) return n;
    }
    return undefined;
}

function positiveId(value) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
    if (typeof value === 'string' && /^\d{1,16}$/.test(value.trim())) {
        const n = Number(value.trim());
        if (Number.isSafeInteger(n) && n > 0) return n;
    }
    return undefined;
}

function publicIdToken(value) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
    if (typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value.trim())) return value.trim();
    return undefined;
}

function copyStrings(source, out, keys, maxes) {
    for (const key of keys) {
        if (!has(source, key)) continue;
        const v = text(source[key], maxes[key] || 500);
        if (v !== undefined) out[key] = v;
    }
}

/** Keep only public display metadata from a parsed object (or null when nothing is allowlisted). */
function sanitizePublicMetadataObject(meta) {
    if (!isObject(meta)) return null;
    const out = {};

    // Auto-translation (Live history reads metadata.translation.text/from/to).
    if (isObject(meta.translation)) {
        const tr = {};
        copyStrings(meta.translation, tr, ['from', 'to'], { from: 16, to: 16 });
        const t = text(meta.translation.text, 2000);
        if (t) tr.text = t;
        if (tr.text) out.translation = tr;
    }

    // Creator VIP badge (Live reads metadata.vip_badge.label/name; shape is public badge data).
    if (isObject(meta.vip_badge)) {
        const badge = {};
        copyStrings(meta.vip_badge, badge, ['creator', 'perk', 'name', 'badge', 'label'], { creator: 80, perk: 64, name: 120, badge: 64, label: 80 });
        if (Object.keys(badge).length) out.vip_badge = badge;
    }

    // What the platform says was paid, gifted or a membership's months, in the contract's shapes (openvibe-shared/ov-relay-lines.js).
    Object.assign(out, require('openvibe-shared/ov-relay-lines').shape(meta));

    // Channel sound row (history rebuilds m.sound from metadata.sound; raw args are not kept).
    const sound = publicSound(meta.sound);
    if (sound) out.sound = sound;

    // 101soundboards row (history rebuilds m.soundboard from metadata.soundboard).
    if (isObject(meta.soundboard)) {
        const board = {};
        if (has(meta.soundboard, 'soundId')) {
            const soundId = publicIdToken(meta.soundboard.soundId);
            if (soundId !== undefined) board.soundId = soundId;
        }
        copyStrings(meta.soundboard, board, ['title'], { title: 200 });
        const sourceUrl = httpsUrl(meta.soundboard.sourceUrl, 500);
        if (sourceUrl) board.sourceUrl = sourceUrl;
        for (const key of ['pitch', 'speed', 'pitchShift']) {
            if (!has(meta.soundboard, key)) continue;
            const v = numberValue(meta.soundboard[key]);
            if (v !== undefined) board[key] = v;
        }
        if (Object.keys(board).length) out.soundboard = board;
    }

    // Clip announcement (message_type 'clip' reads its metadata as the clip card).
    if (has(meta, 'clip_id') && meta.clip_id != null) {
        const clipId = publicIdToken(meta.clip_id);
        if (clipId !== undefined) out.clip_id = clipId;
        copyStrings(meta, out, ['title', 'creator'], { title: 200, creator: 120 });
        if (has(meta, 'creator_avatar')) {
            const avatar = httpsUrl(meta.creator_avatar, 500);
            if (avatar) out.creator_avatar = avatar;
            else if (meta.creator_avatar === null) out.creator_avatar = null;
        }
        if (has(meta, 'creator_color')) {
            const color = text(meta.creator_color, 40);
            if (color !== undefined) out.creator_color = color;
        }
        if (has(meta, 'thumbnail_url')) {
            const thumb = httpsUrl(meta.thumbnail_url);
            if (thumb) out.thumbnail_url = thumb;
            else if (meta.thumbnail_url === null) out.thumbnail_url = null;
        }
        if (has(meta, 'duration')) {
            const duration = numberValue(meta.duration);
            if (duration !== undefined) out.duration = duration;
            else if (meta.duration === null) out.duration = null;
        }
        if (typeof meta.auto === 'boolean') out.auto = meta.auto;
    }

    // Structured announcement/card/event metadata (live_link, vod_link, deploy, donation, goal-reached).
    if (meta.kind === 'live_link') {
        out.kind = 'live_link';
        const url = httpsUrl(meta.url);
        if (url) out.url = url;
        copyStrings(meta, out, ['name', 'username', 'title'], { name: 120, username: 120, title: 200 });
        if (typeof meta.streamer_subject === 'string' && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(meta.streamer_subject)) out.streamer_subject = meta.streamer_subject;
        const thumb = httpsUrl(meta.thumb);
        if (thumb) out.thumb = thumb;
    } else if (meta.kind === 'quest') {
        const c = meta.card;
        if (c && /^f:quest:achievement:usr_[0-9A-HJKMNP-TV-Z]{26}~[0-9]{1,10}$/.test(c.id || '') && Array.isArray(c.achievements)) {
            const achievements = c.achievements.slice(0, 100).filter((a) => require('openvibe-contracts').validate('feed.achievement', a).valid);
            if (achievements.length) {
                out.kind = 'quest';
                out.card = { id: c.id, kind: 'quest', site: 'quest', site_name: 'Quest', at: text(c.at, 64),
                    subject: c.id.slice('f:quest:achievement:'.length).split('~')[0],
                    actor: { name: text(c.actor?.name, 80) || 'A member' }, title: text(c.title, 200), text: '',
                    url: 'https://openvibe.quest/achievements/' + encodeURIComponent(c.id.slice('f:quest:achievement:'.length)),
                    media: null, counts: {}, achievements };
            }
        }
    } else if (meta.kind === 'vod_link') {
        out.kind = 'vod_link';
        const url = httpsUrl(meta.url);
        if (url) out.url = url;
        copyStrings(meta, out, ['name', 'title'], { name: 120, title: 200 });
        if (has(meta, 'vod_id')) {
            const vodId = positiveId(meta.vod_id);
            if (vodId !== undefined) out.vod_id = vodId;
        }
        if (has(meta, 'duration')) {
            const duration = numberValue(meta.duration);
            if (duration !== undefined) out.duration = duration;
        }
        if (has(meta, 'resumed')) {
            const resumed = numberValue(meta.resumed);
            if (resumed !== undefined) out.resumed = resumed;
        }
        const thumb = httpsUrl(meta.thumbnail_url);
        if (thumb) out.thumbnail_url = thumb;
    } else if (meta.kind === 'deploy') {
        out.kind = 'deploy';
        if (Array.isArray(meta.commits)) {
            const commits = [];
            let left = false;
            for (const commit of meta.commits.slice(0, 40)) {
                if (!isObject(commit)) continue;
                const c = {};
                const hash = text(commit.hash, 64);
                if (hash && /^[0-9a-f]{40}$/.test(hash)) c.hash = hash;
                copyStrings(commit, c, ['short', 'date', 'subject'], { short: 16, date: 64, subject: 200 });
                // Built but not turned on yet ("(still off)", "behind CHAT_X"): not news for people. Shared's one rule,
                // asked on every read, so stored cards are drawn by it too; the stored row keeps every commit.
                if (c.subject && isSwitchedOff(c.subject)) { left = true; continue; }
                if (Object.keys(c).length) commits.push(c);
            }
            // Every line left out: an empty list, so the card takes its short form (event-cards.js), not the plain line.
            // An empty list stays empty when a route sanitizes the row once more.
            if (commits.length || left || !meta.commits.length) out.commits = commits;
        }
        for (const key of ['deploys']) {
            if (!has(meta, key)) continue;
            const v = numberValue(meta[key]);
            if (v !== undefined) out[key] = v;
        }
        copyStrings(meta, out, ['first_at', 'updated_at'], { first_at: 64, updated_at: 64 });
    } else if (meta.kind === 'donation') {
        out.kind = 'donation';
        if (has(meta, 'amount')) {
            if (meta.amount === null) out.amount = null;
            else {
                const amount = numberValue(meta.amount);
                if (amount !== undefined) out.amount = amount;
            }
        }
        copyStrings(meta, out, ['message', 'username'], { message: 1000, username: 80 });
        if (has(meta, 'user_id')) {
            const uid = positiveId(meta.user_id);
            if (uid !== undefined) out.user_id = uid;
            else if (meta.user_id === null) out.user_id = null;
        }
        if (has(meta, 'avatar_url')) {
            const avatar = httpsUrl(meta.avatar_url, 1000);
            if (avatar) out.avatar_url = avatar;
            else if (meta.avatar_url === null) out.avatar_url = null;
        }
    } else if (meta.kind === 'goal-reached') {
        out.kind = 'goal-reached';
        copyStrings(meta, out, ['title', 'by'], { title: 200, by: 120 });
        if (has(meta, 'target')) {
            const target = numberValue(meta.target);
            if (target !== undefined) out.target = target;
        }
        if (has(meta, 'image')) {
            const image = goalMediaUrl(meta.image, 1000);
            if (image) out.image = image;
            else if (meta.image === null) out.image = null;
        }
        if (has(meta, 'media_type')) {
            const mediaType = text(meta.media_type, 16);
            if (mediaType === 'image' || mediaType === 'video' || meta.media_type === null) out.media_type = mediaType === undefined ? null : mediaType;
        }
    }

    // Rundown announcement metadata { rundown_episode, url }.
    if (has(meta, 'rundown_episode') && meta.rundown_episode != null) {
        if (typeof meta.rundown_episode === 'number' && Number.isFinite(meta.rundown_episode)) out.rundown_episode = meta.rundown_episode;
        else if (typeof meta.rundown_episode === 'string') out.rundown_episode = meta.rundown_episode.slice(0, 64);
        else if (meta.rundown_episode === true) out.rundown_episode = true;
        const url = httpsUrl(meta.url);
        if (url) out.url = url;
    }

    return Object.keys(out).length ? out : null;
}

/** Stored metadata value (JSON text, object or null) → allowlisted public object, or null. */
function sanitizePublicMetadata(raw) {
    if (raw == null) return null;
    let meta = raw;
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) return null;
        try { meta = JSON.parse(trimmed); } catch { return null; }
    }
    return sanitizePublicMetadataObject(meta);
}

/** Stored metadata value → sanitized JSON string for the wire (null when nothing public remains). */
function publicMetadataString(raw) {
    const clean = sanitizePublicMetadata(raw);
    return clean ? JSON.stringify(clean) : null;
}

/**
 * Serialize an ordinary public socket frame without modifying the saved/input message. Live ingress
 * sends metadata objects, while older callers can forward a stored JSON string; keep that wire
 * shape while applying the same allowlist. Other socket protocols keep their own nested envelopes.
 */
function publicFrameJson(frame) {
    // Any other frame that names a guest (a !gotti, …) shows its label too, never its anon id (guest-labels.js).
    if (!isObject(frame) || (frame.type !== 'chat' && !has(frame, 'metadata'))) return JSON.stringify(publicGuest(frame));
    return JSON.stringify(frame, (key, value) => {
        if (key === 'metadata') return typeof value === 'string' ? publicMetadataString(value) : sanitizePublicMetadata(value);
        // Native and relayed channel sounds carry their fields at the top level: project them the same way
        // as history's metadata.sound so raw arguments never reach a live room, Global, or a mirror.
        if (key === 'sound' && isObject(value)) return publicSound(value);
        // A guest's line and a reply to one show its room's guest label, never the anon id (guest-labels.js).
        if ((key === '' || key === 'reply_to') && isObject(value)) return publicGuest(value);
        return value;
    });
}

/** The guest label in place of a row's (and its reply preview's) anon id, while labels are on (guest-labels.js). */
function guestInPlace(row) {
    require('./reply-ref').project(row);
    for (const m of [row, row.reply_to]) {
        if (!isObject(m)) continue;
        const shown = publicGuest(m);
        if (shown === m) continue;
        for (const k of Object.keys(m)) if (!has(shown, k)) delete m[k];
        Object.assign(m, shown);
    }
}

function walkMetadata(value, seen) {
    if (!value || typeof value !== 'object' || seen.has(value)) return value;
    seen.add(value);
    if (Array.isArray(value)) {
        for (const item of value) walkMetadata(item, seen);
        return value;
    }
    if (has(value, 'metadata')) {
        value.metadata = publicMetadataString(value.metadata);
    }
    if (has(value, 'sound') && isObject(value.sound)) {
        const sound = publicSound(value.sound);
        if (sound) value.sound = sound;
        else delete value.sound;
    }
    for (const key of Object.keys(value)) {
        if (key === 'metadata' || key === 'sound') continue;
        walkMetadata(value[key], seen);
    }
    return value;
}

/** Sanitize a message array (or nested object) in place, including late decorations. */
function publicRows(rows) {
    if (Array.isArray(rows)) {
        for (const row of rows) {
            if (!row || typeof row !== 'object') continue;
            guestInPlace(row);
            delete row.subject_id;
            delete row.edit_history;
            delete row.held;
            walkMetadata(row, new WeakSet());
        }
        return rows;
    }
    if (rows && typeof rows === 'object') {
        guestInPlace(rows);
        delete rows.subject_id;
        delete rows.edit_history;
        delete rows.held;
        walkMetadata(rows, new WeakSet());
    }
    return rows;
}

module.exports = { sanitizePublicMetadata, publicMetadataString, publicRows, publicFrameJson };
