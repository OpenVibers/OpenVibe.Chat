'use strict';
/**
 * Pieces every working page on openvibe.chat shares (the owner, 2026-10-28: "icon buttons … so much wasted space … the
 * alignment's kind of bad … not a focus on the real content"): one compact page header with its actions as icons, times
 * people read at a glance, and a person's initials when there is no picture.
 *
 *   head({ title, sub, back, actions, avatar })  <header class="oc-page-head">: back icon, avatar, title and one muted line, icon actions
 *   when(ts, now)                          { iso, text }: 14:05 today, Yesterday, Mon this week, Oct 20 this year, else 2025-10-20
 *   initials(name, presence)               a round mark with up to two letters, its colour from the name, and the
 *                                          Network presence dot (Shared's .ovp-dot look) when there is a visible state
 *   hueOf(slug) / serverMark(server)       a server's steady hue, and its rounded-square mark in a list row (the same
 *                                          colour as in the server rail, wherever the server is listed)
 */
const { esc } = require('./layout');
const { ICONS } = require('./icons');
const { SUBJECT_RE } = require('./names');
const OVFiles = require('openvibe-shared/ov-files');
const fileCard = require('../../public/web/file-card');

function head({ title, sub = '', back = null, actions = [], avatar = '', cls = '' }) {
    return `<header class="oc-page-head${cls ? ` ${esc(cls)}` : ''}">
${back ? `<a class="oc-icon-btn oc-back${back.list ? ' oc-back-list' : ''}" href="${esc(back.href)}" aria-label="${esc(back.label)}" title="${esc(back.label)}">${back.list ? ICONS.sidebar : ICONS.back}</a>` : ''}${avatar}<div class="oc-page-id"><h1>${title}</h1>${sub ? `<p class="oc-page-sub">${sub}</p>` : ''}</div>
${actions.length ? `<div class="oc-page-tools">${actions.join('')}</div>` : ''}
</header>`;
}

const DAY = 86_400_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function when(ts, now = Date.now()) {
    const s = String(ts || '');
    const t = Date.parse(s.includes('T') ? s : `${s.replace(' ', 'T')}Z`);
    if (!Number.isFinite(t)) return { iso: '', text: '' };
    const d = new Date(t);
    const startToday = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
    let text;
    if (t >= startToday) text = d.toISOString().slice(11, 16);
    else if (t >= startToday - DAY) text = 'Yesterday';
    else if (t >= startToday - 6 * DAY) text = WEEKDAYS[d.getUTCDay()];
    else if (d.getUTCFullYear() === new Date(now).getUTCFullYear()) text = `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
    else text = d.toISOString().slice(0, 10);
    return { iso: d.toISOString(), text };
}

// ── Presence (network.presence@1) ──
// The same look as openvibe-shared/presence.js .ovp-dot: 11 px (14 px in a page header), bottom-right, a 2.5 px
// ring in the surface behind it; online solid, away a crescent, dnd a bar, live solid red. Offline and invisible
// are the absence of a dot: never a grey one on someone else's picture.
const PRESENCE = {
    online: { label: 'Online', a11y: 'online', color: '#22c55e' },
    away: { label: 'Away', a11y: 'away', color: '#f59e0b' },
    dnd: { label: 'Do not disturb', a11y: 'do not disturb', color: '#ef4444' },
    live: { label: 'Live now', a11y: 'live', color: '#ef4444' },
};
/** The state the dot draws, or null when the person is offline/invisible/unknown. */
function presenceState(presence) {
    if (!presence) return null;
    const state = presence.live ? 'live' : String(presence.state || '');
    return PRESENCE[state] ? state : null;
}
/** The dot itself (aria-hidden; the avatar carries the accessible state). */
function presenceDot(presence) {
    const state = presenceState(presence);
    if (!state) return '';
    return `<span class="oc-pdot" data-state="${state}" style="--ovp:${PRESENCE[state].color}" aria-hidden="true"></span>`;
}
/** A member list's order: online and live first, then away/dnd, then everyone else. */
function presenceOrder(presence) {
    const state = presenceState(presence);
    return state === 'online' || state === 'live' ? 0 : state === 'away' || state === 'dnd' ? 1 : 2;
}
/**
 * A channel link never carries a section: openvibe.live/@name#about is the channel page, and the address a live
 * presence link hands over is /@name (ask 285). A relative /@name stays relative; any other link is untouched.
 */
function channelHref(href) {
    if (typeof href !== 'string') return href;
    let u;
    try { u = new URL(href, 'https://openvibe.live'); } catch { return href; }
    if (u.origin !== 'https://openvibe.live' || !/^\/@[A-Za-z0-9_]{3,24}\/?$/.test(u.pathname)) return href;
    const clean = `/@${u.pathname.slice(2).replace(/\/$/, '')}`;
    return /^https:\/\//i.test(href) ? `https://openvibe.live${clean}` : clean;
}

