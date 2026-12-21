'use strict';

const db = require('../db/database');
const relay = require('./relay-visibility');

// The scope is service-only and separate from ordinary Chat history. Keep these
// classifications aligned with the stored marker vocabulary used by #988.
const BOT_FLAG_KEYS = [
    'is_ai', 'isAi', 'is_bot', 'isBot', 'is_ai_viewer', 'isAiViewer', 'fromAi', 'from_ai',
    'ai', 'bot', 'is_bot_account', 'isBotAccount', 'is_chatbot', 'isChatbot',
    'assistant', 'is_assistant', 'isAssistant', 'vibe', 'is_vibe', 'isVibe',
];
const BOT_SOURCE_KEYS = ['source_platform', 'sourcePlatform', 'origin', 'kind', 'source'];
const BOT_SOURCES = new Set(['ai', 'bot', 'vibe', 'vibe-voice', 'ambient', 'clone']);
const OPT_OUT_FLAG_KEYS = [
    'opted_out', 'is_opted_out', 'isOptedOut', 'opt_out', 'optOut',
    'ai_opt_out', 'aiOptOut', 'data_processing_opt_out', 'do_not_train', 'ai_training_opt_out',
];
const OPT_OUT_MARKER_KEYS = ['opted_out_at', 'optedOutAt', 'opt_out_at', 'optOutAt'];
const SYSTEM_FLAG_KEYS = ['system', 'is_system', 'isSystem'];
const DELETED_FLAG_KEYS = ['deleted', 'is_deleted', 'isDeleted', 'deleted_flag'];
const DELETED_MARKER_KEYS = ['deleted_at', 'deletedAt', 'deleted_by', 'deletedBy'];
const HIDDEN_FLAG_KEYS = [
    'hidden', 'is_hidden', 'isHidden', 'removed', 'is_removed', 'isRemoved',
    'redacted', 'is_redacted', 'isRedacted', 'moderation_hidden', 'moderationHidden',
    'mod_hidden', 'modHidden', 'hidden_by_moderator', 'suppressed',
];
const HIDDEN_MARKER_KEYS = [
    'hidden_at', 'hiddenAt', 'removed_at', 'removedAt', 'redacted_at', 'redactedAt',
    'redacted_by', 'redactedBy', 'moderation_hidden_at', 'moderationHiddenAt',
];
const FILTERED_FLAG_KEYS = ['is_filtered', 'isFiltered', 'filtered', 'moderated', 'blocked_by_moderation'];
const FILTERED_MARKER_KEYS = ['filtered_at', 'filteredAt', 'moderated_at', 'moderatedAt'];
const EXPIRED_FLAG_KEYS = ['expired', 'is_expired', 'isExpired'];
const EXPIRY_KEYS = ['auto_delete_at', 'autoDeleteAt', 'expires_at', 'expiresAt', 'expire_at', 'expireAt', 'expired_at', 'expiredAt'];
const OWNER_FLAG_KEYS = [
    'is_owner', 'isOwner', 'owner', 'is_streamer', 'isStreamer', 'streamer', 'broadcaster',
    'is_broadcaster', 'isBroadcaster', 'host', 'is_host', 'isHost', 'channel_owner', 'channelOwner',
];
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const flagTrue = (value) => value === true || value === 1 || value === '1'
    || (typeof value === 'string' && value.trim().toLowerCase() === 'true');
const markerPresent = (value) => {
    if (value === undefined || value === null || value === false || value === '') return false;
    return typeof value !== 'string' || value.trim() !== '';
};
function anyFlag(obj, keys) { return keys.some((key) => has(obj, key) && flagTrue(obj[key])); }
function anyMarker(obj, keys) { return keys.some((key) => has(obj, key) && markerPresent(obj[key])); }

function metadataEligible(raw) {
    if (raw === null) return true;
    let meta = raw;
    if (typeof raw === 'string') {
        try { meta = JSON.parse(raw); } catch { return false; }
    }
    if (meta === null) return true;
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false;
    if (BOT_SOURCE_KEYS.some((key) => has(meta, key)
        && typeof meta[key] === 'string' && BOT_SOURCES.has(meta[key].trim().toLowerCase()))) return false;
    const flags = [BOT_FLAG_KEYS, OPT_OUT_FLAG_KEYS, SYSTEM_FLAG_KEYS, DELETED_FLAG_KEYS,
        HIDDEN_FLAG_KEYS, FILTERED_FLAG_KEYS, EXPIRED_FLAG_KEYS, OWNER_FLAG_KEYS];
    const markers = [OPT_OUT_MARKER_KEYS, DELETED_MARKER_KEYS, HIDDEN_MARKER_KEYS,
        FILTERED_MARKER_KEYS, EXPIRY_KEYS];
    return !flags.some((keys) => anyFlag(meta, keys)) && !markers.some((keys) => anyMarker(meta, keys));
}

const nullableText = (value) => value == null ? null : String(value);
const nullableId = (value) => value == null ? null : Number(value);
const nonHuman = (platform) => BOT_SOURCES.has(String(platform ?? '').trim().toLowerCase());

async function messages(streamId, channelUserId, maxRows) {
    // Author preferences are decided here using the current Chat-owned setting,
    // not stored metadata. The WHERE clause excludes that content even before
    // the page limit, without returning either preference values or user lists.
    const rows = await db.all(`SELECT m.id, m.user_id, m.anon_id, m.username, m.message, m.stream_id,
            m.channel_user_id, m.source_platform, m.reply_to_id, m.timestamp, m.metadata, m.auto_delete_at
        FROM chat_messages m
        JOIN ctx_streams s ON s.id = m.stream_id AND s.user_id = m.channel_user_id
        WHERE m.stream_id = ? AND m.channel_user_id = ?
          AND s.is_live = 1 AND s.ended_at IS NULL
          AND m.message_type = 'chat' AND m.is_global = 0 AND m.is_deleted = 0 AND m.is_filtered = 0
          AND (m.user_id IS NULL OR (m.user_id <> s.user_id AND NOT EXISTS (
              SELECT 1 FROM person_chat_memory_settings p WHERE p.user_id = m.user_id
                  AND p.opted_out IS DISTINCT FROM 0)))
          AND (m.auto_delete_at IS NULL OR datetime(m.auto_delete_at) > ov_now())
          AND m.timestamp >= datetime('now', '-60 seconds') AND m.timestamp <= ov_now()
        ORDER BY m.id DESC LIMIT ?`, [streamId, channelUserId, maxRows]);

    const human = rows.filter((row) => !nonHuman(row.source_platform) && metadataEligible(row.metadata));
    const visible = await relay.filter(human);
    return {
        messages: visible.map((row) => ({
            id: Number(row.id), user_id: nullableId(row.user_id), anon_id: nullableText(row.anon_id),
            username: nullableText(row.username), message: String(row.message), message_type: 'chat',
            is_global: 0, stream_id: streamId, channel_user_id: channelUserId,
            source_platform: nullableText(row.source_platform), reply_to_id: nullableId(row.reply_to_id),
            timestamp: String(row.timestamp), metadata: null, is_deleted: 0, is_filtered: 0,
            auto_delete_at: nullableText(row.auto_delete_at),
        })),
        max_id: visible.length ? Number(visible[0].id) : null,
    };
}

module.exports = { messages };
