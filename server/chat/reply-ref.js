'use strict';
// A display snapshot, not a new permission or a new way to fetch a message.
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
    return r ? snapshot(r.id, r.title, r.url) : null;
}
function display(raw) {
    const r = stored(raw);
    return r ? { ref: { kind: 'event', id: r.id }, title: r.title, ...(r.url ? { url: r.url } : {}) } : null;
}
function project(row) {
    if (!row || typeof row !== 'object') return row;
    if (Object.prototype.hasOwnProperty.call(row, 'reply_ref')) {
        const out = display(row.reply_ref);
        delete row.reply_ref;
        // A held line (held-lines.js) is kept as deleted, yet its writer and who moderates it still have it, quote and all.
        if (out && (!Number(row.is_deleted) || require('./held-lines').HELD_NOW(row.held))) row.reply_to = out;
    }
    return row;
}
const metaOf = m => { try { return typeof m.metadata === 'string' ? JSON.parse(m.metadata) || {} : m.metadata || {}; } catch { return {}; } };
function knownRow(row) {
    if (!row || row.is_deleted || Number(row.is_filtered) || require('./expiry').expired(row.auto_delete_at)) return null;
    const card = require('../web/event-cards').eventOf(row);
    if (card) return { title: card.title, url: card.url };
    const meta = metaOf(row);
    if (['system','clip','channel-sound','soundboard','donation'].includes(row.message_type)) {
        return { title: typeof meta.title === 'string' && ['clip','soundboard'].includes(row.message_type) ? meta.title : row.message, url: meta.url };
    }
    const link = !row.embeds_hidden && require('./link-cards').parse(row.card);
    return link ? { title: link.title, url: link.url || link.href } : null;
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
            if (!row || !require('./stream-events').publicEvent(row)) return null;
            return snapshot(r.id, r.title, r.url);
        }
    } catch { /* Missing, withdrawn, or uncertain target: the ordinary message still succeeds. */ }
    return null;
}
async function resolveRoom(value, roomId) {
    const r = requested(value);
    if (!r || r.ns !== 'room') return null;
    try {
        const row = await require('../db/database').get('SELECT id, card, embeds_hidden, is_deleted FROM room_messages WHERE id = ? AND room_id = ? AND is_deleted = 0', [r.n, roomId]);
        const card = row && !row.embeds_hidden && require('./link-cards').parse(row.card);
        return card ? snapshot(r.id, card.title, card.url || card.href) : null;
    } catch { return null; }
}
module.exports = { ownUrl, requested, snapshot, stored, display, project, knownRow, resolveChat, resolveRoom };
