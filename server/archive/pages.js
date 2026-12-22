'use strict';
/**
 * Crawlable public chat archive pages (plan-public-chat-1218, piece 2): server-rendered,
 * complete without JavaScript, reading only through server/archive/archive.js — the one
 * SQL rule set (public only as shown, removed stays removed, opt-outs out, hidden relays
 * out, guests as 'guest'). Nothing here re-decides visibility.
 *
 *   GET /logs                                   index: search, person lookup, recent global days
 *   GET /logs/global/:day                       one UTC day of global chat, oldest first
 *   GET /logs/rooms/:room/:day                  one UTC day of a public room (serverless rooms)
 *   GET /logs/rooms/:server/:room/:day          one UTC day of a public server channel
 *   GET /logs/@:name/:day                       a stream channel's day (empty until Live confirms
 *                                               which streams are public — the archive's CHAT_SCOPED)
 *   GET /logs/u/:name (?platform=)              a person's archived messages, newest first, paged
 *   GET /logs/u?name=                           form entry point, redirects to /logs/u/:name
 *   GET /logs/m/:ref                            one message with context, the permalink
 *   GET /logs/search?q=&in=&from=&platform=&after=&before=
 *
 * Times render in UTC unless ?tz=<IANA zone> asks for the reader's zone (validated;
 * an unknown zone is ignored). The day a page covers stays the UTC day; only the clocks move.
 *   GET /logs/sitemap.xml                       global day pages that have visible messages (62 days)
 *
 * Rate-limited per address, scoped to /logs only. Nothing is shared-cacheable: day pages
 * render the signed-in viewer's identity in the site chrome, and a removed message must
 * leave at once — every page is no-store (edge purge wants a viewer-free variant first).
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const seo = require('openvibe-shared/seo');
const { renderPage, esc } = require('../web/layout');
const { createChatArchive } = require('./archive');
const OVTerms = require('openvibe-shared/ov-terms');
const { createTermsLinker, linkProse } = require('./terms-linker');

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const PLATFORM_NAMES = { youtube: 'YouTube', kick: 'Kick', twitch: 'Twitch', rs: 'RobotStreamer' };
const CSS = `.ov-logs{max-width:44rem;margin:0 auto;padding:1rem 1rem 3rem}
.ov-logs h1{font-size:1.35rem;margin:.2rem 0 .8rem}
.ov-logs .ov-logs-sub{opacity:.75;margin:.2rem 0 1rem}
.ov-logs-list{list-style:none;margin:0;padding:0}
.ov-logs-list li{padding:.4rem 0;border-bottom:1px solid color-mix(in srgb,currentColor 12%,transparent)}
.ov-logs-list time{font-variant-numeric:tabular-nums;opacity:.7;margin-right:.5rem}
.ov-logs-list .ov-logs-author{font-weight:600}
.ov-logs-list .ov-logs-author a{color:inherit}
.ov-logs-badge{display:inline-block;border:1px solid color-mix(in srgb,currentColor 35%,transparent);border-radius:999px;padding:0 .45em;font-size:.78em;margin-left:.4em;vertical-align:1px}
.ov-logs-text{overflow-wrap:anywhere;white-space:pre-wrap}
.ov-logs-list li.ov-logs-target{background:color-mix(in srgb,currentColor 8%,transparent)}
.ov-logs-nav{display:flex;gap:1rem;flex-wrap:wrap;margin:1rem 0}
.ov-logs-form{display:flex;gap:.5rem;flex-wrap:wrap;margin:1rem 0}
.ov-logs-form label{display:flex;flex-direction:column;gap:.25rem;font-size:.9rem}
.ov-logs mark{background:color-mix(in srgb,#f5c542 45%,transparent);color:inherit;padding:0 .1em}
.ov-logs .ov-term{color:inherit;text-decoration:underline;text-decoration-style:dotted;text-underline-offset:2px}
.ov-logs-remove-link{display:inline-block;margin-left:.55rem;font-size:.78em;opacity:.72}
.ov-logs-removal{margin-top:1.5rem;border-top:1px solid color-mix(in srgb,currentColor 18%,transparent);padding-top:.8rem}
.ov-logs-note{padding:.55rem .7rem;border:1px solid color-mix(in srgb,currentColor 25%,transparent);border-radius:6px}
.ov-logs pre.ov-logs-days{font:inherit;line-height:1.9;margin:0}
.ov-logs table{border-collapse:collapse}
.ov-logs td{padding:.15rem .8rem .15rem 0}`;

/** A real calendar day in YYYY-MM-DD form (2026-02-31 is not a day). */
function validDay(day) {
    if (!DAY_RE.test(String(day || ''))) return false;
    const d = new Date(`${day}T00:00:00.000Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === day;
}
function shiftDay(day, delta) {
    const d = new Date(`${day}T00:00:00.000Z`);
    d.setUTCDate(d.getUTCDate() + delta);
    return d.toISOString().slice(0, 10);
}
const todayUtc = () => new Date().toISOString().slice(0, 10);
/** Inclusive UTC bounds for one day, in the ISO form the archive's ov_ts reads. */
const dayBounds = (day) => ({ after: `${day}T00:00:00.000Z`, before: `${day}T23:59:59.999Z` });
/** Stored timestamps arrive as 'YYYY-MM-DD HH:MM:SS' or ISO; normalize for <time datetime>. */
function isoOf(ts) {
    const s = String(ts || '');
    if (!s) return '';
    const t = s.includes('T') ? s : s.replace(' ', 'T');
    return /Z$|[+-]\d{2}:?\d{2}$/.test(t) ? t : `${t}Z`;
}
const clockOf = (ts, tz = null) => {
    const iso = isoOf(ts);
    if (tz) {
        try { return new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso)); }
        catch { /* fall through to the UTC clock */ }
    }
    return iso.slice(11, 16) || '··:··';
};
/** A reader-supplied IANA zone (?tz=), or null: unknown zones are ignored, never an error. */
function tzOf(req) {
    const tz = req && req.query ? String(req.query.tz || '').slice(0, 64) : '';
    if (!tz) return null;
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return null; }
}
const tzQuery = (tz) => (tz ? `?tz=${encodeURIComponent(tz)}` : '');

function authorHtml(m, tz = null) {
    const a = m.author || {};
    const name = esc(a.name || 'guest');
    if (a.kind === 'relay') {
        const plat = PLATFORM_NAMES[String(a.platform || '').toLowerCase()] || a.platform || '';
        const href = `/logs/u/${encodeURIComponent(a.name || '')}?platform=${encodeURIComponent(a.platform || '')}${tz ? `&tz=${encodeURIComponent(tz)}` : ''}`;
        return `<a href="${esc(href)}">${name}</a>${plat ? `<span class="ov-logs-badge">${esc(plat)}</span>` : ''}`;
    }
    if (a.kind === 'account') {
        // Link by the stable subject only: a renamed account's old messages still land on
        // the same person page. Legacy rows without a subject have no durable identity —
        // a name link could open the wrong person's history, so the name renders plain.
        if (!a.subjectId) return name;
        return `<a href="/logs/u/${encodeURIComponent(a.subjectId)}${tzQuery(tz)}">${name}</a>`;
    }
    return name; // anon reads 'guest'; deleted reads 'deleted account' — plain, no lookup route
}

/** Query highlight spans on the raw text (so a phrase can span a link boundary). */
function highlightSpans(text, q) {
    const src = String(text == null ? '' : text);
    const needle = q ? String(q).trim() : '';
    if (!needle) return [];
    const lower = src.toLowerCase(), want = needle.toLowerCase();
    const spans = [];
    let i = 0;
    for (;;) {
        const at = lower.indexOf(want, i);
        if (at < 0) break;
        spans.push([at, at + needle.length]);
        i = at + needle.length;
    }
    return spans;
}

/** Escape a source range and wrap the intersections with highlight spans in <mark>. */
function markedRange(src, start, end, spans) {
    let out = '', pos = start;
    for (const [a, b] of spans || []) {
        const s = Math.max(a, start), e = Math.min(b, end);
        if (e <= s || e <= pos) continue;
        const from = Math.max(s, pos);
        if (from > pos) out += esc(src.slice(pos, from));
        out += `<mark>${esc(src.slice(from, e))}</mark>`;
        pos = e;
    }
    if (pos < end) out += esc(src.slice(pos, end));
    return out;
}

/** Escape text, then mark the query's matches (plain-text fallback, no term links). */
function markedText(text, q) {
    const src = String(text == null ? '' : text);
    const spans = highlightSpans(src, q);
    if (!spans.length) return esc(src);
    return markedRange(src, 0, src.length, spans);
}

// 12-19: a message logged from an outside platform says where it was sent (the platform's channel) and links that day
function whereHtml(m, tz = null) {
    const rc = m && m.relayChannel;
    if (!rc || !rc.platform) return '';
    const plat = PLATFORM_NAMES[String(rc.platform).toLowerCase()] || rc.platform;
    const day = String(m.timestamp || '').slice(0, 10);
    if (!rc.id) return `<span class="ov-logs-where">on ${esc(plat)}</span> `;
    const href = `/logs/relay/${encodeURIComponent(rc.platform)}/${encodeURIComponent(rc.id)}/${encodeURIComponent(day)}${tzQuery(tz)}`;
    return `<span class="ov-logs-where">in <a href="${esc(href)}">${esc(rc.name || rc.id)}</a> on ${esc(plat)}</span> `;
}

function linkedTextHtml(text, { q = '', matcher = null, self = null, mentions = null } = {}) {
    const src = String(text == null ? '' : text);
    let parts;
    if (!matcher || !matcher.size) parts = [{ start: 0, end: src.length, text: src }];
    else {
        try { parts = linkProse(src, { matcher, self }); }
        catch { parts = [{ start: 0, end: src.length, text: src }]; }
    }
    const spans = highlightSpans(src, q);
    let html = '';
    for (const part of parts) {
        const inner = markedRange(src, part.start, part.end, spans);
        if (part.term && part.term.url) {
            html += `<a class="ov-term" href="${esc(part.term.url)}" data-ov-term="${esc(part.term.id)}" data-ov-tip="${esc(part.term.label)}"${part.term.summary ? ` data-ov-tip-sub="${esc(part.term.summary)}"` : ''}>${inner}</a>`;
            if (mentions && !mentions.has(part.term.id)) mentions.set(part.term.id, part.term);
        } else html += inner;
    }
    return html;
}

function messageLi(m, { q = '', target = false, tz = null, matcher = null, self = null, mentions = null } = {}) {
    return `<li${target ? ' class="ov-logs-target" id="target"' : ` id="${esc(m.ref)}"`}>`
        + `<time datetime="${esc(isoOf(m.timestamp))}">${esc(clockOf(m.timestamp, tz))}</time>`
        + `<span class="ov-logs-author">${authorHtml(m, tz)}</span> ` + whereHtml(m, tz)
        + `<span class="ov-logs-text">${linkedTextHtml(m.text, { q, matcher, self, mentions })}</span> `
        + `<a href="/logs/m/${esc(m.ref)}${tzQuery(tz)}" aria-label="Permalink">#</a>`
        + `<a class="ov-logs-remove-link" href="/logs/m/${esc(m.ref)}${tzQuery(tz)}#request-removal">Request removal</a></li>`;
}
const messageList = (rows, opts) => `<ul class="ov-logs-list">${rows.map((m) => messageLi(m, opts)).join('')}</ul>`;

function createLogRoutes({ config, terms = null }) {
    const archive = createChatArchive(require('../db/database'));
    const removal = require('./removal').createRemovalRequests({ archive });
    const { viewerOf } = require('../web/pages');
    const { contentSecurityPolicy, inlineScriptHashes } = require('../web/layout');
    const site = String(config.web.baseUrl).replace(/\/+$/, '');
    const linker = terms || createTermsLinker({ config });
    const SELF = [site, 'https://openvibe.chat', 'chat'];
    const matcherNow = async () => { try { return await linker.matcher(); } catch { return null; } };
    const router = express.Router();

    router.use('/logs', rateLimit({
        windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false,
        message: 'Too many archive requests from this address, slow down partner',
    }));

    // Express 4 does not forward rejected promises from async handlers: without this a
    // failed archive read hangs the request. Every handler goes through wrap -> next(err),
    // the app's error handler.
    const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

    async function send(req, res, o) {
        const actor = o.actor || await viewerOf(req).catch(() => ({ kind: 'anonymous' }));
        const html = renderPage({
            config, title: o.title, fullTitle: o.fullTitle, description: o.description,
            path: o.path, robots: o.robots, body: o.body, jsonLd: o.jsonLd, actor,
            inlineStyles: [CSS],
        });
        res.status(o.status || 200)
            .set('Cache-Control', o.cache || 'no-store')
            .set('Content-Security-Policy', contentSecurityPolicy(null, undefined, false, inlineScriptHashes(html), "'self'"))
            .type('html').send(html);
    }
    const notFound = (req, res, what) => send(req, res, {
        status: 404, title: 'Not in the public archive', path: req.path, robots: 'noindex, follow',
        description: 'That page is not in the public chat archive.',
        body: `<main class="ov-logs"><h1>Not in the public archive</h1><p>${esc(what)} never became, or is no longer, a public archived message. Removed and private messages stay out.</p><p><a href="/logs">Open the archive index</a></p></main>`,
    });

    const dayNav = (base, day, nextCursor, tz = null) => `<nav class="ov-logs-nav" aria-label="Days">`
        + `<a href="${base}/${shiftDay(day, -1)}${tzQuery(tz)}">← ${shiftDay(day, -1)}</a>`
        + `<a href="${base}/${shiftDay(day, 1)}${tzQuery(tz)}">${shiftDay(day, 1)} →</a>`
        + (nextCursor ? `<a href="?cursor=${encodeURIComponent(nextCursor)}${tz ? `&tz=${encodeURIComponent(tz)}` : ''}">Later messages that day →</a>` : '')
        + '</nav>';

    async function dayPage(req, res, { base, heading, scopeOpts, jsonLdHeadline }) {
        const day = req.params.day;
        if (!validDay(day)) return notFound(req, res, 'That date');
        const matcher = await matcherNow();
        const page = await archive.messages({ ...scopeOpts, ...dayBounds(day), order: 'asc', limit: 200, cursor: req.query.cursor || undefined });
        const tz = tzOf(req);
        const mentions = new Map();
        const listHtml = page.messages.length ? messageList(page.messages, { tz, matcher, self: SELF, mentions }) : '<p>No public archived messages this day.</p>';
        const cache = 'no-store'; // viewer chrome + instant removal: never shared-cacheable (see header)
        const comments = page.messages.slice(0, 50).map((m) => ({
            '@type': 'Comment', text: m.text, datePublished: isoOf(m.timestamp),
            url: `${site}/logs/m/${m.ref}`,
            author: { '@type': 'Person', name: (m.author && m.author.name) || 'guest' },
        }));
        return send(req, res, {
            title: `${heading} — ${day}`, path: `${base}/${day}`,
            robots: page.messages.length ? 'index, follow' : 'noindex, follow',
            description: `${heading} on ${day}, from the public OpenVibe.Chat archive: ${page.messages.length ? `the day's messages, oldest first` : 'no archived messages this day'}.`,
            cache,
            jsonLd: [{
                '@context': 'https://schema.org', '@type': 'DiscussionForumPosting',
                headline: jsonLdHeadline || `${heading} — ${day}`, url: `${site}${base}/${day}`,
                datePublished: `${day}T00:00:00.000Z`, inLanguage: 'en',
                author: { '@type': 'Organization', name: 'OpenVibe.Chat', url: site },
                ...(comments.length ? { comment: comments } : {}),
                ...(mentions.size ? { mentions: OVTerms.jsonLd([...mentions.values()]) } : {}),
            }],
            body: `<main class="ov-logs"><h1>${esc(heading)} — ${esc(day)}</h1>`
                + `<p class="ov-logs-sub">Public archive, oldest first. Times are ${esc(tz || 'UTC')}.</p>`
                + listHtml
                + dayNav(base, day, page.nextCursor, tz)
                + '</main>',
        });
    }

    router.get('/logs', wrap(async (req, res) => {
        const tz = tzOf(req);
        const tzField = tz ? `<input type="hidden" name="tz" value="${esc(tz)}">` : '';
        const days = [];
        for (let i = 0; i < 14; i++) {
            const day = shiftDay(todayUtc(), -i);
            const probe = await archive.messages({ scope: 'global', ...dayBounds(day), limit: 1 });
            if (probe.messages.length) days.push(day);
        }
        const relayDays = Object.fromEntries(Object.entries(await archive.relayDays({ since: shiftDay(todayUtc(), -13) })).filter(([p]) => PLATFORM_NAMES[p]));
        const busiest = await archive.busiestRooms({ since: shiftDay(todayUtc(), -13), limit: 10 });
        const busyHtml = `<h2>Busiest public rooms and channels</h2>`
            + (busiest.length
                ? `<p class="ov-logs-days">${busiest.map((p) => {
                    const href = p.serverSlug
                        ? `/logs/rooms/${encodeURIComponent(p.serverSlug)}/${encodeURIComponent(p.slug)}/${p.day}`
                        : `/logs/rooms/${encodeURIComponent(p.slug)}/${p.day}`;
                    const title = p.serverName ? `${p.serverName} · ${p.name}` : p.name;
                    return `<a href="${esc(href)}">${esc(title)}</a> — ${p.messages} public message${p.messages === 1 ? '' : 's'} (latest ${esc(p.day)})`;
                }).join('<br>')}</p>`
                : '<p>No public room messages are archived yet.</p>');
        return send(req, res, {
            fullTitle: 'Chat logs archive', path: '/logs', robots: 'index, follow',
            description: 'The public OpenVibe.Chat archive: global chat and public rooms, searchable and crawlable. Private messages and removed messages are never here.',
            body: `<main class="ov-logs"><h1>Chat logs</h1>`
                + `<p class="ov-logs-sub">Every public message on OpenVibe.Chat — global chat and public rooms — readable and searchable. Direct messages, private rooms and removed messages are never in the archive. A person can take their own messages out in settings.</p>`
                + `<form class="ov-logs-form" method="get" action="/logs/search" role="search">${tzField}`
                + `<label>Search the archive <input type="search" name="q" required></label>`
                + `<label>From (person or relay name) <input type="text" name="from"></label>`
                + `<label>Platform <select name="platform"><option value="">Any</option><option value="youtube">YouTube</option><option value="kick">Kick</option><option value="twitch">Twitch</option><option value="rs">RobotStreamer</option></select></label>`
                + `<button type="submit">Search</button></form>`
                + `<form class="ov-logs-form" method="get" action="/logs/u">${tzField}`
                + `<label>A person's archived messages <input type="text" name="name" required></label>`
                + `<button type="submit">Open</button></form>`
                + busyHtml
                + `<h2>Recent days in global chat</h2>`
                + (days.length ? `<p class="ov-logs-days">${days.map((d) => `<a href="/logs/global/${d}${tzQuery(tz)}">${d}</a>`).join('<br>')}</p>` : '<p>No global messages are archived yet.</p>')
                + Object.entries(relayDays).map(([plat, ds]) => `<h2>Recent days on ${esc(PLATFORM_NAMES[plat])}</h2><p class="ov-logs-days">${ds.map((d) => `<a href="/logs/relay/${plat}/${d}${tzQuery(tz)}">${d}</a>`).join('<br>')}</p>`).join('')
                + `<p>Stream channel chat joins the archive once Live can confirm which streams are public; until then channel days stay out rather than guess.</p>`
                + '</main>',
        });
    }));

    router.get('/logs/global/:day', wrap((req, res) => dayPage(req, res, { base: '/logs/global', heading: 'Global chat', scopeOpts: { scope: 'global' } })));
    // 12-19 (the owner): public chat from outside platforms, logged where it was sent, banned or hidden senders included
    router.get('/logs/relay/:platform/:day', wrap((req, res) => {
        const plat = String(req.params.platform || '').toLowerCase();
        if (!PLATFORM_NAMES[plat]) return notFound(req, res, 'That platform');
        return dayPage(req, res, { base: `/logs/relay/${plat}`, heading: `${PLATFORM_NAMES[plat]} chat`, scopeOpts: { scope: 'relay', platform: plat } });
    }));
    router.get('/logs/relay/:platform/:channel/:day', wrap((req, res) => {
        const plat = String(req.params.platform || '').toLowerCase();
        if (!PLATFORM_NAMES[plat]) return notFound(req, res, 'That platform');
        const ch = String(req.params.channel || '').slice(0, 120);
        return dayPage(req, res, { base: `/logs/relay/${plat}/${encodeURIComponent(ch)}`, heading: `${PLATFORM_NAMES[plat]} channel ${ch}`, scopeOpts: { scope: 'relay', platform: plat, relayChannel: ch } });
    }));
    router.get('/logs/rooms/:room/:day', wrap((req, res) => dayPage(req, res, { base: `/logs/rooms/${encodeURIComponent(req.params.room.toLowerCase())}`, heading: `Room ${req.params.room.toLowerCase()}`, scopeOpts: { scope: 'room', roomSlug: req.params.room.toLowerCase(), standalone: true } })));
    router.get('/logs/rooms/:server/:room/:day', wrap((req, res) => dayPage(req, res, { base: `/logs/rooms/${encodeURIComponent(req.params.server.toLowerCase())}/${encodeURIComponent(req.params.room.toLowerCase())}`, heading: `Room ${req.params.room.toLowerCase()}`, scopeOpts: { scope: 'room', serverSlug: req.params.server.toLowerCase(), channelSlug: req.params.room.toLowerCase() } })));
    router.get('/logs/@:name/:day', wrap((req, res) => dayPage(req, res, { base: `/logs/@${encodeURIComponent(req.params.name)}`, heading: `Channel @${req.params.name}`, scopeOpts: { scope: 'channel', channel: req.params.name } })));

    router.get('/logs/u', (req, res) => {
        const name = String(req.query.name || '').trim();
        if (!name) return res.redirect('/logs');
        const platform = String(req.query.platform || '').trim();
        const tz = tzOf(req);
        const qs = [platform ? `platform=${encodeURIComponent(platform)}` : '', tz ? `tz=${encodeURIComponent(tz)}` : ''].filter(Boolean).join('&');
        return res.redirect(`/logs/u/${encodeURIComponent(name)}${qs ? `?${qs}` : ''}`);
    });

    router.get('/logs/u/:name', wrap(async (req, res) => {
        const name = String(req.params.name || '');
        const platform = String(req.query.platform || '').trim() || null;
        const matcher = await matcherNow();
        const { person, messages: rows, nextCursor } = await archive.personPage(name, { platform, limit: 100, cursor: req.query.cursor || undefined });
        const page = { messages: rows, nextCursor };
        const tz = tzOf(req);
        const listHtml = page.messages.length ? messageList(page.messages, { tz, matcher, self: SELF }) : '<p>Nothing public is archived for this name.</p>';
        const badge = person.platform ? `<span class="ov-logs-badge">${esc(PLATFORM_NAMES[String(person.platform).toLowerCase()] || person.platform)}</span>` : '';
        const kindNote = person.kind === 'deleted' ? ' (account deleted)' : person.kind === 'unknown' ? '' : '';
        const who = person.displayName || name;
        return send(req, res, {
            title: `${who} in the chat archive`, path: `/logs/u/${encodeURIComponent(name)}`,
            robots: person.counts.total ? 'index, follow' : 'noindex, follow',
            description: `${esc(who)} has ${person.counts.total} public archived message${person.counts.total === 1 ? '' : 's'} on OpenVibe.Chat.`,
            body: `<main class="ov-logs"><h1>${esc(who)}${badge} <span class="ov-logs-sub">${esc(kindNote)}</span></h1>`
                + `<p class="ov-logs-sub">${person.counts.total} public archived message${person.counts.total === 1 ? '' : 's'}${person.kind === 'relay' && !platform ? ' — pass ?platform= to narrow to one relay platform' : ''}.</p>`
                + listHtml
                + (page.nextCursor ? `<nav class="ov-logs-nav"><a href="?cursor=${encodeURIComponent(page.nextCursor)}${platform ? `&platform=${encodeURIComponent(platform)}` : ''}${tz ? `&tz=${encodeURIComponent(tz)}` : ''}">Older messages →</a></nav>` : '')
                + '</main>',
        });
    }));

    router.get('/logs/m/:ref', wrap(async (req, res) => {
        const matcher = await matcherNow();
        const found = await archive.message(req.params.ref, { context: 10 });
        if (!found) return notFound(req, res, 'That message');
        const m = found.message;
        const tz = tzOf(req);
        const mentions = new Map();
        const beforeHtml = found.before.map((b) => messageLi(b, { matcher, self: SELF, tz })).join('');
        const targetHtml = messageLi(m, { target: true, matcher, self: SELF, mentions, tz });
        const afterHtml = found.after.map((a) => messageLi(a, { matcher, self: SELF, tz })).join('');
        const where = m.source === 'room' ? 'room message' : m.scope === 'global' ? 'global chat message' : 'channel chat message';
        const note = req.query.removal === 'requested'
            ? '<p class="ov-logs-note" role="status">Removal request received. A moderator will review it.</p>'
            : req.query.removal === 'error'
                ? '<p class="ov-logs-note" role="status">Could not send that request. Check the reason and note, then try again.</p>'
                : '';
        const removalForm = `<section class="ov-logs-removal" id="request-removal"><h2>Request removal</h2>`
            + `<p class="ov-logs-sub">Ask a moderator to remove this public message from the archive. Guests and relayed names can use this too: say why it should come down.</p>`
            + `<form class="ov-logs-form" method="post" action="/logs/m/${esc(m.ref)}/request-removal">${tz ? `<input type="hidden" name="tz" value="${esc(tz)}">` : ''}`
            + `<label>Reason <select name="reason"><option value="mine">It is mine</option><option value="about_me">It is about me</option><option value="private">It contains private information</option><option value="illegal">It is illegal</option></select></label>`
            + `<label>Note (optional) <input type="text" name="note" maxlength="500"></label>`
            + `<button type="submit">Send removal request</button></form></section>`;
        return send(req, res, {
            title: `A message by ${m.author.name}`, path: `/logs/m/${m.ref}`, robots: 'index, follow',
            description: `A public ${where} from the OpenVibe.Chat archive, with its neighbours.`,
            jsonLd: [{
                '@context': 'https://schema.org', '@type': 'Comment', text: m.text,
                datePublished: isoOf(m.timestamp), url: `${site}/logs/m/${m.ref}`,
                author: { '@type': 'Person', name: m.author.name || 'guest' },
                ...(mentions.size ? { mentions: OVTerms.jsonLd([...mentions.values()]) } : {}),
            }],
            body: `<main class="ov-logs"><h1>Message ${esc(m.ref)}</h1>`
                + `<p class="ov-logs-sub">A public ${where}, ${tz ? `${esc(clockOf(m.timestamp, tz))} ${esc(tz)}` : `${esc(isoOf(m.timestamp))} UTC`}, with ten messages either side.</p>`
                + note
                + `<ul class="ov-logs-list">${beforeHtml}${targetHtml}${afterHtml}</ul>`
                + removalForm
                + '</main>',
        });
    }));

    const removalLimit = rateLimit({
        windowMs: 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false,
        message: 'Too many removal requests from this address, slow down partner',
    });
    router.post('/logs/m/:ref/request-removal', removalLimit, wrap(async (req, res) => {
        const ref = String(req.params.ref || '');
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const actor = await viewerOf(req).catch(() => ({ kind: 'anonymous' }));
        const subject = actor && actor.kind === 'user' && actor.user ? actor.user.subject_id : null;
        const out = await removal.request({ ref, reason: b.reason, note: b.note, subject });
        if (out.notFound) return notFound(req, res, 'That message');
        const shownRef = out.ref || ref;
        const tz = tzOf({ query: { tz: b.tz } });
        const tzQs = tz ? `&tz=${encodeURIComponent(tz)}` : '';
        if (!out.ok) return res.redirect(303, `/logs/m/${encodeURIComponent(shownRef)}?removal=error${tzQs}#request-removal`);
        return res.redirect(303, `/logs/m/${encodeURIComponent(shownRef)}?removal=requested${tzQs}#request-removal`);
    }));

    router.get('/logs/search', wrap(async (req, res) => {
        const q = String(req.query.q || '');
        const scope = ['global', 'room'].includes(req.query.in) ? req.query.in : null;
        const from = String(req.query.from || '').trim() || null;
        const platform = String(req.query.platform || '').trim() || null;
        const after = String(req.query.after || '').trim() || null;
        const before = String(req.query.before || '').trim() || null;
        const matcher = await matcherNow();
        const page = q.trim()
            ? await archive.search({ q, scope, person: from, platform, after, before, order: 'desc', limit: 50, cursor: req.query.cursor || undefined })
            : { messages: [], nextCursor: null };
        const tz = tzOf(req);
        const tzParam = tz ? { tz } : {};
        const resultsHtml = q.trim()
            ? (page.messages.length ? messageList(page.messages, { q, matcher, self: SELF, tz }) : '<p>No public archived messages match. Removed, private and opted-out messages never appear here.</p>')
            : '<p>Type words to search every public message in the archive.</p>';
        const chip = (label, params) => `<a href="/logs/search?${new URLSearchParams(params).toString()}">${esc(label)}</a>`;
        const crumbs = [chip('anywhere', { q, ...(from ? { from } : {}), ...(platform ? { platform } : {}), ...tzParam })];
        if (scope !== 'global') crumbs.push(chip('global only', { q, in: 'global', ...(from ? { from } : {}), ...(platform ? { platform } : {}), ...tzParam }));
        if (scope !== 'room') crumbs.push(chip('rooms only', { q, in: 'room', ...(from ? { from } : {}), ...(platform ? { platform } : {}), ...tzParam }));
        const more = page.nextCursor
            ? `<nav class="ov-logs-nav"><a href="?${new URLSearchParams({ q, ...(scope ? { in: scope } : {}), ...(from ? { from } : {}), ...(platform ? { platform } : {}), ...(after ? { after } : {}), ...(before ? { before } : {}), ...tzParam, cursor: page.nextCursor }).toString()}">More results →</a></nav>` : '';
        return send(req, res, {
            title: q.trim() ? `Search: ${q.trim()}` : 'Search the chat archive', path: '/logs/search', robots: 'noindex, follow',
            description: 'Search the public OpenVibe.Chat archive. Removed, private and opted-out messages never appear.',
            body: `<main class="ov-logs"><h1>Search the archive</h1>`
                + `<form class="ov-logs-form" method="get" action="/logs/search" role="search">${tz ? `<input type="hidden" name="tz" value="${esc(tz)}">` : ''}`
                + `<label>Words <input type="search" name="q" value="${esc(q)}" required></label>`
                + `<label>In <select name="in"><option value="">Everywhere</option><option value="global"${scope === 'global' ? ' selected' : ''}>Global chat</option><option value="room"${scope === 'room' ? ' selected' : ''}>Rooms</option></select></label>`
                + `<label>From <input type="text" name="from" value="${esc(from || '')}"></label>`
                + `<label>Platform <select name="platform"><option value="">Any</option>${['youtube', 'kick', 'twitch', 'rs'].map((p) => `<option value="${p}"${platform === p ? ' selected' : ''}>${PLATFORM_NAMES[p]}</option>`).join('')}</select></label>`
                + `<label>After (ISO date) <input type="text" name="after" value="${esc(after || '')}" placeholder="2026-12-01"></label>`
                + `<label>Before (ISO date) <input type="text" name="before" value="${esc(before || '')}" placeholder="2026-12-31"></label>`
                + `<button type="submit">Search</button></form>`
                + (q.trim() ? `<p class="ov-logs-nav">${crumbs.join(' · ')}</p>` : '')
                + resultsHtml
                + more + '</main>',
        });
    }));

    let sitemapCache = null;
    router.get('/logs/sitemap.xml', wrap(async (req, res) => {
        // Both GET and Express's implicit HEAD need the current origin view, never a cached XML response.
        res.type('application/xml').set('Cache-Control', 'no-store');
        while (!res.destroyed) {
            const generation = sitemapGeneration;
            const revision = await removal.sitemapRevision();
            if (generation !== sitemapGeneration) continue;
            if (sitemapCache?.generation === generation && sitemapCache.revision === revision
                && Date.now() - sitemapCache.at <= 3600 * 1000) return res.send(sitemapCache.xml);

            const urls = [{ loc: `${site}/logs`, changefreq: 'daily', priority: 0.8 }];
            const today = todayUtc();
            for (let i = 0; i < 62; i++) {
                const day = shiftDay(today, -i);
                const probe = await archive.messages({ scope: 'global', ...dayBounds(day), limit: 1 });
                if (probe.messages.length) urls.push({ loc: `${site}/logs/global/${day}`, lastmod: day, changefreq: 'never', priority: 0.7 });
            }
            const current = await removal.sitemapRevision();
            // An approval may commit during the probes, including from another Chat worker. Do not
            // cache or serve any of that older build; repeat against the new committed revision.
            if (generation !== sitemapGeneration || current !== revision) continue;
            sitemapCache = { generation, revision, at: Date.now(), xml: seo.sitemapXml(urls) };
            return res.send(sitemapCache.xml);
        }
    }));

    return router;
}

// The local generation also fences a build that was already in flight when this worker committed.
let sitemapGeneration = 0;
function invalidateSitemap() { sitemapGeneration++; }

module.exports = { createLogRoutes, validDay, shiftDay, dayBounds, isoOf, invalidateSitemap };