/** "Online", "Live now" and — when there is one — " · their status line". Nothing for offline. */
function presenceLine(presence, { liveHref = null } = {}) {
    const state = presenceState(presence);
    if (!state) return '';
    const label = esc(PRESENCE[state].label);
    const cleaned = channelHref(liveHref);
    const href = typeof cleaned === 'string' && (/^https:\/\//i.test(cleaned) || /^\/(?!\/)/.test(cleaned)) ? cleaned : null;
    const shown = state === 'live' && href ? `<a href="${esc(href)}">${label}</a>` : label;
    return `${shown}${presence.status_text ? ` · ${esc(String(presence.status_text).slice(0, 80))}` : ''}`;
}

/**
 * initials(name, presence, { avatarUrl, subject }): the person's own picture when it is on openvibe.media; else, with
 * a Network subject, Network's picture by that immutable id (/avatar/u/<subject> keeps the face across a rename and
 * answers a picture or a letter); else the letters. Never a picture guessed from a handle. A picture carries its letters
 * (data-oc-av-letters): one that does not load gives way to them (public/web/chat-shell.js), never a broken face.
 */
function initials(name, presence = null, { large = false, id = '', avatarUrl = '', subject = '' } = {}) {
    const words = String(name || '?').replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/).filter(Boolean);
    const letters = (words.length > 1 ? words[0][0] + words[1][0] : (words[0] || '?').slice(0, 2)).toUpperCase();
    let h = 0;
    for (const ch of String(name || '')) h = (h * 31 + ch.codePointAt(0)) % 360;
    const cls = `oc-av${large ? ' oc-av-lg' : ''}`;
    const idAttr = id ? ` id="${esc(id)}"` : '';
    const state = presenceState(presence);
    let photo = '';
    try { const u = new URL(String(avatarUrl || '')); if (u.protocol === 'https:' && u.hostname.toLowerCase() === 'openvibe.media') photo = `<img src="${esc(u.href)}" alt="" loading="lazy" referrerpolicy="no-referrer" data-oc-av-letters="${esc(letters)}">`; } catch { /* initials are the fallback */ }
    if (!photo && typeof subject === 'string' && SUBJECT_RE.test(subject)) photo = `<img src="https://openvibe.network/avatar/u/${subject}?s=80" alt="" loading="lazy" referrerpolicy="no-referrer" data-oc-av-letters="${esc(letters)}">`;
    const content = photo || esc(letters);
    if (!state) return `<span class="${cls}" style="--av:${h}"${idAttr} aria-hidden="true">${content}</span>`;
    return `<span class="${cls}" style="--av:${h}"${idAttr} role="img" aria-label="${esc(`${String(name || '?')}, ${PRESENCE[state].a11y}`)}">${content}${presenceDot(presence)}</span>`;
}

/** An https address a card may link to; anything else (javascript:, http:, a relative path) is no link. */
function cardHref(value) {
    try {
        const u = new URL(String(value || ''));
        return u.protocol === 'https:' ? u.href : null;
    } catch { return null; }
}
/**
 * A card's picture: only https on openvibe.media, as the resolver also enforces. The picture carries
 * data-oc-card-pic, so the client (public/web/chat.js) can drop this one when it does not load: a card never
 * shows a broken image, and the card itself (its title, its description, its link) stays.
 */
function cardImage(value) {
    try {
        const u = new URL(String(value || ''));
        return u.protocol === 'https:' && !u.port && u.hostname.toLowerCase() === 'openvibe.media' ? u.href : null;
    } catch { return null; }
}
/**
 * A known OpenVibe link's card under its message (server/chat/link-cards.js): the picture when there is one, the
 * title, one line, and the one move as a button. Every string is data: escaped here. Null is no markup.
 */
function linkCard(card) {
    if (!card || typeof card !== 'object') return '';
    const title = typeof card.title === 'string' ? card.title : '';
    if (!title) return '';
    const href = cardHref(card.url);
    const action = card.action && typeof card.action.label === 'string' && card.action.label ? card.action : null;
    const actionHref = action && cardHref(action.href);
    const image = cardImage(card.image);
    const line = typeof card.line === 'string' && card.line ? card.line : '';
    const note = typeof card.note === 'string' && card.note ? card.note : '';
    const head = href
        ? `<a class="oc-card-title" href="${esc(href)}" rel="noopener nofollow" target="_blank">${esc(title)}</a>`
        : `<span class="oc-card-title">${esc(title)}</span>`;
    const pic = image ? `<a class="oc-card-pic" href="${esc(href || image)}" rel="noopener nofollow" target="_blank"><img src="${esc(image)}" alt="" loading="lazy" decoding="async" data-oc-card-pic="1"></a>` : '';
    const go = actionHref ? `<a class="oc-card-go" href="${esc(actionHref)}" rel="noopener nofollow" target="_blank">${esc(action.label)}</a>` : '';
    return `<div class="oc-card" data-kind="${esc(typeof card.kind === 'string' ? card.kind : 'link')}">${pic}<div class="oc-card-body">${head}${line ? `<p class="oc-card-line">${esc(line)}</p>` : ''}${note ? `<p class="oc-card-note">${esc(note)}</p>` : ''}${go}</div></div>`;
}

