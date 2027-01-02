/**
 * OpenVibe.Chat — Channel moderator & moderation settings API (moved from OpenVibe.Live
 * server/admin/channel-mod-routes.js, plan T3 step 1). Mounted under /api/chat/channels (Live's
 * /api/channels paths, on Chat's origin).
 *
 *   GET    /moderation/mine                                - Channels the user owns/moderates
 *   GET    /:channelId/mods                                - List channel mods
 *   POST   /:channelId/mods                                - Add channel mod (owner or admin)
 *   DELETE /:channelId/mods/:userId                        - Remove channel mod (owner or admin)
 *   GET    /:channelId/moderation                          - Get moderation settings (mod+)
 *   PUT    /:channelId/moderation                          - Update settings (mod+; owner for policy)
 *   GET    /:channelId/moderation/logs                     - Moderation action log (mod+)
 *   GET    /:channelId/moderation/chat-search              - Search channel chat (mod+)
 *   GET    /:channelId/moderation/help-notices             - Open help notices (owner and the room's mods)
 *   POST   /:channelId/moderation/help-notices/:id/done    - Mark one Done for everybody (owner and the room's mods)
 *   POST   /:channelId/moderation/messages/:messageId/delete - Delete a chat message (mod+)
 *
 * Channels, users and moderation policy come through live-context; the moderator and settings rows
 * are Chat's own tables (C-04 done, Chat is their only writer). A settings or moderator change
 * refreshes Chat's policy cache at once (the db helpers call invalidateChannel).
 */
'use strict';

const express = require('express');
const db = require('../db/database');
const ctx = require('../live-context');
const { requireAuth } = require('../auth/auth');
const permissions = require('../auth/permissions');
const { positiveInt, pageInt } = require('./route-params');
const { publicRows } = require('./public-rows');

const router = express.Router();

function parseBoolean(value, fallback) {
    if (value === undefined || value === null) return fallback;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    if (typeof value === 'string') return !['0', 'false', 'off', 'no'].includes(value.toLowerCase());
    return fallback;
}

/** Can this user hand out / take away channel mods? Live's canAssignChannelMods: owner or staff. */
function canAssignMods(user, channel) {
    return permissions.can(user, 'staff.roles.assign') || (!!channel && channel.user_id === user.id);
}

/** Middleware: require channel access (owner, channel mod, or staff). */
async function requireChannelAccess(req, res, next) {
    const channelId = parseInt(req.params.channelId, 10);
    if (!channelId) return res.status(400).json({ error: 'Invalid channel ID' });
    const channel = await ctx.getChannelById(channelId);
    if (!channel) return res.status(404).json({ error: 'Channel not found' });
    if (!await permissions.canModerateChannel(req.user, channelId)) {
        return res.status(403).json({ error: 'Channel moderation access required' });
    }
    req.channel = channel;
    next();
}

// ── My moderation access ─────────────────────────────────────
router.get('/moderation/mine', requireAuth, async (req, res) => {
    try {
        const owned = await ctx.ensureChannelForUser(req.user.id);
        const moderated = await db.getChannelsByModerator(req.user.id) || [];

        const channelMap = new Map();
        if (owned) channelMap.set(owned.id, owned);
        for (const ch of moderated) {
            const id = Number(ch.channel_id ?? ch.id);
            if (!channelMap.has(id)) channelMap.set(id, { id, user_id: ch.owner_user_id ?? ch.user_id, title: ch.title });
        }

        const channels = (await Promise.all([...channelMap.values()].map(async (channel) => ({
            ...channel,
            moderation_settings: await ctx.getChannelModerationSettings(channel.id),
            moderators: await db.getChannelModerators(channel.id),
        }))));

        res.json({ channels });
    } catch (err) {
        console.error('[ChannelMod] Failed to load moderation access:', err.message);
        res.status(500).json({ error: 'Failed to load channel moderation access' });
    }
});

// ── List channel mods ────────────────────────────────────────
router.get('/:channelId/mods', requireAuth, async (req, res) => {
    try {
        const channelId = parseInt(req.params.channelId);
        const channel = await ctx.getChannelById(channelId);
        if (!channel) return res.status(404).json({ error: 'Channel not found' });
        res.json({ moderators: await db.getChannelModerators(channelId), channel_id: channelId });
    } catch (err) {
        res.status(500).json({ error: 'Failed to list channel moderators' });
    }
});

