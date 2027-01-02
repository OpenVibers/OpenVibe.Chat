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

// `extra`: one more choice after the three (server/web/admin-rows.js), for an admin only.
function filterHtml(extra = '') {
    return '<div class="oc-global-filters" id="oc-global-filters" role="group" aria-label="Show in Global chat" hidden>' +
        ['All', 'Global only', 'Rooms'].map((label, i) => '<button type="button" data-room-filter="' +
            ['all', 'global', 'rooms'][i] + '" aria-pressed="' + (i === 0) + '" aria-controls="oc-feed">' +
            '<span class="oc-global-filter-label">' + label + '</span></button>').join('') + extra + '</div>';
}

// A room's keys: its owner and its owner's subject (a run is grouped by either, see canGroupRoomMessages).
const roomKeys = (o) => [o.owner && 'o' + o.owner, o.subject && 's' + o.subject].filter(Boolean);
const isChat = (m) => (m.message_type || 'chat') === 'chat';
const atOf = (s) => { s = String(s || ''); const t = Date.parse(s.includes('T') ? s : s.replace(' ', 'T') + 'Z'); return Number.isFinite(t) ? t : 0; };
const plural = (n) => n + (n === 1 ? ' room' : ' rooms') + ' with AI viewers';

/**
 * Ask 53: when a person last wrote in each room of Global, in ms on this server's clock (0: no person within the quiet
 * while; null: not known, which counts as people present, so nothing folds on a guess). Counted from the stored author
 * (source_platform 'ai' is an AI viewer, anyone else a person), never from the text, over every room's recent lines
 * that Global shows this reader (`read`: history-store roomPeopleSince, which applies Global's rules: deleted, expired,
 * unlisted, hidden relay users, the global standard with each short line's Global context), not only the lines and rooms
 * of this page: a room just off the page whose first AI line arrives after load must be known too. The key '*' set to
 * null says a room missing here is not known (the read failed, or found more lines than it reads). When the shared read
 * found more lines than it reads (one busy room is enough), the page's own rooms it did not reach are read again together,
 * and when that read is cut short too (a second busy room), each one still open alone, so they still fold; only a room
 * whose own read cannot settle it is not known. A line the read could not check
 * (`unsure`) makes its room not known. `rows` are this page's rows, already Global's; `hidden` are the people this
 * reader blocked. Times, not a countdown: a page that has not changed stays the same bytes, so its ETag holds
 * (web.test.js).
 */
async function peopleHeard(rows, { read, hidden = new Set(), now = Date.now(), quietMs, presentation = mark } = {}) {
    const heardAt = new Map();
    if (!presentation) return heardAt;
    const heard = (keys, at) => { if (at > now - quietMs) for (const k of keys) heardAt.set(k, Math.max(heardAt.get(k) || 0, at)); };
    const person = (m) => isChat(m) && !m.is_deleted && !presentation.isMessage(m) && !(m.user_id && hidden.has(Number(m.user_id)));
    const page = [];   // this page's rooms, each by its keys
    for (const m of rows) {
        const o = m && presentation.classifyGlobalRoomOrigin(m);
        if (!o || o.kind !== 'room') continue;
        const keys = roomKeys(o);
        page.push(o);
        for (const k of keys) if (!heardAt.has(k)) heardAt.set(k, 0);
        if (person(m)) heard(keys, Math.min(now, atOf(m.timestamp)));
    }
    const unsure = new Set();
    const take = (found) => {
        for (const m of found.rows) {
            const o = m && person(m) && presentation.classifyGlobalRoomOrigin(m);
            if (o && o.kind === 'room') heard(roomKeys(o), Math.min(now, atOf(m.timestamp)));
        }
        for (const m of found.unsure || []) {
            const o = m && person(m) && presentation.classifyGlobalRoomOrigin(m);
            if (o && o.kind === 'room' && atOf(m.timestamp) > now - quietMs) roomKeys(o).forEach((k) => unsure.add(k));
        }
    };
    // A page room neither read has settled: no person found, and no line it could not check.
    const open = () => page.filter((o) => roomKeys(o).every((k) => !heardAt.get(k) && !unsure.has(k)));
    try {
        const since = new Date(now - quietMs).toISOString().slice(0, 19).replace('T', ' ');
        const found = await read({ since, hidden: [...hidden] });
        take(found);
        if (found.more) {
            heardAt.set('*', null);
            const left = open();
            if (left.length) {
                const mine = await read({ since, hidden: [...hidden], rooms: {
                    owners: left.map((o) => o.owner).filter(Boolean), subjects: left.map((o) => o.subject).filter(Boolean) } });
                take(mine);
                if (mine.more) {
                    // One busy room among them filled that read too: each room still open is read on its own, so one
                    // room's lines never decide another's. Only a room whose own read is cut short is not known.
                    const rest = [...new Map(open().map((o) => [roomKeys(o)[0], o])).values()];
                    const alone = await Promise.all(rest.map((o) => read({ since, hidden: [...hidden], rooms: {
                        owners: o.owner ? [o.owner] : [], subjects: o.subject ? [o.subject] : [] } })));
                    alone.forEach((found) => take(found));
                    const settled = (o) => roomKeys(o).some((k) => heardAt.get(k) || unsure.has(k));
                    rest.forEach((o, i) => { if (alone[i].more && !settled(o)) for (const k of roomKeys(o)) heardAt.set(k, null); });
                }
            }
        }
        for (const k of unsure) heardAt.set(k, null);
    } catch (err) {
        console.warn('[global] AI room fold: people count failed, nothing folds:', err.message);
        for (const k of heardAt.keys()) heardAt.set(k, null);
        heardAt.set('*', null);
    }
    return heardAt;
}

