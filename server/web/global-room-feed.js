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

function renderRows(rows, render, presentation = mark) {
    if (!presentation) return rows.map((m) => render(m)).join('\n');
    const out = [];
    let run = null;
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
        out.push('<li class="oc-global-room" data-room-owner="' + esc(run.owner) + '" data-room-subject="' +
            esc(run.subject) + '" data-room-label="' + esc(run.label) + '">' +
            list(run.messages.slice(0, 2), true) + disclosure + '</li>');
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
    return out.join('\n');
}

module.exports = { mark, filterHtml, renderRows, roomRowAttrs };