// ── Add channel mod ──────────────────────────────────────────
router.post('/:channelId/mods', requireAuth, async (req, res) => {
    try {
        const channelId = parseInt(req.params.channelId);
        const channel = await ctx.getChannelById(channelId);
        if (!channel) return res.status(404).json({ error: 'Channel not found' });
        if (!canAssignMods(req.user, channel)) {
            return res.status(403).json({ error: 'Only the channel owner or an admin can add moderators' });
        }
        const { username } = req.body;
        if (!username) return res.status(400).json({ error: 'Username is required' });

        const targetUser = await require('./references').one(username);
        if (!targetUser) return res.status(404).json({ error: 'User not found' });
        if (targetUser.id === channel.user_id) {
            return res.status(400).json({ error: 'Channel owner is already a moderator' });
        }

        await db.addChannelModerator(channelId, targetUser.id, req.user.id);
        await db.logModerationAction({
            scope_type: 'channel',
            scope_id: channelId,
            actor_user_id: req.user.id,
            target_user_id: targetUser.id,
            action_type: 'channel_mod_add',
            details: { channel_id: channelId, username: targetUser.username },
        });
        res.json({ message: `${targetUser.username} added as channel moderator`, moderators: await db.getChannelModerators(channelId) });
    } catch (err) {
        res.status(500).json({ error: 'Failed to add channel moderator' });
    }
});

// ── Remove channel mod ───────────────────────────────────────
router.delete('/:channelId/mods/:userId', requireAuth, async (req, res) => {
    try {
        const channelId = parseInt(req.params.channelId);
        const userId = positiveInt(req.params.userId);
        if (userId === null) return res.status(400).json({ error: 'invalid user id' });
        const channel = await ctx.getChannelById(channelId);
        if (!channel) return res.status(404).json({ error: 'Channel not found' });
        if (!canAssignMods(req.user, channel)) {
            return res.status(403).json({ error: 'Only the channel owner or an admin can remove moderators' });
        }
        const target = await ctx.getUserById(userId);
        await db.removeChannelModerator(channelId, userId);
        await db.logModerationAction({
            scope_type: 'channel',
            scope_id: channelId,
            actor_user_id: req.user.id,
            target_user_id: userId,
            action_type: 'channel_mod_remove',
            details: { channel_id: channelId, username: (target && target.username) || String(userId) },
        });
        res.json({ message: 'Channel moderator removed', moderators: await db.getChannelModerators(channelId) });
    } catch (err) {
        res.status(500).json({ error: 'Failed to remove channel moderator' });
    }
});

// ── Get channel moderation settings ──────────────────────────
router.get('/:channelId/moderation', requireAuth, requireChannelAccess, async (req, res) => {
    try {
        res.json({ settings: await ctx.getChannelModerationSettings(req.channel.id) });
    } catch (err) {
        res.status(500).json({ error: 'Failed to get moderation settings' });
    }
});

