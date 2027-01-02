'use strict';
/**
 * Global's announcements as cards (12-16, the owner on Global: "make sure that it has the nice customized widgets and
 * other rich html content like seen in openvibe.live chats … its missing a lot of the cooler stuff the original
 * openvibe.live global chat had"). Live posts them as system lines with metadata (server/chat/internal-ingress.js):
 *   live_link  someone went live: their stream's picture, LIVE, Watch
 *   vod_link   a broadcast was saved: its picture and length, Watch
 *   deploy     updates shipped: how many, the first few, and where to read them all
 *   (Rundown)  "📰 Name: “Headline” at https://openvibe.live/rundown/…": the headline and Read
 * A line that is none of these stays a line. Pictures only from the network's own hosts; links only https.
 * 12-16 (the owner, circling the blank rounds beside them: "broke/blank icons … improve global chat further"): a card's row
 * says who it is from, like a person's first line (rowHtml): the kind's own mark where a person's picture sits, its source
 * and the time, then the card. An update's title loses its code and paths ("(/api/thumbnails/…)"), never cut mid-word.
 * The same card is drawn by public/web/chat.js (cardFor) for lines that arrive after the page.
 */

const OWN_HOST = /^https:\/\/([a-z0-9-]+\.)*(openvibe\.[a-z]+|openre\.stream)(\/|$)/i;
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const httpsUrl = (u) => (typeof u === 'string' && /^https:\/\/[^\s"'<>]+$/.test(u) ? u : null);
const ownUrl = (u) => (httpsUrl(u) && OWN_HOST.test(u) ? u : null);
const length = (s) => { s = Math.max(0, Math.round(Number(s) || 0)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`; };
// How long a stream ran, as Live says a recording's length ("15 min", "1h 02m").
const span = (s) => { s = Math.max(0, Math.round(Number(s) || 0)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${Math.max(1, m)} min`; };
const metaOf = (m) => { const v = m && m.metadata; if (!v) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
// 12-16 (the owner: "the live notifications dont work properly it just says 'openvibe.live is live' incorrectly"): the line
// is posted by OpenVibe.Live, so its own name is the poster's, never the streamer's. The streamer is the metadata's name
// (Live sends it since 12-16), else the name the line itself says ("🔴 Alex is live. …", "📼 Alex saved a broadcast: …").
const LIVE_NAME_RE = /^\u{1F534}\s*(.{1,80}?) is live\b/u;
const VOD_NAME_RE = /^\u{1F4FC}\s*(.{1,80}?) saved a broadcast\b/u;
const streamerOf = (m, meta, re) => String((meta && meta.name) || (re.exec(String(m.message || '')) || [])[1] || m.display_name || m.username || 'Someone').trim().slice(0, 80);
// A live card's picture: the stream's first frame, which Live keeps 30 days (/api/thumbnails/first-<id>.jpg). A line saved
// with one of the live frames (each replaced within minutes, so old lines showed an empty box) points at the first frame.
const liveThumb = (u) => { const own = ownUrl(u); if (!own) return null; const m = /^(https:\/\/[^/]+)\/api\/thumbnails\/stream-(\d{1,12})-\d+\.jpg$/.exec(own); return m ? `${m[1]}/api/thumbnails/first-${m[2]}.jpg` : own; };
const RUNDOWN_RE = /^📰\s*([^:]{1,60}):\s*[“"](.{1,200})[”"]\s*at\s*(https:\/\/\S+)\s*$/u;

/** What a Global line is, as a card's data, or null for a plain line. */
const questTitle = (card) => `${card.actor?.name || 'A member'} ${String(card.title || 'finished a quest').toLowerCase()}`.replace(/\s+/g, ' ').trim().slice(0, 160);
function eventOf(m) {
    if (!m || (m.message_type || 'chat') !== 'system') return null;
    const meta = metaOf(m) || {};
    // A quest card's own words are drawn by Shared; a reply quotes it as its row's link says it ("Ann finished 2 quests").
    if (meta.kind === 'quest' && meta.card?.achievements?.length) return { kind: 'quest', card: meta.card, title: questTitle(meta.card), url: httpsUrl(meta.card.url) };
    if (meta.kind === 'live_link' && httpsUrl(meta.url)) {
        const name = streamerOf(m, meta, LIVE_NAME_RE);
        const sub = String(meta.title || m.source_stream_title || '').slice(0, 160);
        // 12-23: a stream that ended is a card of the past (server/chat/live-cards.js): no LIVE, how long it ran, and
        // its button leads to the recording when there is one, else to the channel. public/web/chat.js draws the same.
        const was = m.live_card && m.live_card.live === false ? m.live_card : null;
        if (was) return { kind: 'vod', ended: true, kick: 'Ended', streamState: 'stream ended', checkedAt: Number(was.checked_at) || 0, publicState: was.public_state === true, refresh: was.settled !== true,
            url: httpsUrl(was.url) || meta.url, thumb: ownUrl(was.thumb) || liveThumb(meta.thumb), title: `${name} was live${was.seconds > 0 ? ` · ${span(was.seconds)}` : ''}`, name, replyTitle: `${name} — stream ended`,
            sub: [sub, was.seconds > 0 ? span(was.seconds) : ''].filter(Boolean).join(' · '), badge: was.rec_seconds > 0 ? length(was.rec_seconds) : '', action: httpsUrl(was.url) ? 'Replay' : '' };
        return { kind: 'live', streamState: 'is live', checkedAt: Number(m.live_card?.checked_at) || 0, publicState: m.live_card?.public_state === true, refresh: true,
            url: meta.url, thumb: liveThumb(meta.thumb), title: `${name} is live`, name, replyTitle: `${name} is live`, sub, action: 'Watch' };
    }
    if (meta.kind === 'vod_link' && httpsUrl(meta.url)) {
        const creator = [meta.name, VOD_NAME_RE.exec(String(m.message || ''))?.[1]]
            .find(name => typeof name === 'string' && name.trim())?.trim().slice(0, 80) || null;
        const name = creator || streamerOf(m, null, VOD_NAME_RE);
        return { kind: 'vod', creator, url: meta.url, thumb: ownUrl(meta.thumbnail_url), title: meta.title ? String(meta.title).slice(0, 160) : 'A saved broadcast', sub: `${name} saved a broadcast`, badge: meta.duration ? length(meta.duration) : '', action: 'Watch' };
    }
    // The lines are what people can use now: public-rows.js leaves out the switched-off ones before both renderings.
    if (meta.kind === 'deploy' && Array.isArray(meta.commits)) {
        const subjects = meta.commits.map((c) => String((c && c.subject) || '').replace(/\s*\(#\d+\)\s*$/, '').replace(/\s*\((?=[^)]*[\/<>`{}=_])[^)]*\)/g, '').replace(/\s{2,}/g, ' ').trim()).filter(Boolean);
        // None left: the card's short form, without a list.
        if (!subjects.length) return { kind: 'deploy', url: 'https://openvibe.network/updates', title: 'Updates shipped', action: 'See what shipped' };
        return { kind: 'deploy', url: 'https://openvibe.network/updates', title: `${subjects.length} update${subjects.length === 1 ? '' : 's'} shipped`, items: subjects.slice(0, 3), more: Math.max(0, subjects.length - 3), action: 'See what shipped' };
    }
    const r = RUNDOWN_RE.exec(String(m.message || ''));
    if (r && httpsUrl(r[3])) return { kind: 'rundown', url: r[3], title: r[2], sub: `From ${r[1].trim()}'s stream`, action: 'Read' };
    return null;
}

const ICON = {
    quest: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 3 6 7 1-5 5 1 7-6-3-6 3 1-7-5-5 7-1z"/></svg>',
    live: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3" fill="currentColor" stroke="none"/><path d="M7.8 16.2a6 6 0 0 1 0-8.4M16.2 7.8a6 6 0 0 1 0 8.4M4.9 19.1a10 10 0 0 1 0-14.2M19.1 4.9a10 10 0 0 1 0 14.2"/></svg>',
    vod: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="3"/><path d="m10 9.5 5 2.5-5 2.5z" fill="currentColor" stroke="none"/></svg>',
    deploy: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 15c-1.5 1.3-2 4-2 6 2 0 4.7-.5 6-2"/><path d="M9 15 15 9c2-2 5-4 6-6-2 1-4 4-6 6l-6 6"/><path d="M9 15l-3-3 3-1M9 15l3 3 1-3"/></svg>',
    rundown: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4h11a2 2 0 0 1 2 2v13a1 1 0 0 0 2 0V8"/><path d="M5 4v15a1 1 0 0 0 1 1h14"/><path d="M8 8h6M8 12h6M8 16h4"/></svg>',
};
const KICKER = { live: 'Live now', vod: 'Saved broadcast', deploy: 'Updates', rundown: 'The Rundown' };
// Who a card's row is from, as a person's row names them (the site's brand, or the Rundown's own name).
const FROM = { quest: ['OpenVibe', 'Quest'], live: ['OpenVibe', 'Live'], vod: ['OpenVibe', 'Live'], deploy: ['OpenVibe', 'Updates'], rundown: ['The Rundown', ''] };
const fromHtml = (kind) => { const f = FROM[kind] || ['OpenVibe', '']; return `<span class="oc-ev-from">${esc(f[0])}${f[1] ? `<span class="oc-ev-dot">.</span><span class="oc-ev-tld">${esc(f[1])}</span>` : ''}</span>`; };

/** The card's HTML (a Global line's body). */
function cardHtml(ev) {
    if (ev.kind === 'quest') return `<div data-ov-achievement-card="${esc(JSON.stringify(ev.card))}"><a href="${esc(ev.card.url)}">${esc(ev.card.actor?.name || 'A member')} ${esc(ev.card.title.toLowerCase())}</a></div>`;
    const media = ev.thumb
        ? `<span class="oc-ev-pic"><img src="${esc(ev.thumb)}" alt="" loading="lazy" decoding="async" width="128" height="72">${ev.kind === 'live' ? '<span class="oc-ev-live">LIVE</span>' : ''}${ev.badge ? `<span class="oc-ev-len">${esc(ev.badge)}</span>` : ''}</span>`
        : `<span class="oc-ev-ico" aria-hidden="true">${ICON[ev.kind]}</span>`;
    const list = ev.items ? `<ul class="oc-ev-items">${ev.items.map((s) => `<li>${esc(s)}</li>`).join('')}${ev.more ? `<li class="oc-ev-more">and ${ev.more} more</li>` : ''}</ul>` : '';
    return `<a class="oc-ev oc-ev--${ev.kind}${ev.ended ? ' oc-ev--ended' : ''}${ev.thumb ? '' : ' oc-ev--nopic'}" href="${esc(ev.url)}" target="_blank" rel="noopener">${media}<span class="oc-ev-body">${ev.streamState ? `<span class="oc-ev-title">${esc(ev.name)}</span> <span class="oc-ev-kick oc-ev-stream-state">${esc(ev.streamState)}</span>` : `<span class="oc-ev-kick">${esc(ev.kick || KICKER[ev.kind])}</span><span class="oc-ev-title">${esc(ev.title)}</span>`}${ev.sub ? `<span class="oc-ev-sub">${esc(ev.sub)}</span>` : ''}${list}</span>${ev.action ? `<span class="oc-ev-go">${esc(ev.action)}</span>` : ''}</a>`;
}

/** A Global row for a card: the kind's mark, who it is from and when (time: { iso, text }), then the card. */
function rowHtml(ev, id, time) {
    return `<li class="oc-msg oc-ev-row oc-ev-row--${ev.kind}" data-id="${Number(id) || 0}" data-event-ref="chat:${Number(id) || 0}" data-event-title="${esc(ev.replyTitle || ev.title)}"${ev.streamState ? ` data-live-card-at="${ev.checkedAt || 0}"${ev.publicState ? ' data-live-card-public' : ''}${ev.refresh ? ' data-live-card-refresh' : ''}` : ''} data-event-url="${esc(ev.url)}"><span class="oc-ev-mark" aria-hidden="true">${ICON[ev.kind]}</span>${fromHtml(ev.kind)} <time class="oc-time" datetime="${esc(time.iso)}">${esc(time.text)}</time> ${cardHtml(ev)}</li>`;
}

module.exports = { eventOf, cardHtml, rowHtml, ICON, KICKER, FROM };