/**
 * The feed's data-ai-heard: "key=ms" for each room a person wrote in within the quiet while, "key=?" when not known, and
 * "*=?" when a room missing from the list is not known either; then a page room known to be quiet is listed too
 * ("key=0"), so the browser does not take it for one it was not told about.
 */
const heardAttr = (heardAt) => {
    const all = heardAt.get('*') === null;
    return [...heardAt].filter(([, at]) => all || at !== 0).map(([k, at]) => k + '=' + (at === null ? '?' : at)).join(' ');
};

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
        const list = (messages, tagged = -1) => '<ol class="oc-global-room-lines">' +
            messages.map((m, i) => render(m, { room: true, tag: i === tagged ? link : '' })).join('\n') + '</ol>';
        // Three lines or more: the newest on the card, named there, the earlier ones folded under one slim line with the
        // faces of up to three who wrote them (the browser paints each face from its line; public/web/global-room-feed.js).
        // In time order on the page; chat.css puts the closed fold under the newest.
        const folds = count > 2;
        const earlier = run.messages.slice(0, -1);
        const writers = new Set(earlier.map((m) => m.user_id ? 'u' + m.user_id : String(m.username || m.anon_id || '').toLowerCase()));
        const disclosure = folds ? '<details class="oc-global-room-disclosure"><summary class="oc-global-room-toggle">' +
            '<span class="oc-global-room-faces" aria-hidden="true">' + '<i class="oc-global-room-face"></i>'.repeat(Math.min(3, writers.size)) +
            '</span><span class="oc-global-room-say"><span class="oc-global-room-n">' + (count - 1) + '</span><span class="oc-global-room-what"> earlier in ' +
            label + '</span></span></summary>' + list(earlier) + '</details>' : '';
        const keys = roomKeys(run);
        const fold = !!quiet && left(keys) === 0 && keys.some((k) => aiRooms.has(k));
        if (fold) { folded.add(run.owner || run.subject); lastFolded = out.length; }
        out.push('<li class="oc-global-room" data-room-owner="' + esc(run.owner) + '" data-room-subject="' +
            esc(run.subject) + '" data-room-label="' + esc(run.label) + '"' + (folds ? ' data-room-fold data-room-depth="' + (count > 3 ? 2 : 1) + '"' : '') +
            (fold ? ' data-ai-folded' : '') + '>' + (folds ? disclosure + list(run.messages.slice(-1), 0) : list(run.messages, 0)) + '</li>');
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