// ── Update channel moderation settings (Live's parsing, clamps and all) ──
// help_notice_enabled: "Tell me and my moderators here when somebody in the chat may need help." (server/chat/help-notice.js)
// reader_translation: "Translate my chat for each viewer", Live's Go live switch (server/chat/reader-translate.js; off at first).
const OWNER_POLICY_KEYS = ['mods_can_edit_about', 'ip_approval_mode', 'uploads_mods_only', 'allow_anonymous', 'sounds_mods_only', 'automod_enabled', 'help_notice_enabled', 'reader_translation'];
router.put('/:channelId/moderation', requireAuth, requireChannelAccess, async (req, res) => {
    try {
        const isOwnerOrStaff = req.channel.user_id === req.user.id || permissions.isGlobalModOrAbove(req.user);
        if (!isOwnerOrStaff) for (const k of OWNER_POLICY_KEYS) delete req.body[k];
        const settings = await db.upsertChannelModerationSettings(req.channel.id, {
            slow_mode_seconds: (req.body.slow_mode_seconds ?? req.body.slowmode_seconds) !== undefined
                ? Math.max(0, parseInt(req.body.slow_mode_seconds ?? req.body.slowmode_seconds) || 0) : undefined,
            followers_only: req.body.followers_only !== undefined ? parseBoolean(req.body.followers_only, false) : undefined,
            sub_only: req.body.sub_only !== undefined ? parseBoolean(req.body.sub_only, false) : undefined,
            emote_only: req.body.emote_only,
            allow_anonymous: req.body.allow_anonymous !== undefined ? parseBoolean(req.body.allow_anonymous, true) : undefined,
            links_allowed: req.body.links_allowed !== undefined ? parseBoolean(req.body.links_allowed, true) : undefined,
            gifs_enabled: req.body.gifs_enabled !== undefined ? parseBoolean(req.body.gifs_enabled, true) : undefined,
            aggressive_filter: req.body.aggressive_filter !== undefined ? parseBoolean(req.body.aggressive_filter, false) : undefined,
            account_age_gate_hours: req.body.account_age_gate_hours !== undefined ? Math.max(0, parseInt(req.body.account_age_gate_hours) || 0) : undefined,
            caps_percentage_limit: req.body.caps_percentage_limit !== undefined ? Math.min(100, Math.max(0, parseInt(req.body.caps_percentage_limit) || 70)) : undefined,
            max_message_length: req.body.max_message_length !== undefined
                ? Math.min(permissions.isAdmin(req.user) ? 6000 : 4000, Math.max(1, parseInt(req.body.max_message_length) || 500)) : undefined,
            tts_max_length: req.body.tts_max_length !== undefined ? Math.min(1200, Math.max(10, parseInt(req.body.tts_max_length) || 1000)) : undefined,
            automod_enabled: req.body.automod_enabled !== undefined ? parseBoolean(req.body.automod_enabled, true) : undefined,
            help_notice_enabled: req.body.help_notice_enabled !== undefined ? parseBoolean(req.body.help_notice_enabled, true) : undefined,
            reader_translation: req.body.reader_translation !== undefined ? parseBoolean(req.body.reader_translation, false) : undefined,
            slur_filter_enabled: req.body.slur_filter_enabled !== undefined ? parseBoolean(req.body.slur_filter_enabled, false) : undefined,
            slur_filter_use_builtin: req.body.slur_filter_use_builtin !== undefined ? parseBoolean(req.body.slur_filter_use_builtin, true) : undefined,
            slur_filter_terms: req.body.slur_filter_terms !== undefined ? String(req.body.slur_filter_terms || '').slice(0, 4000) : undefined,
            slur_filter_regexes: req.body.slur_filter_regexes !== undefined ? String(req.body.slur_filter_regexes || '').slice(0, 8000) : undefined,
            slur_filter_nudge_message: req.body.slur_filter_nudge_message !== undefined ? String(req.body.slur_filter_nudge_message || '').slice(0, 800) : undefined,
            slur_filter_disabled_categories: req.body.slur_filter_disabled_categories !== undefined
                ? (() => {
                    const VALID_CATS = new Set(['n_word', 'antisemitic', 'homophobic', 'racial']);
                    let val = req.body.slur_filter_disabled_categories;
                    if (typeof val === 'string') { try { val = JSON.parse(val); } catch { val = []; } }
                    if (!Array.isArray(val)) return '[]';
                    return JSON.stringify(val.filter((k) => typeof k === 'string' && VALID_CATS.has(k)));
                })() : undefined,
            ip_approval_mode: req.body.ip_approval_mode !== undefined ? parseBoolean(req.body.ip_approval_mode, false) : undefined,
            soundboard_enabled: req.body.soundboard_enabled !== undefined ? parseBoolean(req.body.soundboard_enabled, true) : undefined,
            soundboard_allow_pitch: req.body.soundboard_allow_pitch !== undefined ? parseBoolean(req.body.soundboard_allow_pitch, true) : undefined,
            soundboard_allow_speed: req.body.soundboard_allow_speed !== undefined ? parseBoolean(req.body.soundboard_allow_speed, true) : undefined,
            soundboard_banned_ids: req.body.soundboard_banned_ids !== undefined
                ? (() => {
                    const raw = String(req.body.soundboard_banned_ids || '');
                    const ids = raw.split(/[\s,\n\r]+/).map((s) => {
                        const m = s.trim().match(/101soundboards\.com\/sounds\/(\d+)/i);
                        if (m) return m[1];
                        if (/^\d{2,}$/.test(s.trim())) return s.trim();
                        return null;
                    }).filter(Boolean);
                    return [...new Set(ids)].slice(0, 200).join(',');
                })() : undefined,
            viewer_auto_delete_enabled: req.body.viewer_auto_delete_enabled !== undefined ? parseBoolean(req.body.viewer_auto_delete_enabled, true) : undefined,
            viewer_delete_all_enabled: req.body.viewer_delete_all_enabled !== undefined ? parseBoolean(req.body.viewer_delete_all_enabled, true) : undefined,
            custom_emotes_enabled: req.body.custom_emotes_enabled !== undefined ? parseBoolean(req.body.custom_emotes_enabled, true) : undefined,
            custom_sounds_enabled: req.body.custom_sounds_enabled !== undefined ? parseBoolean(req.body.custom_sounds_enabled, true) : undefined,
            uploads_mods_only: req.body.uploads_mods_only !== undefined ? parseBoolean(req.body.uploads_mods_only, false) : undefined,
            mods_can_edit_about: req.body.mods_can_edit_about !== undefined ? parseBoolean(req.body.mods_can_edit_about, false) : undefined,
            max_sound_seconds: req.body.max_sound_seconds !== undefined ? Math.min(30, Math.max(1, parseInt(req.body.max_sound_seconds) || 10)) : undefined,
            emote_scale: req.body.emote_scale !== undefined ? Math.min(300, Math.max(50, parseInt(req.body.emote_scale) || 100)) : undefined,
            emote_size_min: req.body.emote_size_min !== undefined ? Math.min(200, Math.max(25, parseInt(req.body.emote_size_min) || 50)) : undefined,
            emote_size_max: req.body.emote_size_max !== undefined ? Math.min(400, Math.max(50, parseInt(req.body.emote_size_max) || 200)) : undefined,
            sounds_mods_only: req.body.sounds_mods_only !== undefined ? (req.body.sounds_mods_only ? 1 : 0) : undefined,
            sound_min_speed: req.body.sound_min_speed !== undefined ? Math.min(1, Math.max(0.1, parseFloat(req.body.sound_min_speed) || 0.5)) : undefined,
            sound_max_speed: req.body.sound_max_speed !== undefined ? Math.min(5, Math.max(1, parseFloat(req.body.sound_max_speed) || 3.0)) : undefined,
            sound_min_pitch_cents: req.body.sound_min_pitch_cents !== undefined ? Math.min(0, Math.max(-2400, parseInt(req.body.sound_min_pitch_cents) || -1200)) : undefined,
            sound_max_pitch_cents: req.body.sound_max_pitch_cents !== undefined ? Math.max(0, Math.min(2400, parseInt(req.body.sound_max_pitch_cents) || 1200)) : undefined,
        });

        await db.logModerationAction({
            scope_type: 'channel',
            scope_id: req.channel.id,
            actor_user_id: req.user.id,
            action_type: 'channel_settings_update',
            details: settings.value,
        });
        res.json({ settings: settings.value });
    } catch (err) {
        console.error('[ChannelMod] Failed to update moderation settings:', err.message);
        res.status(500).json({ error: 'Failed to update moderation settings' });
    }
});