/**
 * The small × that takes a message's cards back, and the button that puts them back (server/rooms/routes.js).
 * Only the message's author and the room's moderators get them: the page decides who may (server/web/pages.js).
 */
function hideForm(action) {
    if (!action) return '';
    return `<form class="oc-card-hide" method="post" action="${esc(action)}"><input type="hidden" name="hidden" value="1"><button type="submit" class="oc-card-hide-btn" aria-label="Hide the preview" title="Hide the preview">×</button></form>`;
}
function showForm(action) {
    if (!action) return '';
    return `<form class="oc-inline oc-card-show" method="post" action="${esc(action)}"><input type="hidden" name="hidden" value="0"><button type="submit" class="oc-link">Show previews</button></form>`;
}

/** Shared's card as HTML (openvibe-shared/linkcard, 4.321.0+), or null with an older Shared (Chat's own card then). */
let _linkcard;
function linkcardHtml() {
    if (_linkcard === undefined) {
        try { const L = require('openvibe-shared/linkcard'); _linkcard = L && typeof L.html === 'function' ? L.html : null; } catch { _linkcard = null; }
    }
    return _linkcard;
}

/**
 * An address preview under a message (server/chat/link-previews.js): the picture when there is one, the address's
 * title as the link, its description, and "by" and LIVE for OpenVibe's own kinds. Every field is data: escaped here.
 */
function embedCard(e, opts) {
    if (!e || typeof e !== 'object' || typeof e.title !== 'string' || !e.title) return '';
    if (e.kind === 'agent-run') {
        const run = String(e.run_url || ''), events = String(e.events_url || '');
        const trusted = /^https:\/\/openvibe\.network\/api\/frame\/(?:codes-runs|agent-runs\/actor)\/tsk_[0-9A-HJKMNP-TV-Z]{26}(?:~[1-9][0-9]*)?$/;
        const href = /^https:\/\/openvibe\.(?:actor\/tasks|codes\/run\/tasks)\/tsk_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(e.url || '')) ? e.url : null;
        if (!trusted.test(run) || events !== `${run}/events`) return '';
        return `<div class="oc-agent-run" data-ov-run-url="${esc(run)}" data-ov-events-url="${esc(events)}" data-ov-run-title="${esc(e.title)}">${href ? `<a href="${esc(href)}" rel="noopener">${esc(e.title)}</a>` : esc(e.title)}</div>`;
    }
    // An address preview is Shared's card (openvibe-shared 4.321.0 OVLinkCard.html): the same card Live's stream chat
    // and the menu's Chat draw, with the same rules (https, OpenVibe.Media pictures, all text) and the × as a form post.
    const shared = linkcardHtml();
    if (shared) return shared(e, { hideAction: opts && opts.hide ? String(opts.hide) : '', hideLabel: 'Hide the preview' });
    const href = cardHref(e.url);
    const image = cardImage(e.image);
    const kind = ['link', 'video', 'image', 'live', 'picture', 'design', 'post', 'profile', 'game'].includes(e.kind) ? e.kind : 'link';
    const head = href
        ? `<a class="oc-card-title" href="${esc(href)}" rel="noopener nofollow" target="_blank">${esc(e.title)}</a>`
        : `<span class="oc-card-title">${esc(e.title)}</span>`;
    const pic = image ? `<a class="oc-card-pic" href="${esc(href || image)}" rel="noopener nofollow" target="_blank"><img src="${esc(image)}" alt="" loading="lazy" decoding="async" data-oc-card-pic="1"></a>` : '';
    const description = typeof e.description === 'string' && e.description ? `<p class="oc-card-line">${esc(e.description)}</p>` : '';
    const by = typeof e.by === 'string' && e.by ? `<p class="oc-card-line">by ${esc(e.by)}</p>` : '';
    const live = e.live === true ? '<p class="oc-card-note"><span class="oc-badge oc-badge-mod">LIVE</span></p>' : '';
    const hide = opts && opts.hide ? hideForm(opts.hide) : '';
    return `<div class="oc-card" data-kind="${esc(kind)}">${pic}<div class="oc-card-body">${head}${description}${by}${live}</div>${hide}</div>`;
}

