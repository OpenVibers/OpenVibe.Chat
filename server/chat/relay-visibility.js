'use strict';

const db = require('../db/database');
const ctx = require('../live-context');

const platforms = require('./platforms');

const fold = (value) => String(value || '').trim().toLowerCase();
// The platform a line came from (server/chat/platforms.js): Live's own word may be one a newer Live sends that is not
// listed yet; a "[Label] " or "label:" in front of a name counts only when it is a listed spelling.
const platformOf = (value) => platforms.canon(value, { unknown: true });
const taggedOf = (value) => platforms.canon(value);
const idOf = (value) => {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
};
const marks = (ids) => ids.map(() => '?').join(', ');
// A line of the platform whose support was removed has no platform here (platforms.js canon() is ''), so identity() would read
// it as OpenVibe's own and pass every hidden name: it is shown to nobody until the mover takes it (server/db/frozen-rs.js).
const shown = (rows) => rows.filter((r) => !(r && require('../db/frozen-rs').gone(r.source_platform, r.username, r.user_id)));
function identity(row) {
    if (!row) return null;
    let platform = platformOf(row.source_platform);
    let username = String(row.username || '').trim();
    const prefix = /^\[([a-z]+)\]\s*(.+)$/i.exec(username) || /^([a-z]+):(.+)$/i.exec(username);
    if (prefix) {
        const tagged = taggedOf(prefix[1]);
        if (tagged) { platform ||= tagged; username = prefix[2]; }
    }
    return platform ? `${platform}:${fold(username)}` : null;
}

async function scopesFor(rows, identities) {
    const relays = rows.filter((_, i) => identities[i]);
    const streamIds = [...new Set(relays.map((r) => idOf(r.stream_id)).filter(Boolean))];
    const streams = streamIds.length ? new Map((await db.all(
        `SELECT id, user_id, channel_id FROM ctx_streams WHERE id IN (${marks(streamIds)})`, streamIds,
    )).map(s => [idOf(s.id), s])) : new Map();
    const streamOf = (r) => streams.get(idOf(r.stream_id));
    const ownerOf = (r) => idOf(streamOf(r)?.user_id) || idOf(r.channel_user_id);
    const owners = [...new Set(relays.filter(r => !idOf(streamOf(r)?.channel_id)).map(ownerOf).filter(Boolean))];
    const channels = owners.length ? new Map((await db.all(
        `SELECT id, user_id FROM ctx_channels WHERE user_id IN (${marks(owners)})`, owners,
    )).map(c => [idOf(c.user_id), idOf(c.id)])) : new Map();
    return rows.map((r) => {
        const owner = ownerOf(r);
        // Null is truly Global (site policy only); undefined is a scoped line whose policy is unknown.
        return idOf(streamOf(r)?.channel_id) || channels.get(owner) || (idOf(r.stream_id) || owner ? undefined : null);
    });
}

/** Apply the same identity folding and scope rules to a DB snapshot without another await. */
function filterSnapshot(rows, channelId, rules) {
    rows = shown(rows);
    const scope = idOf(channelId) || undefined;
    return filterWithRules(rows, rows.map(identity), rows.map(() => scope), rules);
}

function filterWithRules(rows, identities, scopes, rules) {
    const hidden = new Map();
    for (const row of rules) {
        const channel = idOf(row.channel_id);
        if (!hidden.has(channel)) hidden.set(channel, new Set());
        hidden.get(channel).add(`${platformOf(row.platform)}:${fold(row.external_username)}`);
    }
    return rows.filter((_, i) => {
        const key = identities[i], scope = scopes[i];
        return !key || (scope !== undefined && !hidden.get(null)?.has(key) && !hidden.get(scope)?.has(key));
    });
}

/** Recheck even cached pages. Batch mixed-room lookups; never let an unknown policy expose relay text. */
async function filter(rows, { stream, ownerId, scoped = false } = {}) {
    rows = shown(rows);
    const identities = rows.map(identity);
    if (!identities.some(Boolean)) return rows;
    try {
        let scopes;
        if (scoped) {
            const channel = idOf(stream?.channel_id) || (ownerId && idOf((await ctx.getChannelByUserId(ownerId))?.id));
            if (!channel) return rows.filter((_, i) => !identities[i]);
            scopes = rows.map(() => channel);
        } else scopes = await scopesFor(rows, identities);
        const channelIds = [...new Set(scopes.filter(Boolean))];
        const rules = await db.all(`SELECT channel_id, platform, external_username FROM hidden_relay_users
            WHERE channel_id IS NULL${channelIds.length ? ` OR channel_id IN (${marks(channelIds)})` : ''}`, channelIds);
        return filterWithRules(rows, identities, scopes, rules);
    } catch {
        return rows.filter((_, i) => !identities[i]); // Native chat is unaffected by a relay-policy outage.
    }
}

module.exports = { filter, filterSnapshot, platformOf };