// ── Somebody in the chat may need help (server/chat/help-notice.js): the owner's and the moderators' dashboards read the
// room's open notices, and either marks one Done for everybody ──
router.get('/:channelId/moderation/help-notices', requireAuth, requireChannelAccess, async (req, res) => {
    const helpNotice = require('./help-notice');
    res.set('Cache-Control', 'private, no-store');
    try {
        if (!await helpNotice.mayAct(req.user, req.channel, req.tokenScopes)) return res.status(403).json({ error: 'Only the room\'s owner and moderators read these' });
        res.json({ notices: await helpNotice.recent(req.channel.user_id, require('./chat-server')._now()) });
    } catch {
        res.status(500).json({ error: 'Could not read the notices' });
    }
});
router.post('/:channelId/moderation/help-notices/:noticeId/done', requireAuth, requireChannelAccess, async (req, res) => {
    const helpNotice = require('./help-notice');
    res.set('Cache-Control', 'private, no-store');
    try {
        if (!await helpNotice.mayAct(req.user, req.channel, req.tokenScopes)) return res.status(403).json({ error: 'Only the room\'s owner and moderators close these' });
        const chatServer = require('./chat-server');
        const notice = await helpNotice.done(chatServer, req.channel, req.params.noticeId, req.user, chatServer._now());
        if (!notice) return res.status(404).json({ error: 'No such notice here' });
        res.json({ notice });
    } catch {
        res.status(500).json({ error: 'Could not mark it done' });
    }
});