/** A message's previews (up to three, in the order the addresses appeared), or its one known-link card when it has none. */
function messageCards(m, opts) {
    if (!m || typeof m !== 'object') return '';
    if (Array.isArray(m.embeds) && m.embeds.length) return m.embeds.slice(0, 3).map((e) => embedCard(e, opts)).filter(Boolean).join('');
    return m.card && m.card.kind === 'agent-run' ? embedCard(m.card) : linkCard(m.card);
}

/**
 * An address a message's file may point at: https on openvibe.media, under /a/ (the bytes Media serves).
 * Anything else — another host, another scheme, another path — is no address at all.
 */
function mediaUrl(value) {
    try {
        const u = new URL(String(value || ''));
        if (u.protocol !== 'https:' || u.port || u.username || u.password) return null;
        if (u.hostname.toLowerCase() !== 'openvibe.media') return null;
        if (!u.pathname.startsWith('/a/')) return null;
        return u.href;
    } catch { return null; }
}

/**
 * One file a message carries (Media's composer attachments): a video plays in the network's player (Media's
 * web copy, its poster, its size), a video whose copy is still being made shows its first frame and a link to
 * the file, a picture shows, a sound gets a bar, a file is a link. Every string is data: escaped here.
 */
function mediaAttachment(a) {
    if (!a || typeof a !== 'object') return '';
    const url = mediaUrl(a.url);
    if (!url) return '';
    const poster = mediaUrl(a.poster);
    const type = String(a.media_type || '');
    const kind = a.kind || (type.startsWith('video/') ? 'video' : type.startsWith('image/') ? 'image' : type.startsWith('audio/') ? 'audio' : 'file');
    const title = esc(a.name || (kind === 'video' ? 'Video' : kind === 'image' ? 'Picture' : kind === 'audio' ? 'Sound' : 'Attached file'));
    const w = Number(a.width) || 0, h = Number(a.height) || 0;
    const size = w > 0 && h > 0 && w <= 10000 && h <= 10000 ? ` width="${Math.round(w)}" height="${Math.round(h)}"` : '';
    if (kind === 'video') {
        const pb = a.playback && a.playback.ready ? mediaUrl(a.playback.url) : null;
        const secs = Number(a.duration_s);
        const length = Number.isFinite(secs) && secs > 0 ? `${Math.floor(secs / 60)}:${String(Math.round(secs % 60)).padStart(2, '0')}` : '';
        if (!pb) {
            return `<a class="oc-attach-item oc-attach-video is-preparing" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${poster ? `<img src="${esc(poster)}" alt="" loading="lazy"${size}>` : ''}<span>Getting the video ready to play here. Open the file</span></a>`;
        }
        return `<figure class="oc-attach-item oc-attach-video"><video data-ov-player controls preload="none" playsinline src="${esc(pb)}"${poster ? ` poster="${esc(poster)}"` : ''}${size} aria-label="${title}"></video>${length ? `<figcaption>${title} · ${length}</figcaption>` : ''}</figure>`;
    }
    if (kind === 'image') return `<a class="oc-attach-item oc-attach-image" href="${esc(url)}" target="_blank" rel="noopener noreferrer"><img src="${esc(poster || url)}" alt="${title}" loading="lazy" width="160"></a>`;
    if (kind === 'audio') return `<figure class="oc-attach-item oc-attach-audio"><audio controls preload="none" src="${esc(url)}" aria-label="${title}"></audio><figcaption>${title}</figcaption></figure>`;
    return `<a class="oc-attach-item oc-attach-file" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${title}</a>`;
}

/** The files a message carries (at most four), or nothing: pictures, videos and sounds in Chat's own player, every
 *  other file as the network's file card (public/web/file-card.js). */
function messageAttachments(m) {
    const list = Array.isArray(m && m.media_attachments) ? m.media_attachments : [];
    if (!list.length) return '';
    const items = list.filter(fileCard.played).map(mediaAttachment).filter(Boolean);
    const files = fileCard.html(list, OVFiles.draw, mediaUrl);
    if (!items.length && !files) return '';
    return `<div class="oc-attach">${items.join('')}${files}</div>`;
}

const hueOf = (slug) => { let h = 0; for (const c of String(slug)) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };
const serverLetters = (name) => String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';
const serverMark = (s) => `<span class="oc-srv-icon oc-srv-icon--row" style="--oc-hue:${hueOf(s.slug)}" aria-hidden="true">${esc(serverLetters(s.name))}</span>`;

module.exports = { head, when, initials, presenceState, presenceDot, presenceOrder, presenceLine, hueOf, serverLetters, serverMark, linkCard, embedCard, messageCards, messageAttachments, mediaAttachment, mediaUrl, hideForm, showForm };
