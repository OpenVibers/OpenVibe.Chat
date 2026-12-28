'use strict';

const ctx = require('../live-context');
const blocks = require('./network-blocks');
const standard = require('./global-standard');

// Apply the channel-reader line policy without Global’s duplicate-recording removal.
async function visibleChannelRows(user, rows) {
    const hidden = user ? await blocks.blockedUserIds(user) : new Set();
    const visible = (rows || []).filter((m) => !m.is_deleted && (!m.auto_delete_at
        || Date.parse(m.auto_delete_at) > Date.now()) && !(m.user_id && hidden.has(Number(m.user_id))));
    return standard.filterFeed(visible, { channel: true });
}

// The channel's newest live stream that is listed (live-context isStreamListed, read fresh). The frame joins it for
// anyone who opens the channel, so an unlisted stream is never named, joined or shown live here (Live #1887): the
// frame stays in the channel room as if offline. A failed check counts as unlisted.
async function channelStream(channelUserId) {
    if (!channelUserId) return null;
    for (const row of await ctx.getLiveStreamsByUserId(channelUserId)) {
        if (await ctx.isStreamListed(row.id).catch(() => false)) return row;
    }
    return null;
}

// Who reads every line of a channel's history, its unlisted streams' too (history-store slotLines), as before Live #1887:
// the channel's owner, its moderators and staff who moderate chat. A failed check reads only the listed lines.
async function seesEverySlot(user, channelUserId) {
    if (!user || !user.id || !channelUserId) return false;
    if (Number(user.id) === Number(channelUserId)) return true;
    const permissions = require('../auth/permissions');
    if (permissions.can(user, 'staff.moderation.chat')) return true;
    try {
        const channel = await ctx.getChannelByUserId(channelUserId);
        return !!(channel && await permissions.isChannelMod(user, channel.id));
    } catch { return false; }
}

module.exports = { visibleChannelRows, channelStream, seesEverySlot };