// ── View moderation action log ───────────────────────────────
router.get('/:channelId/moderation/logs', requireAuth, requireChannelAccess, async (req, res) => {
    try {
        const limit = pageInt(req.query.limit, 50, 200);
        const offset = pageInt(req.query.offset, 0);
        res.json({ actions: await db.getModerationActions({ scopeType: 'channel', scopeId: req.channel.id, limit, offset }) });
    } catch (err) {
        res.status(500).json({ error: 'Failed to load channel moderation log' });
    }
});

// ── Search channel chat messages ─────────────────────────────
router.get('/:channelId/moderation/chat-search', requireAuth, requireChannelAccess, async (req, res) => {
    try {
        const limit = pageInt(req.query.limit, 50, 200);
        const offset = pageInt(req.query.offset, 0);
        const q = (req.query.q || '').trim();
        const userId = req.query.user_id ? parseInt(req.query.user_id, 10) : null;
        const result = await db.searchChannelChatMessages(req.channel, { query: q, userId, limit, offset });
        publicRows(result.messages);
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: 'Failed to search channel chat' });
    }
});

// ── Delete a channel chat message ────────────────────────────
router.post('/:channelId/moderation/messages/:messageId/delete', requireAuth, requireChannelAccess, async (req, res) => {
    try {
        const messageId = positiveInt(req.params.messageId);
        if (messageId === null) return res.status(400).json({ error: 'invalid message id' });
        const message = await db.getChatMessageById(messageId);
        if (!message) return res.status(404).json({ error: 'Message not found' });

        if (!permissions.isGlobalModOrAbove(req.user)) {
            let inScope = false;
            if (message.stream_id) {
                const stream = await ctx.getStreamById(message.stream_id);
                inScope = !!(stream && (stream.channel_id === req.channel.id || (!stream.channel_id && stream.user_id === req.channel.user_id)));
            } else if (message.channel_user_id) {
                inScope = message.channel_user_id === req.channel.user_id;
            }
            if (!inScope) return res.status(403).json({ error: 'Message is outside this channel scope' });
        }

        // Already gone (a double click, another moderator first, its expiry): the same answer, but no second
        // broadcast and no second log line naming this moderator as the one who deleted it. The delete and its
        // log line commit together: a log write that fails undoes the delete, so the moderator's retry deletes
        // it and logs it, instead of finding it gone and leaving the staff log without it.
        const deleted = await db.tx(async () => {
            const res = await db.deleteChatMessage(messageId, req.user.id);
            if (res.changes) {
                await db.logModerationAction({
                    scope_type: 'channel',
                    scope_id: req.channel.id,
                    actor_user_id: req.user.id,
                    target_user_id: message.user_id,
                    action_type: 'channel_message_delete',
                    details: { message_id: messageId, stream_id: message.stream_id },
                });
            }
            return res;
        });
        if (!deleted.changes) return res.json({ message: 'Message deleted', ids: [messageId] });

        require('./history-store').invalidate();   // the first-paint memo (12-13)
        const delPayload = { type: 'delete-messages', ids: [messageId] };
        const chanUid = message.channel_user_id || (message.stream_id ? (await ctx.getStreamById(message.stream_id) || {}).user_id || null : null);
        try {
            const chatServer = require('./chat-server');
            if (chanUid || message.stream_id) await chatServer.broadcastToChannelRoom(chanUid, message.stream_id || null, delPayload);
            if (message.stream_id) await chatServer.forwardToGlobal(message.stream_id, delPayload);
            else if (chanUid) await chatServer.forwardToGlobalByChannel(chanUid, delPayload);
            else await chatServer.broadcastGlobal(delPayload);
        } catch { /* chat server may not be initialized */ }

        res.json({ message: 'Message deleted', ids: [messageId] });
    } catch (err) {
        res.status(500).json({ error: 'Failed to delete message' });
    }
});

module.exports = router;
