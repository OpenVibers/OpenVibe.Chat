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
 * The same card is drawn by public/web/chat.js (cardFor) for lines that arrive after the page.
 */

const OWN_HOST = /^https:\/\/([a-z0-9-]+\.)*(openvibe\.[a-z]+|openre\.stream)(\/|$)/i;
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const httpsUrl = (u) => (typeof u === 'string' && /^https:\/\/[^\s"'<>]+$/.test(u) ? u : null);
const ownUrl = (u) => (httpsUrl(u) && OWN_HOST.test(u) ? u : null);
const length = (s) => { s = Math.max(0, Math.round(Number(s) || 0)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`; };
const metaOf = (m) => { const v = m && m.metadata; if (!v) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
const RUNDOWN_RE = /^📰\s*([^:]{1,60}):\s*[“"](.{1,200})[”"]\s*at\s*(https:\/\/\S+)\s*$/u;

/** What a Global line is, as a card's data, or null for a plain line. */
function eventOf(m) {
    if (!m || (m.message_type || 'chat') !== 'system') return null;
    const meta = metaOf(m) || {};
    const name = m.display_name || m.username || 'Someone';
    if (meta.kind === 'live_link' && httpsUrl(meta.url)) {
        return { kind: 'live', url: meta.url, thumb: ownUrl(meta.thumb), title: `${name} is live`, sub: m.source_stream_title || '', action: 'Watch' };
    }
    if (meta.kind === 'vod_link' && httpsUrl(meta.url)) {
        return { kind: 'vod', url: meta.url, thumb: ownUrl(meta.thumbnail_url), title: meta.title ? String(meta.title).slice(0, 160) : 'A saved broadcast', sub: `${name} saved a broadcast`, badge: meta.duration ? length(meta.duration) : '', action: 'Watch' };
    }
    if (meta.kind === 'deploy' && Array.isArray(meta.commits) && meta.commits.length) {
        const subjects = meta.commits.map((c) => String((c && c.subject) || '').replace(/\s*\(#\d+\)\s*$/, '').trim()).filter(Boolean);
        return { kind: 'deploy', url: 'https://openvibe.network/updates', title: `${subjects.length} update${subjects.length === 1 ? '' : 's'} shipped`, items: subjects.slice(0, 3), more: Math.max(0, subjects.length - 3), action: 'See what shipped' };
    }
    const r = RUNDOWN_RE.exec(String(m.message || ''));
    if (r && httpsUrl(r[3])) return { kind: 'rundown', url: r[3], title: r[2], sub: `From ${r[1].trim()}'s stream`, action: 'Read' };
    return null;
}

const ICON = {
    live: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3" fill="currentColor" stroke="none"/><path d="M7.8 16.2a6 6 0 0 1 0-8.4M16.2 7.8a6 6 0 0 1 0 8.4M4.9 19.1a10 10 0 0 1 0-14.2M19.1 4.9a10 10 0 0 1 0 14.2"/></svg>',
    vod: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="3"/><path d="m10 9.5 5 2.5-5 2.5z" fill="currentColor" stroke="none"/></svg>',
    deploy: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 15c-1.5 1.3-2 4-2 6 2 0 4.7-.5 6-2"/><path d="M9 15 15 9c2-2 5-4 6-6-2 1-4 4-6 6l-6 6"/><path d="M9 15l-3-3 3-1M9 15l3 3 1-3"/></svg>',
    rundown: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4h11a2 2 0 0 1 2 2v13a1 1 0 0 0 2 0V8"/><path d="M5 4v15a1 1 0 0 0 1 1h14"/><path d="M8 8h6M8 12h6M8 16h4"/></svg>',
};
const KICKER = { live: 'Live now', vod: 'Saved broadcast', deploy: 'Updates', rundown: 'The Rundown' };

/** The card's HTML (a Global line's body). */
function cardHtml(ev) {
    const media = ev.thumb
        ? `<span class="oc-ev-pic"><img src="${esc(ev.thumb)}" alt="" loading="lazy" decoding="async" width="128" height="72">${ev.kind === 'live' ? '<span class="oc-ev-live">LIVE</span>' : ''}${ev.badge ? `<span class="oc-ev-len">${esc(ev.badge)}</span>` : ''}</span>`
        : `<span class="oc-ev-ico" aria-hidden="true">${ICON[ev.kind]}</span>`;
    const list = ev.items ? `<ul class="oc-ev-items">${ev.items.map((s) => `<li>${esc(s)}</li>`).join('')}${ev.more ? `<li class="oc-ev-more">and ${ev.more} more</li>` : ''}</ul>` : '';
    return `<a class="oc-ev oc-ev--${ev.kind}" href="${esc(ev.url)}" target="_blank" rel="noopener">${media}<span class="oc-ev-body"><span class="oc-ev-kick">${esc(KICKER[ev.kind])}</span><span class="oc-ev-title">${esc(ev.title)}</span>${ev.sub ? `<span class="oc-ev-sub">${esc(ev.sub)}</span>` : ''}${list}</span><span class="oc-ev-go">${esc(ev.action)}</span></a>`;
}

module.exports = { eventOf, cardHtml, ICON, KICKER };
