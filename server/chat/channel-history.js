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

async function channelStream(channelUserId) {
    if (!channelUserId) return null;
    return (await ctx.getLiveStreamsByUserId(channelUserId))[0] || null;
}

module.exports = { visibleChannelRows, channelStream };
