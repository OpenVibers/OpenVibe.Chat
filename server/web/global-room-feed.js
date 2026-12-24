'use strict';
// This is a presentation of Chat's already-authorized Global rows, not another room/history reader.
let mark = null;
try { mark = require('openvibe-shared/chat-ai-mark'); } catch (err) {
    if (err.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED' && err.code !== 'MODULE_NOT_FOUND') throw err;
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function aiKey(m, presentation) {
    if (!presentation.isMessage(m)) return '';
    return String(m.username || m.anon_id || '').trim().toLowerCase();
}

function roomRowAttrs(m, presentation = mark) {
    const ai = presentation && presentation.isMessage(m);
    const announcement = m.message_type === 'channel-sound' && presentation?.classifyGlobalRoomOrigin(m)?.kind === 'room';
    return (ai ? ' data-ai="1" data-room-ai="' + esc(aiKey(m, presentation)) + '"' : '') +
        (announcement ? ' data-room-announcement' : '');
}

function filterHtml() {
    return '<div class="oc-global-filters" id="oc-global-filters" role="group" aria-label="Show in Global chat" hidden>' +
        ['All', 'Global only', 'Rooms'].map((label, i) => '<button type="button" data-room-filter="' +
            ['all', 'global', 'rooms'][i] + '" aria-pressed="' + (i === 0) + '" aria-controls="oc-feed">' +
            label + '</button>').join('') + '</div>';
}

// A room's keys: its owner and its owner's subject (a run is grouped by either, see canGroupRoomMessages).
const roomKeys = (o) => [o.owner && 'o' + o.owner, o.subject && 's' + o.subject].filter(Boolean);
const isChat = (m) => (m.message_type || 'chat') === 'chat';
const atOf = (s) => { s = String(s || ''); const t = Date.parse(s.includes('T') ? s : s.replace(' ', 'T') + 'Z'); return Number.isFinite(t) ? t : 0; };
const plural = (n) => n + (n === 1 ? ' room' : ' rooms') + ' with AI viewers';

/**
 * Ask 53: when a person last wrote in each room of these Global rows, in ms on this server's clock (0: no person within
 * the quiet while; null: not known, which counts as people present, so nothing folds on a guess). Counted from the stored
 * author (source_platform 'ai' is an AI viewer, anyone else a person), never from the text, over the room's whole recent
 * chat, not only the lines on this page. `hidden` are the people this reader blocked. Times, not a countdown: a page
 * that has not changed stays the same bytes, so its ETag holds (web.test.js).
 */
async function peopleHeard(rows, { db, hidden = new Set(), now = Date.now(), quietMs, presentation = mark } = {}) {
    const heardAt = new Map();
    if (!presentation) return heardAt;
    const owners = new Map(), streams = new Map();
    const heard = (keys, at) => { if (at > now - quietMs) for (const k of keys) heardAt.set(k, Math.max(heardAt.get(k) || 0, at)); };
    for (const m of rows) {
        const o = m && presentation.classifyGlobalRoomOrigin(m);
        if (!o || o.kind !== 'room') continue;
        const keys = roomKeys(o);
        for (const k of keys) if (!heardAt.has(k)) heardAt.set(k, 0);
        if (o.owner) owners.set(Number(o.owner), keys);
        const stream = Number(m.source_stream_id || m.stream_id);
        if (stream) streams.set(stream, keys);
        if (isChat(m) && !presentation.isMessage(m) && !(m.user_id && hidden.has(Number(m.user_id)))) heard(keys, Math.min(now, atOf(m.timestamp)));
    }
    if (!owners.size && !streams.size) return heardAt;
    try {
        const since = new Date(now - quietMs).toISOString().slice(0, 19).replace('T', ' ');
        const found = await db.all(`SELECT channel_user_id, stream_id, MAX(extract(epoch FROM ov_ts(timestamp)) * 1000) AS at
            FROM chat_messages
            WHERE (channel_user_id = ANY(?) OR stream_id = ANY(?)) AND timestamp >= ? AND ov_ts(timestamp) >= ov_ts(?)
              AND is_deleted = 0 AND message_type = 'chat' AND COALESCE(is_global, 0) = 0
              AND COALESCE(source_platform, '') <> 'ai' AND NOT (COALESCE(user_id, 0) = ANY(?))
            GROUP BY channel_user_id, stream_id`,
        [[...owners.keys()], [...streams.keys()], since.slice(0, 10), since, [...hidden].map(Number)]);
        for (const r of found) {
            const keys = owners.get(Number(r.channel_user_id)) || streams.get(Number(r.stream_id));
            if (keys) heard(keys, Math.min(now, Math.round(Number(r.at)) || 0));
        }
    } catch (err) {
        console.warn('[global] AI room fold: people count failed, nothing folds:', err.message);
        for (const k of heardAt.keys()) heardAt.set(k, null);
    }
    return heardAt;
}

/** The feed's data-ai-heard: "key=ms" for each room a person wrote in within the quiet while, "key=?" when not known. */
const heardAttr = (heardAt) => [...heardAt].filter(([, at]) => at !== 0).map(([k, at]) => k + '=' + (at === null ? '?' : at)).join(' ');

/** The one line Global's AI-only rooms fold into; a native disclosure, so it opens without scripts too. */
const foldHtml = (n) => '<li class="oc-global-ai-fold"><details><summary class="oc-global-ai-fold-toggle">' + plural(n) + '</summary></details></li>';

// `quiet`: { heardAt (peopleHeard), now, quietMs }, or null for no fold.
function renderRows(rows, render, presentation = mark, quiet = null) {
    if (!presentation) return rows.map((m) => render(m)).join('\n');
    const out = [];
    let run = null;
    // Which rooms have an AI viewer's line here, and which of them fold: only AI viewers talk there now.
    const aiRooms = new Set();
    for (const m of rows) {
        const o = m && !m.is_deleted && isChat(m) && presentation.isMessage(m) && presentation.classifyGlobalRoomOrigin(m);
        if (o && o.kind === 'room') roomKeys(o).forEach((k) => aiRooms.add(k));
    }
    // How long a room still counts as having people, in ms (0: only AI viewers talk there now).
    const left = (keys) => keys.some((k) => quiet.heardAt.get(k) === null) ? quiet.quietMs
        : Math.max(0, Math.max(0, ...keys.map((k) => quiet.heardAt.get(k) || 0)) + quiet.quietMs - quiet.now);
    const folded = new Set();
    let lastFolded = -1;
    const close = () => {
        if (!run) return;
        const count = run.messages.length;
        const label = esc(run.label) + '’s room';
        const link = run.subject ? '<a class="oc-global-room-link" href="https://openvibe.live/u/' +
            esc(run.subject) + '" target="_blank" rel="noopener">in ' + label + '</a>' : '<span class="oc-global-room-link">in ' + label + '</span>';
        const list = (messages, first = false) => '<ol class="oc-global-room-lines">' +
            messages.map((m, i) => render(m, { room: true, tag: first && i === 0 ? link : '' })).join('\n') + '</ol>';
        const disclosure = count > 2 ? '<details class="oc-global-room-disclosure"><summary class="oc-global-room-toggle">+' +
            (count - 2) + ' more from ' + label + '</summary>' + list(run.messages.slice(2)) + '</details>' : '';
        const keys = roomKeys(run);
        const fold = !!quiet && left(keys) === 0 && keys.some((k) => aiRooms.has(k));
        if (fold) { folded.add(run.owner || run.subject); lastFolded = out.length; }
        out.push('<li class="oc-global-room" data-room-owner="' + esc(run.owner) + '" data-room-subject="' +
            esc(run.subject) + '" data-room-label="' + esc(run.label) + '"' + (fold ? ' data-ai-folded' : '') + '>' + list(run.messages.slice(0, 2), true) + disclosure + '</li>');
        run = null;
    };
    for (const m of rows) {
        if (!m || m.is_deleted) continue;
        const origin = presentation.classifyGlobalRoomOrigin(m);
        if (!origin) { close(); continue; }
        // An authorized played-sound notice is a visible pill and channel chip, not room conversation.
        if (origin.kind === 'global' || m.message_type === 'channel-sound') { close(); out.push(render(m)); continue; }
        if (!presentation.canGroupRoomMessages(run, origin)) { close(); run = { ...origin, messages: [] }; }
        run.owner ||= origin.owner;
        run.subject ||= origin.subject;
        run.label = origin.label;
        run.messages.push(m);
    }
    close();
    if (lastFolded >= 0) out.splice(lastFolded + 1, 0, foldHtml(folded.size));
    return out.join('\n');
}

module.exports = { mark, filterHtml, renderRows, roomRowAttrs, peopleHeard, heardAttr };
