'use strict';
/**
 * A channel's own rules for the words of a line in its room: its longest line, links off, GIFs only from the hosts chat
 * trusts. One decision for both paths that put words in a room: a new line (chat-server _chatRulesBlock) and an edit of
 * one (message-edits.js). Who may speak there (sub-only, followers-only, account age, anons) is asked elsewhere; the
 * room's words (Anti-Slur Nudge) are held, not refused (held-lines.js).
 */
const ctx = require('../live-context');

const LINKS_OFF = 'Links are disabled in this channel chat.';
const GIFS_ONLY = 'Only GIFs from Tenor, Giphy and KLIPY are allowed.';
const GIF_BAD = 'Invalid GIF URL.';

/** The channel whose settings govern this stream's room, or null when none is known. A failed read throws. */
async function channelIdOf(streamId) {
    if (!streamId) return null;
    const stream = await ctx.getStreamById(streamId);
    if (!stream) return null;
    const channel = stream.channel_id ? await ctx.getChannelById(stream.channel_id) : await ctx.getChannelByUserId(stream.user_id);
    return channel ? Number(channel.id) : null;
}

/**
 * Why these settings refuse this text, or null. `staff`: may post links where they are off (staff.moderation.bypass).
 * Missing settings are the defaults: 500 characters, links on.
 */
function refusal(settings, text, { staff = false } = {}) {
    const s = settings || {};
    const maxLen = Math.max(50, Number(s.max_message_length || 500));
    if (text.length > maxLen) return `Message too long. Max ${maxLen} characters.`;
    // [gif:url] tags are checked on their own below, not as links.
    if (Number(s.links_allowed ?? 1) === 0 && !staff && /(https?:\/\/|www\.)/i.test(text.replace(/\[gif:https?:\/\/[^\]]+\]/gi, ''))) return LINKS_OFF;
    const gif = text.match(/\[gif:(https?:\/\/[^\]]+)\]/i);
    if (gif) {
        const hosts = ['tenor.com', 'giphy.com', ...require('./gif-links').GIF_HOSTS];
        try {
            if (!hosts.includes(new URL(gif[1]).hostname)) return GIFS_ONLY;
        } catch { return GIF_BAD; }
    }
    return null;
}

module.exports = { channelIdOf, refusal };
