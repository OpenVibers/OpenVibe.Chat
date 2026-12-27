'use strict';
// Persist only the target identity. Display words come from a fresh authorized read, never a saved snapshot.
// Resolve the target first through the same already-authorized room/Global record.
const path = require('node:path');
const sites = require(path.join(path.dirname(require.resolve('openvibe-shared/package.json')), 'crawl-sites.json'));
const hosts = new Set((sites.sites || []).flatMap(s => { try { return [new URL(s.url).hostname]; } catch { return []; } }));
const shape = /^(chat|stream|timeline|room):([1-9][0-9]{0,15})$/;
const ownUrl = value => {
    if (typeof value !== 'string' || value.length > 1000 || /[\s<>]/.test(value)) return null;
    try {
        const url = new URL(value);
        return url.protocol === 'https:' && !url.username && !url.password && !url.port && hosts.has(url.hostname) ? url.href : null;
    } catch { return null; }
};
function titleOf(value) {
    if (typeof value !== 'string') return null;
    const title = Array.from(value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 140).join('');
    if (!title || !require('./word-filter').check(title).safe || !require('./global-standard').lineOk(title)) return null;
    return title;
}
function requested(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.kind !== 'event' || typeof value.id !== 'string') return null;
    const match = shape.exec(value.id);
    if (!match || !Number.isSafeInteger(Number(match[2]))) return null;
    return { ns: match[1], n: Number(match[2]), id: value.id, title: value.title, url: value.url };
}
function snapshot(id, title, url) {
    const clean = titleOf(title);
    if (!clean) return null;
    const u = ownUrl(url);
    return { kind: 'event', id, title: clean, ...(u ? { url: u } : {}) };
}
function stored(raw) {
    let value = raw;
    if (typeof raw === 'string') { try { value = JSON.parse(raw); } catch { return null; } }
    const r = requested(value);
    return r ? { kind: 'event', id: r.id } : null;
}
function display(raw) {
    const r = requested(raw);
    const fresh = r && snapshot(r.id, r.title, r.url);
    return fresh ? { ref: { kind: 'event', id: fresh.id }, title: fresh.title, ...(fresh.url ? { url: fresh.url } : {}) } : null;
}
function removed(raw) {
    const r = stored(raw);
    return r ? { ref: r, title: 'Removed item' } : null;
}
function project(row) {
    if (!row || typeof row !== 'object') return row;
    if (Object.prototype.hasOwnProperty.call(row, 'reply_ref')) {
        const out = removed(row.reply_ref);
        delete row.reply_ref;
        if (row.reply_to?.ref) delete row.reply_to;
        // A held line (held-lines.js) is kept as deleted, yet its writer and who moderates it still have it, quote and all.
        if (out && (!Number(row.is_deleted) || require('./held-lines').HELD_NOW(row.held))) row.reply_to = out;
    }
    return row;
}
const metaOf = m => { try { return typeof m.metadata === 'string' ? JSON.parse(m.metadata) || {} : m.metadata || {}; } catch { return {}; } };
// The card a reply to a message names is the one its row shows first: its first address preview (link_previews, also one
// that landed after the message), else the card stored when it was sent. public/web/chat.js (markCardReply) and the
// page's data-event-title (server/web/pages.js cardReplyAttrs) take the very same one.
function cardOf(row) {
    if (!row || require('./link-previews').isHidden(row)) return null;
    if (Array.isArray(row.embeds) && row.embeds.length) {
        const e = row.embeds[0];
        return e && e.kind !== 'agent-run' && typeof e.title === 'string' && e.title ? { title: e.title, url: e.url } : null;
    }
    const link = require('./link-cards').parse(row.card);
    return link && link.kind !== 'agent-run' ? { title: link.title, url: link.url || link.href } : null;
}
function knownRow(row) {
    if (!row || row.is_deleted || Number(row.is_filtered) || require('./expiry').expired(row.auto_delete_at)) return null;
    const card = require('../web/event-cards').eventOf(row);
    if (card) return { title: card.title, url: card.url };
    const meta = metaOf(row);
    if (['system','clip','channel-sound','soundboard','donation'].includes(row.message_type)) {
        return { title: typeof meta.title === 'string' && ['clip','soundboard'].includes(row.message_type) ? meta.title : row.message, url: meta.url };
    }
    return cardOf(row);
}
async function resolveChat(value, { streamId = null, channelUserId = null } = {}) {
    const r = requested(value);
    if (!r || r.ns === 'room') return null;
    const db = require('../db/database');
    const history = require('./history-store');
    try {
        if (r.ns === 'chat') {
            // Releases and Global cards use the very same visible row lookup as an ordinary Global reply.
            let row = await history.shownInGlobal(r.n);
            if (!row && (streamId || channelUserId)) {
                const candidate = await db.getChatMessageById(r.n);
                const same = candidate && ((streamId && Number(candidate.stream_id) === Number(streamId))
                    || (!streamId && !candidate.stream_id && channelUserId && Number(candidate.channel_user_id) === Number(channelUserId)));
                if (same && (await require('./relay-visibility').filter([candidate])).length) row = candidate;
            }
            if (row && !Array.isArray(row.embeds)) row = { ...row, embeds: await require('./link-previews').embedsOf('chat', row.id) };
            const target = knownRow(row);
            return target ? snapshot(r.id, target.title, target.url) : null;
        }
        if (r.ns === 'timeline' && !streamId && !channelUserId) {
            const event = await require('./global-timeline').eventById(r.n);
            return event ? snapshot(r.id, event.label, event.href) : null;
        }
        // A timeline fact is only accepted for the socket's already-joined current stream;
        // never treat an arbitrary client-provided ID/title as a known event.
        if (r.ns === 'stream' && streamId) {
            const row = await db.get("SELECT id, subject_id AS stream_id, ts, label, detail, broadcast_id FROM chat_timeline_events WHERE scope = 'stream' AND id = ? AND subject_id = ?", [r.n, Number(streamId)]);
            const event = row && require('./stream-events').publicEvent(row);
            if (!event) return null;
            const title = { device: 'Device changed', orientation: event.orientation === 'portrait' ? 'Portrait orientation' : event.orientation === 'landscape' ? 'Landscape orientation' : 'Orientation changed', source: 'Source changed', reconnect: 'Stream reconnected' }[event.kind];
            return snapshot(r.id, title);
        }
    } catch { /* Missing, withdrawn, or uncertain target: the ordinary message still succeeds. */ }
    return null;
}
async function resolveRoom(value, roomId) {
    const r = requested(value);
    if (!r || r.ns !== 'room') return null;
    try {
        const row = await require('../db/database').get(`SELECT m.id, m.card, m.embeds_hidden, r.link_previews FROM room_messages m JOIN rooms r ON r.id = m.room_id
            WHERE m.id = ? AND m.room_id = ? AND m.is_deleted = 0`, [r.n, roomId]);
        if (!row) return null;
        // A room with previews off shows no preview (rooms.js attach), so its stored card is the one shown.
        const embeds = row.link_previews === false ? [] : await require('./link-previews').embedsOf('room', row.id);
        const card = cardOf({ ...row, embeds });
        return card ? snapshot(r.id, card.title, card.url) : null;
    } catch { return null; }
}
// A numeric reply (reply_to_id) of a channel or stream line names a line of that same room only: the channel when the line
// has one, else its stream. A Global line (neither) had its parent checked against what Global shows when it was said.
function sameChatRoom(parent, line) {
    const channel = Number(line && line.channel_user_id) || 0, stream = Number(line && line.stream_id) || 0;
    if (!channel && !stream) return true;
    if (!parent) return false;
    return channel ? Number(parent.channel_user_id) === channel : Number(parent.stream_id) === stream;
}
// Bound parallel reads per page, and never memoise a quote across distinct requests.
async function hydrateRows(rows, { global = false } = {}) {
    const seen = new Map();
    async function hydrate(row) {
        const identity = stored(row.reply_ref ?? row.reply_to?.ref);
        delete row.reply_ref;
        if (!identity) return;
        delete row.reply_to;
        if (Number(row.is_deleted) && !require('./held-lines').HELD_NOW(row.held)) return;
        const scope = global || Number(row.is_global) === 1 ? {} : { streamId: row.stream_id, channelUserId: row.channel_user_id };
        const key = JSON.stringify([identity.id, row.room_id || null, scope.streamId || null, scope.channelUserId || null]);
        if (!seen.has(key)) seen.set(key, row.room_id && !global
            ? resolveRoom(identity, row.room_id)
            : resolveChat(identity, scope));
        row.reply_to = display(await seen.get(key)) || removed(identity);
    }
    for (let i = 0; i < rows.length; i += 16) await Promise.all(rows.slice(i, i + 16).map(hydrate));
    return rows;
}
module.exports = { hydrateRows, removed, sameChatRoom, cardOf, ownUrl, requested, snapshot, stored, display, project, knownRow, resolveChat, resolveRoom };
