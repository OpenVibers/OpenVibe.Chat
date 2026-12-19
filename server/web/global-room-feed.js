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

function preview(m) {
    // A collapsed card must not show the body of AI or reveal text behind the row's spoiler control.
    if ((m.message_type || 'chat') !== 'chat') return '';
    return String(m.message || '').replace(/\|\|([\s\S]+?)\|\|/g, (whole, inner) => inner.trim() ? ' [spoiler] ' : whole);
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
    if (!presentation) return rows.map(render).join('\n');
    const out = [];
    let run = null;
    const close = () => {
        if (!run) return;
        const p = presentation.collapsedRoomPreview(run.messages.map((m) => ({
            is_ai: presentation.isMessage(m), message: preview(m),
        })));
        const viewers = new Set(run.messages.map((m) => aiKey(m, presentation)).filter(Boolean)).size;
        const link = run.subject ? '<a class="oc-global-room-link" href="https://openvibe.live/u/' +
            esc(run.subject) + '" target="_blank" rel="noopener">Go to room</a>' : '';
        out.push('<li class="oc-global-room" data-room-owner="' + esc(run.owner) + '" data-room-subject="' +
            esc(run.subject) + '"><details><summary><b class="oc-global-room-title">' +
            esc(run.label) + '’s room</b><span class="oc-global-room-count">' + run.messages.length +
            ' new · ' + viewers + ' AI viewer' + (viewers === 1 ? '' : 's') +
            '</span><span class="oc-global-room-preview"' + (p ? '' : ' hidden') + '>' + esc(p) +
            '</span></summary><ol class="oc-global-room-lines">' + run.messages.map(render).join('\n') +
            '</ol></details>' + link + '</li>');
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
