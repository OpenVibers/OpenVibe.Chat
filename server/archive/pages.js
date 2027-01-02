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
 *   GET /logs/days/<place> (?around=)           the days a place's day pages have public lines around a day, and its first
 *                                               and latest (JSON, no-store), for the day picker; <place> is global,
 *                                               rooms/…, @name or relay/… as above
 *   GET /logs/u/:name (?platform=)              a person's archived messages, newest first, paged
 *   GET /logs/u?name=                           form entry point, redirects to /logs/u/:name
 *   GET /logs/m/:ref                            one message with context, the permalink
 *                                               and where it came from (config.logsOrigin; off = staff only), or that it was taken out
 *   GET /logs/search?q=&in=&from=&platform=&after=&before=
 *   GET /logs/blackouts                         the words the log covers with a bar; administrators only, POST adds, POST /:id/delete removes
 *   GET /logs/sitemap.xml                       global, room, channel and relay day pages with visible messages (62 days)
 *   GET /logs/mine (POST: a code)               "Your lines in the log": prove a relayed name, take its lines out (config.logsMine;
 *   GET /logs/mine/state, /logs/mine/:p/:name   off = staff only), POST …/remove, …/undo and …/log (server/archive/mine.js;
 *                                               …/log switches the log off for the name: config.logsMine.logOff, off = staff),
 *                                               POST …/notes: who reads the name's AI notes (server/ai/relay-notes.js)
 *   GET /logs/mine/room (?json=1), /logs/mine/room/:p/:channel   "Your channel": a room code proves a channel on an outside
 *                                               platform; POST …/log takes the whole channel out of the public log or puts it
 *                                               back (server/archive/room-claims.js, mine.setRoom; config.logsMine.rooms, off = staff);
 *                                               /logs/mine/room/openvibe/:id is the signed-in owner's own OpenVibe.Live channel,
 *                                               no code (mine.setOwnChannel)
 *   410 "This part of the log is gone"          the places, the ?platform= and the moved lines (archive_gone_refs) of a
 *                                               platform whose support was removed (server/db/frozen-rs.js)
 *
 * Times render in UTC unless ?tz=<IANA zone> asks for the reader's zone (validated;
 * an unknown zone is ignored). The day a page covers stays the UTC day; only the clocks move.
 *
 * Rate-limited per address, scoped to /logs only. Nothing is shared-cacheable: day pages
 * render the signed-in viewer's identity in the site chrome, and a removed message must
 * leave at once. So a public page (a 200 to a GET) drawn for nobody says `private, no-cache`,
 * like the site's other public pages: only this browser keeps it, and it asks again every
 * time, so an unchanged page is a 304 and a removal changes the page and its ETag at once.
 * Everything else stays no-store: a signed-in reader's page (it carries their account),
 * not-found pages, answers to a form, the administrators' covered
 * words, a person's own pages (/logs/mine), every page before the archive opens (staff
 * only), and the sitemap.
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const seo = require('openvibe-shared/seo');
const { renderPage, esc } = require('../web/layout');
const { dayGroups } = require('../web/insight-block');
const {
    CSS, SCRIPT, platformName, isoOf, dayTitle, dayChip, whenWords, exactWords, tzQuery, icon,
    clockOf, platformMark, personPath, authorHref, authorLabel, placeOf, placeHtml, messageList, platformPick, zoneNote, bars, linkedTexts, whereOf, whereChoices, START_CSS, MORE_SCRIPT, DAY_SCRIPT,
} = require('./look');
const { createChatArchive, timeBound, LOG_OFF_SETTLE_MIN } = require('./archive');
const { createBlackouts, MIN, MAX, BAR } = require('./blackouts');
const { createRelayClaims, platformOf, nameKeyOf } = require('./claims');
const { createMine, ownerOfKey, newKey } = require('./mine');
const { OWN_CHANNELS } = require('./chat-eligibility');
const relayNotes = require('../ai/relay-notes');
const { canonicalRef } = require('./removal');
const aiTraining = require('./ai-training');
const { noTraining } = require('openvibe-shared/agent-layer');
const { gone } = require('../db/frozen-rs');
const { createLinker } = require('openvibe-shared/ov-terms-linker');

// Places a name (or a channel) can prove itself: the relay sees a code come from exactly that name there (the list's `code`,
// server/chat/platforms.js). Where two people can share a name (`ask`), and a guest name, which is anybody's, it stays a
// request a person reads.
const platforms = require('../chat/platforms');
const listed = (v) => platforms.LIST.find((p) => p.id === String(v || '')) || null;
const proves = (v, what = 'name') => !!(listed(v) && listed(v).code[what]);
// "My channel" offers only the places where a channel code works.
const NO_ROOM_CODE = [...platforms.LIST.filter((p) => (p.code.name || p.ask) && !p.code.channel).map((p) => p.id), 'guest'];
const MINE_CSS = `.ov-mine-code.ov-mine-review{font-size:clamp(1rem,4vw,1.6rem)}
.ov-logs-form [data-review-name],.ov-logs-note bdi{overflow-wrap:anywhere}
.ov-mine-code{font:700 clamp(1.6rem,8vw,2.4rem)/1.2 ui-monospace,monospace;letter-spacing:.04em;margin:.2rem 0 1rem;padding:.8rem 1rem;border:1px solid var(--l);border-radius:.8rem;background:var(--soft);overflow-wrap:anywhere;user-select:all}
.ov-mine-pick{display:grid;grid-template-columns:2.75rem 4.4rem minmax(0,1fr);align-items:start;column-gap:.4rem;min-height:2.75rem;padding:.2rem .3rem;border-radius:.55rem;cursor:pointer;line-height:1.5}
.ov-mine-pick:hover,.ov-mine-pick:has(:focus-visible){background:var(--soft)}
.ov-mine-pick input{width:1.25rem;height:1.25rem;margin:.55rem auto 0;accent-color:var(--accent,currentColor)}
.ov-mine-pick .ov-logs-at{text-align:left;padding-top:.6rem}.ov-mine-pick .ov-logs-text{padding-top:.45rem}
.ov-mine-undo{list-style:none;margin:0;padding:0}
.ov-mine-log{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem 1rem;margin:0 0 1rem}.ov-mine-log p{flex:1 1 16rem;margin:0}
.ov-mine-undo form{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.5rem;min-height:2.75rem;padding:.3rem 0;border-bottom:1px solid var(--l)}
@media (max-width:480px){.ov-mine-pick{grid-template-columns:2.75rem minmax(0,1fr)}.ov-mine-pick .ov-logs-at{grid-column:2;padding-top:.2rem}.ov-mine-pick .ov-logs-text{grid-column:2;padding-top:0}}
.ov-logs-form:has([name=kind][value=room]:checked) label:has([name=platform]:is(${NO_ROOM_CODE.map((v) => `[value=${v}]`).join(',')})){display:none}`;
// The code page says by itself when the code came: it asks every 3 seconds for 30 minutes, and goes to the lines.
const ELSEWHERE = 'That room belongs to somebody else. Type it in your own room.';
const MINE_SCRIPT = `<script>(function(){var ELSEWHERE=${JSON.stringify(ELSEWHERE)},s=document.querySelector('[data-mine-wait]');if(!s||!window.fetch)return;var n=0;
function ask(){fetch(s.getAttribute('data-mine-wait'),{credentials:'same-origin',cache:'no-store'}).then(function(r){return r.json()}).then(function(j){
if(j.state==='proven'){s.textContent=j.go?'Proven: the channel is yours. Opening it…':'Proven: the name is yours. Opening your lines…';location.assign(j.go||s.getAttribute('data-mine-go'))}
else if(j.state==='elsewhere'){s.textContent=ELSEWHERE;if(++n<600)setTimeout(ask,3000)}else if(j.state!=='waiting'){s.textContent='The code ran out. Get a new one.'}else if(++n<600)setTimeout(ask,3000)},function(){if(++n<600)setTimeout(ask,6000)})}
setTimeout(ask,3000)})()</script>`;
const { isAdmin } = require('../auth/permissions');

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
// What the one box's placeholder walks through ("Search …"): each says it takes words and names alike.
const SEARCH_EXAMPLES = ['words or a name', 'a line or a name', 'a word or a person'];
const START_LINES = 40; // the newest lines the start page answers with, and each "Older lines" page after them
// The day picker lists the asked day's month and the month on each side, day by day (at most 92 days, one index probe each,
// whatever the place's age); every other month is one row that opens the picker on it.
const DAYS_WINDOW_MAX = 92;
const DAY_PAGE_ROWS = 200; // internal cursor-paged /logs day size; the public API caps pages at 100
const SITEMAP_MAX_URLS = 49999; // XML sitemaps allow at most 50,000 URLs; keep one slot margin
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
/** The first day of the month `delta` months from a day's month. */
function monthStart(day, delta) {
    const d = new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1 + delta, 1));
    return d.toISOString().slice(0, 10);
}
/** Inclusive UTC bounds for one day, in the ISO form the archive's ov_ts reads, to the microsecond it keeps. */
const dayBounds = (day) => ({ after: `${day}T00:00:00.000000Z`, before: `${day}T23:59:59.999999Z` });
/** One selector of a page's address (?platform=, ?cursor=, ?tz=). Given twice (?platform=youtube&platform=kick) it is its
 * first value, as the page's Markdown copy reads it too: before, the page read "youtube,kick" (nobody) and the copy the last. */
const one = (v) => (Array.isArray(v) ? v[0] : v);
/** A reader-supplied IANA zone (?tz=), or null: unknown zones are ignored, never an error. */
function tzOf(req) {
    const tz = req && req.query ? String(one(req.query.tz) || '').slice(0, 64) : '';
    if (!tz) return null;
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return null; }
}
function createLogRoutes({ config, terms = null }) {
    const archive = createChatArchive(require('../db/database'));
    const removal = require('./removal').createRemovalRequests({ archive });
    const { viewerOf } = require('../web/pages');
    const { contentSecurityPolicy, inlineScriptHashes } = require('../web/layout');
    const site = String(config.web.baseUrl).replace(/\/+$/, '');
    const router = express.Router();

    // Before it opens (CHAT_ARCHIVE_PAGES=staff) nothing here is public. A public page revalidates; the rest stays no-store.
    const staffOnly = !!(config.archivePages && config.archivePages.staffOnly);
    const publicCache = staffOnly ? 'no-store' : 'private, no-cache';

    // The log and its index's Markdown form (/logs.md, which a '/logs' mount does not reach): one limit per address. Express
    // routes /LOGS/… to the same pages (routing is not case-sensitive), so it is the log too and spends the same limit.
    const LOG_AREA = /^\/logs(?:$|\/|\.md$)/i;
    const limit = rateLimit({
        windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false,
        message: 'Too many archive requests from this address, slow down partner',
        skip: (req) => req.inProcessTwin === true,   // the reader's own request was counted when it came in
    });
    router.use((req, res, next) => (LOG_AREA.test(req.path) ? limit(req, res, next) : next()));

    // A page's Markdown form (its address with .md, or ?format=markdown) is the agent layer's to answer, from the same page
    // read by nobody in particular (server/web/agent-pages.js). Every line, day and person page names one in its head.
    // The layer sends a twin `public, max-age=300`; a log's copy is kept like its page (a removed line leaves at once), so
    // whatever answers it goes out with the page's own Cache-Control.
    router.use((req, res, next) => {
        if (!LOG_AREA.test(req.path) || !(req.path.endsWith('.md') || req.query.format === 'markdown')) return next();
        const writeHead = res.writeHead;
        res.writeHead = function keptLikeThePage(status, ...rest) {
            const code = typeof status === 'number' ? status : this.statusCode;
            if (!this.headersSent) this.setHeader('Cache-Control', code === 200 || code === 304 ? publicCache : 'no-store');
            return writeHead.call(this, status, ...rest);
        };
        // /logs/u/notes.md.md is the Markdown form of /logs/u/notes.md/ (a name that ends in ".md", look.js personPath). The
        // layer takes one ".md" off and names what is left as the copy's page: /logs/u/notes.md, which is "notes"'s Markdown.
        // It is handed the page's own address instead, /logs/u/notes.md/?format=markdown, so the copy's canonical, its HTML
        // link and its Link header name the page it was read from.
        if (/\.md\.md$/.test(req.path)) {
            const url = new URL(req.url, 'https://openvibe.invalid');
            url.pathname = `${url.pathname.slice(0, -3)}/`;
            url.searchParams.set('format', 'markdown');
            req.url = url.pathname + url.search;
            req.query = { ...req.query, format: 'markdown' };
        }
        // The person lookup (/logs/u?name=…) is no page of its own: it sends the reader on. Its Markdown form sends them on to
        // the Markdown form of where it goes, from the lookup below (after the staff gate). Before, the layer had no page for it
        // and the reader got a 404.
        const lookup = req.path.replace(/\.md$/, '').replace(/\/+$/, '');
        if (/^\/logs\/u$/i.test(lookup)) {
            const url = new URL(req.url, 'https://openvibe.invalid');
            url.pathname = lookup;
            url.searchParams.delete('format');
            req.url = url.pathname + url.search;
            req.lookupMarkdown = true;
            return next();
        }
        return next('router');
    });

    // Before it opens (CHAT_ARCHIVE_PAGES=staff): staff see the pages, for anybody else there is no /logs yet. next('router')
    // leaves this router, so the site's own not-found page answers.
    if (staffOnly) {
        const { staffArchiveReader } = require('./access');
        router.use('/logs', (req, res, next) => viewerOf(req).then((actor) => {
            if (!staffArchiveReader(actor)) return next('router');
            res.set('X-Robots-Tag', 'noindex, nofollow');
            return next();
        }, () => next('router')));
    }

    // A platform whose support was removed: its old places (/logs/relay/<it>/…, /logs/<it>/…, its days and "Your lines"
    // pages), its filter (?platform=) and its lines' own pages (archive_gone_refs) answer 410 with a plain page that names
    // nothing. Its rows left every table the log reads (server/db/frozen-rs.js).
    const GONE_PLACE = /^\/logs\/(?:days\/)?(?:relay\/|mine\/(?:room\/)?)?(?:rs|robotstreamer)(?:[/.]|$)/i;
    const goneRef = async (ref) => { const c = canonicalRef(ref); return !!(c && await require('../db/database').get('SELECT 1 AS x FROM archive_gone_refs WHERE ref = ?', [c.ref])); };
    const gonePart = (req, res) => send(req, res, {
        status: 410, title: 'This part of the log is gone', path: '/logs', robots: 'noindex, follow', cache: 'no-store',
        description: 'This part of the public chat log is gone.',
        body: `<div class="ov-logs-oops"><div class="ov-logs-oops-lines" aria-hidden="true"><i></i><i></i><i></i></div>`
            + `<h1>Oops, this part of the log is gone</h1><p class="ov-logs-sub">It is no longer in the public chat log. Everything else is where it was.</p>`
            + `<div class="ov-logs-acts">${chip('/logs', 'list', 'All chat logs')}${chip('/logs/search', 'search', 'Search the logs')}${chip('/', 'chat', 'Global chat')}</div></div>`,
    });
    router.use((req, res, next) => (LOG_AREA.test(req.path) && (GONE_PLACE.test(req.path) || gone(one(req.query.platform))) ? gonePart(req, res) : next()));

    // Registry term links (openvibe-shared/ov-terms-linker): only the prose of the messages on a public, indexed archive page
    // links (look.js linkedTexts: never a name, a place, inline code or a link label); the page never links OpenVibe.Chat
    // itself, and the staff-only archive and noindex pages stay as they are.
    const linker = terms || createLinker({ url: config.networkInternalUrl, site: 'chat', log: console });
    const SELF = [site, 'https://openvibe.chat'];
    const prose = (rows, robots) => linkedTexts(rows, (html) => linker.link(html, { self: SELF, public: !staffOnly, noindex: /noindex/i.test(robots) }));

    // Express 4 does not forward rejected promises from async handlers: without this a
    // failed archive read hangs the request. Every handler goes through wrap -> next(err),
    // the app's error handler.
    const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

    // Only a page drawn for nobody (no session, no cookie, no Authorization: server/web/pages.js pageCache) is kept to
    // revalidate. A signed-in reader's page prints their account in the bar and its boot config (role, ban reason, staff
    // abilities), so it is never kept, not even in their own browser.
    const nobody = (req, actor) => actor.kind !== 'user' && !(req.cookies && req.cookies.ov_token) && !req.get('authorization');
    const cacheOf = (req, o, actor) => o.cache
        || ((req.method === 'GET' || req.method === 'HEAD') && (o.status || 200) === 200 && nobody(req, actor) ? publicCache : 'no-store');
    async function send(req, res, o) {
        const zone = tzOf(req);
        // In another OpenVibe site's frame (../web/app-embed-pages.js), as every other page of Chat: Global's mood line and the
        // rooms lead here, and the browser said "can't open this page" instead (the owner, 12-31). The host has the bar, so the
        // page brings its own way back.
        const origins = require('../web/app-embed-pages').frameAncestorsFor(req, config);
        const back = origins ? `<nav class="ov-logs-nav ov-logs-back" aria-label="Back">${chip('/', 'arrow-left', 'Global chat')}</nav>` : '';
        o.body = `<div class="ov-logs${o.wide ? ' ov-logs-wide' : ''}"${zone ? ` data-tz="${esc(zone)}"` : ''}>${back}${o.body}</div>${SCRIPT}`;
        const actor = o.actor || await viewerOf(req).catch(() => ({ kind: 'anonymous' }));
        // o.lines: the archive lines the page shows. A person on it who said no to AI training makes the page say no
        // (./ai-training.js); the lines all stay and the page stays indexed.
        const train = o.lines ? await aiTraining.pageTrains(o.lines, { subjects: o.subjects }) : undefined;
        const html = renderPage({
            config, title: o.title, fullTitle: o.fullTitle, description: o.description,
            path: o.path, robots: o.robots, body: o.body, jsonLd: o.jsonLd, actor, wide: !!o.wide,
            inlineStyles: [CSS, ...(o.wide ? [START_CSS] : []), ...(o.styles || [])], ...(train === undefined ? {} : { train }),
            ...(origins ? { embedded: true, embedOrigins: origins } : {}),
        });
        if (train === false) noTraining(res);
        res.status(o.status || 200)
            .set('Cache-Control', origins ? 'no-store' : cacheOf(req, o, actor)).vary('Cookie')
            .set('Content-Security-Policy', contentSecurityPolicy(null, undefined, false, inlineScriptHashes(html), origins ? origins.join(' ') : "'self'"))
            .type('html').send(html);
    }
    // An address the log has nothing for: an old link, a line that was taken out, a room that left, a typo. The same words for
    // all of them, so the page never tells which it was.
    const notFound = (req, res, what) => send(req, res, {
        status: 404, title: 'Oops, not in the chat log', path: req.path, robots: 'noindex, follow',
        description: 'That page is not in the public chat log, or not anymore.',
        body: `<div class="ov-logs-oops"><div class="ov-logs-oops-lines" aria-hidden="true"><i></i><i></i><i></i></div>`
            + `<h1>Oops, this one isn’t here anymore</h1><p class="ov-logs-sub">${esc(what)} isn’t in the public chat log. It may have been removed, or it was never in it. Private messages are never here.</p>`
            + `<div class="ov-logs-acts">${chip('/logs', 'list', 'All chat logs')}${chip('/logs/search', 'search', 'Search the logs')}${chip('/', 'chat', 'Global chat')}</div></div>`,
    });

    const chip = (href, glyph, label, after = false) => `<a class="ov-logs-chip" href="${esc(href)}">${after ? '' : `${icon(glyph)} `}${esc(label)}${after ? ` ${icon(glyph)}` : ''}</a>`;
    const dayNav = (base, day, nextCursor, tz = null) => `<nav class="ov-logs-nav" aria-label="More">`
        + (nextCursor ? chip(`${base}/${day}?cursor=${encodeURIComponent(nextCursor)}${tz ? `&tz=${encodeURIComponent(tz)}` : ''}`, 'arrow-down', 'More of this day') : '')
        + chip(`/logs${tzQuery(tz)}`, 'list', 'All chat logs') + '</nav>';
    // One control for the day: the day as a button that opens openvibe-shared's picker (OpenVibePicker) on the days with lines,
    // and an arrow on each side to the nearest day before and after that has lines. The arrows are links, so they work without
    // script; the button waits disabled until the picker is there.
    const dayWords = (day) => (day.slice(0, 4) === todayUtc().slice(0, 4) ? dayTitle(day).replace(/, \d{4}$/, '') : dayTitle(day));
    const step = (base, to, tz, rel, glyph, words) => (to
        ? `<a class="ov-logs-chip ov-logs-step" href="${esc(`${base}/${to}${tzQuery(tz)}`)}" rel="${rel}" aria-label="${esc(`${words}: ${dayWords(to)}`)}" title="${esc(dayWords(to))}">${icon(glyph)}</a>`
        : `<span class="ov-logs-chip ov-logs-step" aria-disabled="true" title="${esc(`No ${words.toLowerCase()}`)}">${icon(glyph)}</span>`);
    const dayPick = (base, day, near, tz) => `<nav class="ov-logs-daypick" aria-label="Days">`
        + step(base, near.prev, tz, 'prev', 'arrow-left', 'Day before with lines')
        + `<button type="button" class="ov-logs-chip" disabled data-ov-days="${esc(`/logs/days${base.slice(5)}`)}" data-base="${esc(base)}" data-day="${esc(day)}" data-q="${esc(tzQuery(tz))}" aria-label="${esc(`${dayWords(day)}. Pick another day`)}">${icon('calendar')} <span>${esc(dayWords(day))}</span></button>`
        + step(base, near.next, tz, 'next', 'arrow-right', 'Day after with lines') + `</nav>${DAY_SCRIPT}`;
    // The nearest days with lines on each side of a day, through the same rules as the page (archive.days).
    const nearDays = async (scopeOpts, day) => {
        const [prev, next] = await Promise.all([
            archive.days(scopeOpts, { from: day, dir: 'desc', limit: 1 }),
            archive.days(scopeOpts, { from: shiftDay(day, 1), until: shiftDay(todayUtc(), 1), dir: 'asc', limit: 1 }),
        ]);
        return { prev: prev[0] || null, next: next[0] || null };
    };

    // A day on Global is the whole day, as its mood line promises ("Full day"): the mood in full (today's), what happened, and
    // the lines. Few write in Global itself; on a day nobody did, the lines are those of every public chat (rooms, streams, relayed channels), not an empty page.
    const lineTime = (at, tz) => `<time data-clock datetime="${at.toISOString()}">${esc(clockOf(at.toISOString(), tz))}</time>`;
    async function globalDay(day, tz) {
        const start = Date.parse(`${day}T00:00:00Z`), today = day === todayUtc();
        const [events, insight, own] = await Promise.all([
            require('../chat/global-timeline').dayEvents({ since: start, before: start + 86400000, limit: 60 }).catch(() => []),
            today ? require('../chat/room-insight').global().catch(() => null) : null,
            archive.messages({ scope: 'global', ...dayBounds(day), limit: 1 }),
        ]);
        const mood = insight?.state === 'ready' && insight.overview?.text ? String(insight.overview.text) : '';
        const moments = dayGroups(events, new Date(start + 86399000));
        const said = (r) => (r.count > 1 ? `${r.person} ${r.kindWords[0]} ${r.count} ${r.kindWords[1]}` : r.label);
        const href = (r) => (/^(?:\/(?![/\\])|https:\/\/)[^\\]*$/.test(r.href || '') ? r.href : null);
        return {
            own: own.messages.length > 0,
            html: (mood ? `<section class="ov-logs-mood" aria-labelledby="ov-mood"><h2 id="ov-mood">Mood</h2><p>${esc(mood)}</p></section>` : '')
                + (moments.length ? `<section class="ov-logs-moments" aria-labelledby="ov-moments"><h2 id="ov-moments">What happened</h2><ul>${moments.map((r) => `<li>${lineTime(r.at, tz)}`
                    + ` <span>${href(r) ? `<a href="${esc(href(r))}">${esc(said(r))}</a>` : esc(said(r))}${r.count > 1 || !r.detail ? '' : ` <small>${esc(r.detail)}</small>`}</span></li>`).join('')}</ul></section>` : ''),
        };
    }

    async function dayPage(req, res, { base, heading, scopeOpts, jsonLdHeadline, eyebrow = '', named = null }) {
        const day = req.params.day;
        if (!validDay(day)) return notFound(req, res, 'That date');
        const about = scopeOpts.scope === 'global' ? await globalDay(day, tzOf(req)) : null;
        const everywhere = !!about && !about.own;
        const [page, near] = await Promise.all([
            archive.messages({ ...(everywhere ? {} : scopeOpts), ...dayBounds(day), order: 'asc', limit: DAY_PAGE_ROWS, limitMax: DAY_PAGE_ROWS, cursor: one(req.query.cursor) || undefined }),
            nearDays(everywhere ? {} : scopeOpts, day),
        ]);
        // An outside channel with no public line on any day is not a page: one nobody spoke in and one taken out alike.
        if (scopeOpts.relayChannel != null && !page.messages.length && !near.prev && !near.next) return notFound(req, res, 'That channel');
        const comments = page.messages.slice(0, 50).map((m) => ({
            '@type': 'Comment', text: m.text, datePublished: isoOf(m.timestamp),
            url: `${site}/logs/m/${m.ref}`,
            author: { '@type': 'Person', name: authorLabel(m.author) },
        }));
        const tz = tzOf(req);
        // An outside channel is a number; its name comes with the lines (the newest one of this page).
        const last = page.messages[page.messages.length - 1], called = (named && last && named(last)) || heading;
        const robots = page.messages.length && !everywhere ? 'index, follow' : 'noindex, follow';
        const linked = prose(page.messages, robots);
        const list = page.messages.length ? { html: messageList(page.messages, { tz, ...(everywhere ? {} : { place: placeOf(page.messages[0]).key }), texts: linked.texts }), mentions: linked.mentions }
            : { html: '<p class="ov-logs-empty">No public archived messages this day.</p>', mentions: [] };
        return send(req, res, {
            title: `${called} — ${dayTitle(day)}`, path: `${base}/${day}`, robots,
            description: `${heading} on ${day}, from the public OpenVibe.Chat archive: ${page.messages.length ? `the day's messages, oldest first` : 'no archived messages this day'}.`,
            lines: page.messages,
            jsonLd: [{
                '@context': 'https://schema.org', '@type': 'DiscussionForumPosting',
                headline: jsonLdHeadline || `${heading} — ${day}`, url: `${site}${base}/${day}`,
                datePublished: `${day}T00:00:00.000Z`, inLanguage: 'en',
                author: { '@type': 'Organization', name: 'OpenVibe.Chat', url: site },
                ...(comments.length ? { comment: comments } : {}),
                ...(list.mentions.length ? { mentions: linker.jsonLd(list.mentions) } : {}),
            }],
            body: (eyebrow ? `<p class="ov-logs-eyebrow">${eyebrow}</p>` : '') + `<h1>${esc(called)}</h1>`
                + dayPick(base, day, near, tz)
                + (about ? about.html : '')
                + (everywhere && page.messages.length ? `<h2 class="ov-logs-every">Every public chat this day</h2>` : '')
                + `<p class="ov-logs-sub">Oldest first. ${zoneNote(tz)}</p>`
                + list.html
                + dayNav(base, day, page.nextCursor, tz)
                // A quiet way in for the channel's owner, where a room code can prove it (config.logsMine.rooms).
                + (scopeOpts.relayChannel != null && proves(scopeOpts.platform, 'channel') && mineOpen && config.logsMine.rooms
                    ? `<p class="ov-logs-sub"><a href="${esc(`/logs/mine?${new URLSearchParams({ kind: 'room', platform: scopeOpts.platform })}`)}">Is this your channel?</a></p>` : ''),
        });
    }

    // The start page: one search box, where as one row of chips, the newest public lines at once (in this answer, the next
    // ones as the end comes near) and every place with public lines. Everything on it is read through the archive's rules.
    const whereOpts = (v) => (v === 'openvibe' ? { native: true } : v ? { platform: v } : {});
    const countWords = (p) => (p.today ? `${p.today} today · ${p.week} this week` : `${p.week} this week`);
    const shortCount = (p) => (p.today ? `${p.today} today` : `${p.week} this week`);
    router.get('/logs', wrap(async (req, res) => {
        const tz = tzOf(req), where = whereOf(String(one(req.query.platform) || '')), cursor = one(req.query.cursor) || undefined;
        const [page, places, seen] = await Promise.all([
            archive.messages({ ...whereOpts(where), order: 'desc', limit: START_LINES, cursor }),
            archive.places(),
            platforms.seen(require('../db/database')),
        ]);
        const at = (w, extra = {}) => { const q = new URLSearchParams({ ...(w ? { platform: w } : {}), ...(tz ? { tz } : {}), ...extra }).toString(); return `/logs${q ? `?${q}` : ''}`; };
        const linked = prose(page.messages, where || cursor ? 'noindex, follow' : 'index, follow');
        const chips = whereChoices(seen, where).map(([v, label]) => `<a class="ov-logs-chip" href="${esc(at(v))}"${v === where ? ' aria-current="true"' : ''}>${esc(label)}</a>`).join('');
        const placeRow = (p) => {
            const mark = p.kind === 'relay' ? platformMark(p.platform) : icon(p.kind === 'global' ? 'globe' : p.kind === 'channel' ? 'video' : 'hash');
            // The row shows the lines today; the week is in its tooltip, and the whole count is what a screen reader hears.
            const label = `${mark} <b>${bars(esc(p.name || platformName(p.platform)))}</b> <span>${esc(countWords(p))}</span><small aria-hidden="true">${esc(shortCount(p))}</small>`;
            const tip = ` title="${esc(countWords(p))}"`;
            return `<li>${p.base ? `<a href="${esc(`${p.base}/${p.newest.slice(0, 10)}${tzQuery(tz)}`)}"${tip}>${label}</a>` : `<p${tip}>${label}</p>`}</li>`;
        };
        return send(req, res, {
            // Another chip or an older page is the same page further on: it names /logs as its address and stays out of the index.
            fullTitle: 'Chat logs archive', path: '/logs', robots: where || cursor ? 'noindex, follow' : 'index, follow', wide: true, lines: page.messages,
            description: 'The public OpenVibe.Chat archive: global chat and public rooms, searchable and crawlable. Private messages and removed messages are never here.',
            body: `<div class="ov-logs-start"><header class="ov-logs-top"><h1>Chat logs</h1>`
                + `<p class="ov-logs-sub">Every public line from OpenVibe and the chats it relays, newest first. <a class="ov-logs-quiet" href="/settings">Take out your own lines</a></p>`
                + `<form class="ov-logs-one" method="get" action="/logs/search${esc(where ? `?platform=${where}` : '')}" role="search">`
                + (where ? `<input type="hidden" name="platform" value="${esc(where)}">` : '') + (tz ? `<input type="hidden" name="tz" value="${esc(tz)}">` : '')
                + `<input type="search" name="q" aria-label="Search the logs" placeholder="Search words or a name" data-ov-searchbox="/logs/suggest" data-ov-examples="${esc(SEARCH_EXAMPLES.join('|'))}" required>`
                + `<button type="submit" class="ov-logs-chip">${icon('search')} Search</button></form>`
                + `<nav class="ov-logs-where" aria-label="Where" data-ov-scroll="strip">${chips}</nav></header>`
                + `<section class="ov-logs-now" aria-label="The newest lines">`
                + (page.messages.length ? messageList(page.messages, { tz, texts: linked.texts }) : '<p class="ov-logs-empty">No public lines here yet.</p>')
                + (page.nextCursor ? `<nav class="ov-logs-nav">${chip(at(where, { cursor: page.nextCursor }), 'arrow-down', 'Older lines').replace('<a ', '<a data-more rel="next" ')}</nav>` : '')
                + `</section><aside class="ov-logs-places" aria-labelledby="ov-logs-rooms"><h2 id="ov-logs-rooms">${icon('chat')} Rooms</h2>`
                + (places.length ? `<ul class="ov-logs-rooms">${places.map(placeRow).join('')}</ul>` : '<p class="ov-logs-sub">No public rooms this week.</p>')
                + `</aside></div>${MORE_SCRIPT}`,
        });
    }));

    // What the one search box offers under itself as you type (openvibe-shared ov-searchbox): a name that has public lines as
    // "Everything NAME said" (the archive's own person read, so only a name the log shows), and the words as a search.
    // The answer never says the typed words back: the box shows them itself, and nothing the asker sent comes back as text.
    router.get('/logs/suggest', wrap(async (req, res) => {
        const q = String(one(req.query.q) || '').trim().slice(0, 80);
        res.set('Cache-Control', 'no-store');
        if (q.length < 2) return res.json({ sections: [] });
        const who = await archive.person(q);
        const name = ['account', 'relay'].includes(who.kind) && !String(who.displayName || '').includes(BAR) ? who.displayName : null;
        const href = name && `${personPath(who.kind === 'account' && who.subjectId ? who.subjectId : q)}${who.kind === 'relay' && who.platform ? `?platform=${encodeURIComponent(who.platform)}` : ''}`;
        return res.json({ sections: [
            ...(name ? [{ id: 'people', label: 'People', items: [{ label: `Everything ${name} said`, url: href, icon: 'person' }] }] : []),
            { id: 'words', label: 'Words', items: [{ label: 'Search the lines for these words', url: `/logs/search?q=${encodeURIComponent(q)}`, icon: 'search' }] },
        ] });
    }));

    // Every place with day pages: its day pages at /logs<path>/:day, and the days it has lines at /logs/days<path> (what the
    // day picker shows). A place answers null when its address names nothing (an unknown platform).
    const lower = (req, k) => String(req.params[k] || '').toLowerCase();
    // Every platform of the list by its one id, and one a newer Live sent that is not listed yet once the log has a line of it.
    const relayOf = async (req) => {
        const p = lower(req, 'platform');
        if (listed(p)) return p;
        return platforms.canon(p, { unknown: true }) === p && (await platforms.seen(require('../db/database'))).includes(p) ? p : null;
    };
    const PLACE_PAGES = [
        ['/global', () => ({ base: '/logs/global', heading: 'Global chat', scopeOpts: { scope: 'global' } })],
        // 12-19 (the owner): public chat from outside platforms, logged where it was sent, banned or hidden senders included
        ['/relay/:platform', async (req) => { const plat = await relayOf(req); return plat && { base: `/logs/relay/${plat}`, heading: `${platformName(plat)} chat`, scopeOpts: { scope: 'relay', platform: plat } }; }],
        ['/relay/:platform/:channel', async (req) => { const plat = await relayOf(req), ch = String(req.params.channel || '').slice(0, 200); return plat && {
            base: `/logs/relay/${plat}/${encodeURIComponent(ch)}`, heading: `${platformName(plat)} channel ${ch}`, eyebrow: `${platformMark(plat)} ${esc(platformName(plat))}`,
            named: (m) => m.relayChannel && m.relayChannel.name, scopeOpts: { scope: 'relay', platform: plat, relayChannel: ch } }; }],
        ['/rooms/:room', (req) => ({ base: `/logs/rooms/${encodeURIComponent(lower(req, 'room'))}`, heading: `Room ${lower(req, 'room')}`, scopeOpts: { scope: 'room', roomSlug: lower(req, 'room'), standalone: true } })],
        ['/rooms/:server/:room', (req) => ({ base: `/logs/rooms/${encodeURIComponent(lower(req, 'server'))}/${encodeURIComponent(lower(req, 'room'))}`, heading: `Room ${lower(req, 'room')}`, scopeOpts: { scope: 'room', serverSlug: lower(req, 'server'), channelSlug: lower(req, 'room') } })],
        ['/@:name', (req) => ({ base: `/logs/@${encodeURIComponent(req.params.name)}`, heading: `Channel @${req.params.name}`, scopeOpts: { scope: 'channel', channel: req.params.name } })],
    ];
    for (const [path, placeFor] of PLACE_PAGES) {
        router.get(`/logs${path}/:day`, wrap(async (req, res) => {
            const place = await placeFor(req);
            return place ? dayPage(req, res, place) : notFound(req, res, 'That platform');
        }));
        // The place's first and latest day with lines, and the days with lines around ?around= (a day; today when it is not
        // one), newest first: its month and one on each side, `from` to `to`. Never kept, like the pages.
        router.get(`/logs/days${path}`, wrap(async (req, res) => {
            res.set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex');
            const place = await placeFor(req);
            if (!place) return res.status(404).json({ error: 'not_found' });
            const today = todayUtc(), tomorrow = shiftDay(today, 1);
            const [[first = null], [last = null]] = await Promise.all([
                archive.days(place.scopeOpts, { from: '2000-01-01', until: tomorrow, dir: 'asc', limit: 1 }),
                archive.days(place.scopeOpts, { from: tomorrow, dir: 'desc', limit: 1 }),
            ]);
            const asked = String(one(req.query.around) || '');
            let around = validDay(asked) && asked < today ? asked : today;
            if (first && around < first) around = first;
            const from = monthStart(around, -1), until = monthStart(around, 2) < tomorrow ? monthStart(around, 2) : tomorrow;
            const days = first ? (await archive.days(place.scopeOpts, { from, until, dir: 'asc', limit: DAYS_WINDOW_MAX })).reverse() : [];
            return res.json({ today, first, last, from, to: shiftDay(until, -1), days });
        }));
    }

    router.get('/logs/u', (req, res) => {
        // Asked for in Markdown (/logs/u.md?name=…, ?format=markdown): the Markdown form of the page it lands on, as the layer
        // names a page's (a trailing slash, a ".md" name's, becomes ".md": /logs/u/notes.md/ → /logs/u/notes.md.md).
        const md = (path) => (req.lookupMarkdown ? `${path.replace(/\/$/, '')}.md` : path);
        // A repeated selector (?platform=kick&platform=youtube, a repeated ?name=) is its first value, as on the page it lands
        // on: before, String() of the list sent the reader to "kick,youtube", which is nobody.
        const name = String(one(req.query.name) || '').trim();
        if (!name) return res.redirect(md('/logs'));
        const platform = String(one(req.query.platform) || '').trim();
        const tz = tzOf(req);
        const qs = [platform ? `platform=${encodeURIComponent(platform)}` : '', tz ? `tz=${encodeURIComponent(tz)}` : ''].filter(Boolean).join('&');
        return res.redirect(`${md(personPath(name))}${qs ? `?${qs}` : ''}`);
    });

    router.get('/logs/u/:name', wrap(async (req, res) => {
        const name = String(req.params.name || '');
        const platform = String(one(req.query.platform) || '').trim() || null;
        const { person, messages: rows, nextCursor } = await archive.personPage(name, { platform, limit: 100, cursor: one(req.query.cursor) || undefined });
        const page = { messages: rows, nextCursor };
        const who = person.displayName || name;
        const robots = person.counts.total ? 'index, follow' : 'noindex, follow';
        return send(req, res, {
            title: `${who} in the chat archive`, path: personPath(name),
            lines: page.messages, subjects: [person.subjectId],
            robots,
            description: `${esc(who)} has ${person.counts.total} public archived message${person.counts.total === 1 ? '' : 's'} on OpenVibe.Chat.`,
            body: (person.platform ? `<p class="ov-logs-eyebrow">${platformMark(person.platform)} ${esc(platformName(person.platform))}</p>` : '')
                + `<h1>${esc(who)}</h1>`
                + `<p class="ov-logs-sub">${person.counts.total.toLocaleString('en-US')} public archived message${person.counts.total === 1 ? '' : 's'}${person.kind === 'deleted' ? ' (account deleted)' : ''}, newest first. ${zoneNote(tzOf(req))}</p>`
                + (page.messages.length ? messageList(page.messages, { tz: tzOf(req), texts: prose(page.messages, robots).texts }) : '<p class="ov-logs-empty">Nothing public is archived for this name.</p>')
                + `<nav class="ov-logs-nav" aria-label="More">`
                + (page.nextCursor ? chip(`?cursor=${encodeURIComponent(page.nextCursor)}${platform ? `&platform=${encodeURIComponent(platform)}` : ''}${tzOf(req) ? `&tz=${encodeURIComponent(tzOf(req))}` : ''}`, 'arrow-down', 'Older messages') : '')
                + chip(`/logs${tzQuery(tzOf(req))}`, 'list', 'All chat logs') + '</nav>',
        });
    }));

    // "Where this line came from" (config.logsOrigin; off: signed-in staff only). Off, the line's page is as it was before.
    const originOpen = !!(config.logsOrigin && config.logsOrigin.open);
    const originFor = (actor) => {
        const user = actor && actor.kind === 'user' ? actor.user : null;
        return originOpen || !!(user && !user.is_banned && require('../auth/permissions').can(user, 'staff.moderation.logs'));
    };
    const takenOut = (req, res, actor) => send(req, res, {
        actor, status: 404, title: 'Taken out of the log', path: req.path, robots: 'noindex, follow',
        description: 'This line was in the public chat log and was taken out.',
        body: `<h1>This line was taken out of the log</h1><p class="ov-logs-sub">It was public. Its writer or a moderator took it out, so the log no longer shows its words, who wrote it or when.</p><div class="ov-logs-acts"><a class="ov-logs-chip" href="/logs">${icon('list')} All chat logs</a></div>`,
    });
    // Where it came from: the site, the room, the time to the second, the id it was copied from; that we never edit a line;
    // and, when it is so, that a bar covers words or that its writer edited it.
    function originHtml(m, origin, place, tz) {
        const outside = m.source === 'log' ? m.relayChannel.platform : m.author.kind === 'relay' ? platformOf(m.author.platform) : null;
        const site = outside ? platformName(outside) : 'OpenVibe.Chat';
        const room = m.source === 'room' ? (origin.room ? [origin.room.server, origin.room.name].filter(Boolean).join(' · ') : 'A public room') : place.name;
        const zone = tz || 'UTC';
        const id = (ref) => `message <code>${esc(ref)}</code> on OpenVibe.Chat`;
        const notKept = outside ? ` We did not keep ${esc(platformName(outside))}'s own id for it.` : '';
        const from = m.source !== 'log' ? `The ${id(m.ref)}.${notKept}`
            : origin.copiedFrom ? `The ${id(origin.copiedFrom)}.${notKept}` : `${notKept.trim()} In this log it is <code>${esc(m.ref)}</code>.`;
        const row = (k, v) => `<div><dt>${k}</dt><dd>${v}</dd></div>`;
        return `<section class="ov-logs-from" aria-labelledby="where-from"><h2 id="where-from">${icon('history')} Where this line came from</h2><dl>`
            + row('Site', esc(site)) + row('Room', bars(esc(room)))
            + row('Sent', `<time datetime="${esc(isoOf(m.timestamp))}">${esc(exactWords(m.timestamp, tz))} ${esc(zone)}</time>`)
            + row('Copied from', from) + '</dl>'
            + '<p><b>We never edit a line.</b> You see it as it came to us.</p>'
            + (origin.covered ? '<p>Some words are covered with a black bar: they are private, like a real name or an address. Nothing else is changed.</p>' : '')
            + (m.editedAt ? `<p>Its writer edited it on <time datetime="${esc(isoOf(m.editedAt))}">${esc(exactWords(m.editedAt, tz))} ${esc(zone)}</time>. You see the last version.</p>` : '')
            + '</section>';
    }

    router.get('/logs/m/:ref', wrap(async (req, res) => {
        const found = await archive.message(req.params.ref, { context: 10, origin: true });
        if (!found) {
            const viewer = await viewerOf(req).catch(() => ({ kind: 'anonymous' }));
            if (await goneRef(req.params.ref)) return gonePart(req, res);
            return originFor(viewer) && await archive.removed(req.params.ref) ? takenOut(req, res, viewer) : notFound(req, res, 'That message');
        }
        const m = found.message;
        const where = m.source === 'room' ? 'room message' : m.scope === 'global' ? 'global chat message' : 'channel chat message';
        // The answer to a removal request sits in the removal section: the redirect lands there (#request-removal),
        // so a note at the top of the page would be off screen and the form would look unanswered.
        const answers = {
            requested: 'Removal request received. A moderator will review it.',
            reviewed: 'A moderator already reviewed this message and kept it up.',
            error: 'Could not send that request. Check the reason and note, then try again.',
        };
        // Own keys only: ?removal=constructor or __proto__ is not an answer.
        const said = typeof req.query.removal === 'string' && Object.hasOwn(answers, req.query.removal) ? answers[req.query.removal] : '';
        const note = said ? `<p class="ov-logs-note" role="status">${said}</p>` : '';
        const tz = tzOf(req);
        const named = prose([m], 'index, follow').mentions; // the line's own terms, not its neighbours'
        const around = [...found.before, m, ...found.after];
        const place = placeOf(m, tz), who = authorLabel(m.author), by = authorHref(m.author, tz);
        const quoted = m.text.length > 110 ? `${m.text.slice(0, 107).trimEnd()}…` : m.text;
        // "It is mine" on a relayed line that can prove itself opens /logs/mine with the name filled in; the other reasons stay a request.
        const actor = await viewerOf(req).catch(() => ({ kind: 'anonymous' }));
        const own = mineFor(actor) && m.author.kind === 'relay' && proves(platformOf(m.author.platform)) && !String(m.author.name).includes(BAR)
            ? `/logs/mine?${new URLSearchParams({ platform: platformOf(m.author.platform), name: String(m.author.name).replace(/^\[[^\]]{1,20}\] /, ''), ref: m.ref })}` : null;
        const reasons = [['mine', 'It is mine'], ['about_me', 'It is about me'], ['private', 'It has private information'], ['illegal', 'It is illegal']].filter(([v]) => !own || v !== 'mine');
        const removalForm = `<details class="ov-logs-removal" id="request-removal"${req.query.removal ? ' open' : ''}><summary>${icon('flag')} Request removal</summary>`
            + note + (own ? `<div class="ov-logs-acts" style="margin:0 0 1rem">${chip(own, 'user', 'It is mine: take it out myself')}</div>` : '')
            + `<p class="ov-logs-sub">Ask a moderator to remove this public message from the archive. Anons and relayed names can use this too: say why it should come down.</p>`
            + `<form class="ov-logs-form" method="post" action="/logs/m/${esc(m.ref)}/request-removal">${tz ? `<input type="hidden" name="tz" value="${esc(tz)}">` : ''}`
            + `<fieldset class="ov-logs-pick wide"><legend>Reason</legend>${reasons.map(([v, t], i) => `<label><input type="radio" name="reason" value="${v}"${i ? '' : ' checked'}>${t}</label>`).join('')}</fieldset>`
            + `<label class="f wide">Note (optional) <input type="text" name="note" maxlength="500"></label>`
            + `<button type="submit">Send removal request</button></form></details>`;
        return send(req, res, {
            actor, title: `${who}: “${quoted}”`, path: `/logs/m/${m.ref}`, robots: 'index, follow',
            lines: around,
            description: `A public ${where}${place.platform ? ` in ${place.name} on ${platformName(place.platform)}` : ''}, ${whenWords(m.timestamp, tz)}${tz ? '' : ' UTC'}, with the chat around it.`,
            jsonLd: [{
                '@context': 'https://schema.org', '@type': 'Comment', text: m.text,
                datePublished: isoOf(m.timestamp), url: `${site}/logs/m/${m.ref}`,
                author: { '@type': 'Person', name: who },
                ...(named.length ? { mentions: linker.jsonLd(named) } : {}),
            }],
            body: `<h1 class="ov-logs-vh">A line by ${esc(who)}</h1>`
                + `<figure class="ov-logs-quote"><figcaption class="ov-logs-by"><b>${by ? `<a href="${esc(by)}">${esc(who)}</a>` : esc(who)}</b>`
                + `<span>${placeHtml(place)} · <time data-when datetime="${esc(isoOf(m.timestamp))}">${esc(whenWords(m.timestamp, tz))}${tz ? '' : ' UTC'}</time></span></figcaption>`
                + `<blockquote${m.text.length > 110 ? ' class="long"' : ''}>${bars(esc(m.text))}</blockquote>`
                + `<div class="ov-logs-acts"><button class="ov-logs-chip" type="button" data-copy="${esc(`${site}/logs/m/${m.ref}`)}" hidden>${icon('link')} <span>Copy link</span></button>`
                + (by ? chip(by, 'user', `Everything from ${who}`) : '') + (place.href ? chip(place.href, 'calendar', 'The whole day') : '') + '</div></figure>'
                + (originFor(actor) ? originHtml(m, found.origin, place, tz) : '')
                + `<h2>${icon('chat')} The chat around it</h2>`
                + messageList(around, { tz, place: place.key, target: m.ref, texts: prose(around, 'index, follow').texts })
                + `<p class="ov-logs-sub" style="margin-top:1rem">${zoneNote(tz)}</p>`
                + removalForm,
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
        // One request per message: a repeat after a moderator's decline is not queued again, so say so.
        const answer = out.duplicate && out.status && out.status !== 'open' ? 'reviewed' : 'requested';
        return res.redirect(303, `/logs/m/${encodeURIComponent(shownRef)}?removal=${answer}${tzQs}#request-removal`);
    }));

    router.get('/logs/search', wrap(async (req, res) => {
        const q = String(req.query.q || '');
        const scope = ['global', 'room'].includes(req.query.in) ? req.query.in : null;
        const from = String(req.query.from || '').trim() || null;
        const platform = String(one(req.query.platform) || '').trim() || null;
        const after = String(req.query.after || '').trim() || null;
        const before = String(req.query.before || '').trim() || null;
        // A day that is not a day says so, instead of "no messages match".
        const badDay = timeBound(after, 'after') === undefined || timeBound(before, 'before') === undefined;
        const page = q.trim() && !badDay
            ? await archive.search({ q, scope, person: from, ...(platform === 'openvibe' ? { native: true } : { platform }), after, before, order: 'desc', limit: 50, cursor: req.query.cursor || undefined })
            : { messages: [], nextCursor: null };
        // The one box takes names too: a name the log shows is offered as its person's page above what was said.
        const who = q.trim() && !from && !badDay ? await archive.person(q.trim()) : null;
        const named = who && ['account', 'relay'].includes(who.kind) && !String(who.displayName || '').includes(BAR)
            ? `<div class="ov-logs-acts">${chip(`${personPath(who.kind === 'account' && who.subjectId ? who.subjectId : q.trim())}${who.kind === 'relay' && who.platform ? `?platform=${encodeURIComponent(who.platform)}` : ''}`, 'user', `Everything ${who.displayName} said`)}</div>` : '';
        const tz = tzOf(req);
        const tzParam = tz ? { tz } : {};
        const more = page.nextCursor
            ? `<nav class="ov-logs-nav">${chip(`?${new URLSearchParams({ q, ...(scope ? { in: scope } : {}), ...(from ? { from } : {}), ...(platform ? { platform } : {}), ...(after ? { after } : {}), ...(before ? { before } : {}), ...tzParam, cursor: page.nextCursor }).toString()}`, 'arrow-down', 'More results')}</nav>` : '';
        return send(req, res, {
            title: q.trim() ? `Search: ${q.trim()}` : 'Search the chat archive', path: '/logs/search', robots: 'noindex, follow',
            lines: page.messages,
            description: 'Search the public OpenVibe.Chat archive. Removed, private and opted-out messages never appear.',
            body: `<h1>Search the logs</h1>`
                + `<form class="ov-logs-form" method="get" action="/logs/search" role="search">${tz ? `<input type="hidden" name="tz" value="${esc(tz)}">` : ''}`
                + `<label class="f">Words <input type="search" name="q" value="${esc(q)}" required></label>`
                + `<label class="f">Who said it <input type="text" name="from" value="${esc(from || '')}"></label>`
                + platformPick(platform, await platforms.seen(require('../db/database')))
                + `<fieldset class="ov-logs-pick wide"><legend>On OpenVibe</legend>${[['', 'All of it'], ['global', 'Global chat'], ['room', 'Rooms']].map(([v, t]) => `<label><input type="radio" name="in" value="${v}"${(scope || '') === v ? ' checked' : ''}>${t}</label>`).join('')}</fieldset>`
                + `<label class="f">From day <input type="text" inputmode="numeric" name="after" value="${esc(after || '')}" placeholder="2026-12-01"></label>`
                + `<label class="f">To day <input type="text" inputmode="numeric" name="before" value="${esc(before || '')}" placeholder="2026-12-31"></label>`
                + `<button type="submit">Search</button></form>` + named
                + (badDay ? '<p class="ov-logs-empty" role="alert">Write each day like 2026-12-01.</p>'
                    : q.trim()
                    ? (page.messages.length ? `<h2>${icon('chat')} What was said</h2>${messageList(page.messages, { q, tz })}<p class="ov-logs-sub" style="margin-top:1rem">${zoneNote(tz)}</p>` : '<p class="ov-logs-empty">No public archived messages match. Removed, private and opted-out messages never appear here.</p>')
                    : '<p class="ov-logs-empty">Type words to search every public message in the archive.</p>')
                + more,
        });
    }));

    // The words the log covers (server/archive/blackouts.js). The list says exactly what must not be said, so only an
    // administrator reads it; for everybody else there is no such page.
    const blackouts = createBlackouts({});
    const adminOnly = (req, res, next) => viewerOf(req).then((actor) => {
        const user = actor && actor.kind === 'user' ? actor.user : null;
        if (!user || user.is_banned || !isAdmin(user)) return next('router');
        res.set('X-Robots-Tag', 'noindex, nofollow');
        return next();
    }, () => next('router'));
    const ours = (req, res, next) => {
        const origin = String(req.get('origin') || ''), from = String(req.get('sec-fetch-site') || '');
        return (origin === site || (!origin && from === 'same-origin')) ? next() : res.status(403).type('text').send('This form only works from the page itself.');
    };
    router.get('/logs/blackouts', adminOnly, wrap(async (req, res) => {
        const rows = await blackouts.list();
        const said = { added: 'Covered. Every page, the search and the open data hide it from now on.', words: `Write ${MIN} to ${MAX} characters.`, full: 'The list is full. Take something off it first.', removed: 'Uncovered.' }[req.query.done];
        return send(req, res, {
            title: 'Covered words', path: '/logs/blackouts', robots: 'noindex, nofollow', description: 'Words the public chat log covers.', cache: 'no-store',
            body: `<h1>Covered words</h1><p class="ov-logs-sub">A real name, an address, a number. The line stays in the log and these words get a black bar, wherever the log is shown or searched. Only administrators see this list.</p>`
                + (said ? `<p class="ov-logs-note" role="status">${esc(said)}</p>` : '')
                + `<form class="ov-logs-form" method="post" action="/logs/blackouts"><label class="f">Words to cover <input type="text" name="words" required minlength="${MIN}" maxlength="${MAX}" autocomplete="off"></label>`
                + `<label class="f">Why (only you see this) <input type="text" name="note" maxlength="300" autocomplete="off"></label><button type="submit">Cover it</button></form>`
                + (rows.length ? `<h2>${icon('list')} On the list</h2><ul class="ov-logs-list ov-logs-words">${rows.map((r) => `<li class="ov-logs-line"><span class="ov-logs-text">${esc(r.words)}${r.note ? `<small>${esc(r.note)}</small>` : ''}</span>`
                    + `<form method="post" action="/logs/blackouts/${r.id}/delete"><button class="ov-logs-chip" type="submit">Uncover</button></form></li>`).join('')}</ul>` : '<p class="ov-logs-empty">Nothing is covered.</p>'),
        });
    }));
    const form = express.urlencoded({ extended: false, limit: '4kb' });
    router.post('/logs/blackouts', adminOnly, ours, form, wrap(async (req, res) => {
        const b = req.body || {}, out = await blackouts.add({ words: b.words, note: b.note });
        return res.redirect(303, `/logs/blackouts?done=${out.ok ? 'added' : out.error}`);
    }));
    router.post('/logs/blackouts/:id/delete', adminOnly, ours, wrap(async (req, res) => {
        const out = await blackouts.remove(req.params.id);
        return out.ok ? res.redirect(303, '/logs/blackouts?done=removed') : notFound(req, res, 'That entry');
    }));

    // "Your lines in the log" (server/archive/mine.js): prove a relayed name with a claim code, then take its lines out.
    // Behind config.logsMine (off: signed-in staff only, everybody else gets the site's not-found page). The code is shown
    // once in the answer to the POST, never put in an address, never stored (only its hash) and never logged.
    const claims = createRelayClaims(require('../db/database'));
    const mine = createMine({ archive });
    const mineOpen = !!(config.logsMine && config.logsMine.open);
    const { can } = require('../auth/permissions');
    const staffOf = (actor) => {
        const user = actor && actor.kind === 'user' ? actor.user : null;
        return !!(user && !user.is_banned && can(user, 'staff.moderation.logs'));
    };
    const mineFor = (actor) => mineOpen || staffOf(actor);
    // "Switch the log off for this name": behind config.logsMine.logOff (off: staff only). A name already off can always
    // switch it back on, so turning the setting off never leaves somebody unable to undo their choice.
    const logOffFor = (actor, offSince) => !!(config.logsMine && config.logsMine.logOff) || staffOf(actor) || !!offSince;
    router.use('/logs/mine', (req, res, next) => viewerOf(req).then((actor) => {
        if (!mineFor(actor)) return next('router');
        res.set('X-Robots-Tag', 'noindex, nofollow');
        req.mineActor = actor;
        return next();
    }, () => next('router')));
    // Where a code proves a name, then where a person reads the request instead (the list's order), then an anon name here.
    const PLACES = [...platforms.LIST.filter((p) => p.code.name), ...platforms.LIST.filter((p) => !p.code.name && p.ask)]
        .map((p) => [p.id, p.name]).concat([['guest', 'An anon name here']]);
    function ownerOf(req, res, mint = false) {
        const user = req.mineActor && req.mineActor.kind === 'user' ? req.mineActor.user : null;
        if (user && /^usr_/.test(String(user.subject_id || ''))) return user.subject_id;
        let key = req.cookies && /^[A-Za-z0-9_-]{43}$/.test(String(req.cookies.ov_logs_key)) ? req.cookies.ov_logs_key : null;
        if (!key && mint) key = newKey();
        // The key owns a proven name for good: each visit that brings it renews its 30 days, so a key in use is never
        // dropped by the browser 30 days after it was made (the name would then belong to a key nobody holds).
        if (key) res.cookie('ov_logs_key', key, { httpOnly: true, sameSite: 'lax', secure: site.startsWith('https:'), path: '/logs/mine', maxAge: 30 * 86400e3 });
        return key ? ownerOfKey(key) : null;
    }
    const nameOf = (v) => { const n = String(v == null ? '' : v).trim(); return n && [...n].length <= 80 && !/[\x00-\x1f\x7f]/.test(n) ? n : null; };
    const minePath = (pf, name) => `/logs/mine/${pf}/${encodeURIComponent(nameKeyOf(name))}`;
    // A person's own page (their names, their lines, their AI notes) is not a public page: nothing keeps it, not even this browser.
    const mineSend = (req, res, o) => send(req, res, { actor: req.mineActor, robots: 'noindex, nofollow', path: '/logs/mine', styles: [MINE_CSS], title: 'Your lines in the log', description: 'Take your own lines out of the public chat log.', ...o, cache: 'no-store' });
    // "Your channel": a room code proves a channel on an outside platform, and its owner takes the whole channel out of the
    // public log (server/archive/room-claims.js, mine.setRoom). Behind config.logsMine.rooms (off: staff only); a channel
    // already out can always be put back.
    const rooms = require('./room-claims').createRoomClaims(require('../db/database'));
    const roomFor = (actor, offSince = null) => !!(config.logsMine && config.logsMine.rooms) || staffOf(actor) || !!offSince;
    const roomPath = (pf, ch) => `/logs/mine/room/${pf}/${encodeURIComponent(ch)}`;
    const roomWait = (pf, name) => `/logs/mine/room?${new URLSearchParams({ platform: pf, name })}`;
    // Your own OpenVibe.Live channel needs no code: the owner is the channel's user id in the live context
    // (server/live-context.js), the signed-in account's own Live id. Never a moderator, never a name that looks alike.
    // Live is asked only while the switch is open to this person. Closed, only the local copy is read: a channel that is
    // out was found there when it went out (mine.setOwnChannel), so it can still be put back, and no visit waits on Live.
    const ownChannelOf = async (actor) => {
        const user = actor && actor.kind === 'user' ? actor.user : null, uid = user ? Number(user.id) : 0;
        if (!Number.isSafeInteger(uid) || uid <= 0) return null;
        const ctx = require('../live-context');
        const ch = await (roomFor(actor) ? ctx.ensureChannelForUser(uid) : ctx.getChannelByUserId(uid)).catch(() => null);
        return ch && Number(ch.user_id) === uid ? { id: String(ch.id), name: `@${user.username}` } : null;
    };
    const OWN_MARK = `<span class="ov-logs-plat" title="OpenVibe.Live">${require('openvibe-shared/glyphs').svg('live', { size: 12, title: 'OpenVibe.Live' })}</span>`;
    const placeMark = (pf) => (pf === OWN_CHANNELS ? OWN_MARK : platformMark(pf));
    const placeName = (pf) => (pf === OWN_CHANNELS ? 'OpenVibe.Live' : platformName(pf));
    const askPerson = (ref) => ref ? chip(`/logs/m/${encodeURIComponent(ref)}#request-removal`, 'flag', 'Ask a person instead') : '';
    const issueLimit = rateLimit({ windowMs: 60 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false, message: 'Too many codes from this address, try again later' });

    // A staff decision here only clears the queue. It never grants or transfers a name.
    router.get('/logs/mine/reviews', wrap(async (req, res) => {
        if (!staffOf(req.mineActor)) return res.status(404).end();
        const rows = await claims.reviews();
        return mineSend(req, res, {
            title: 'Name proofs for review',
            body: '<h1>Name proofs for review</h1><p class="ov-logs-sub">These names have a second proof. Marking a proof reviewed does not change who holds the name.</p>'
                + (rows.length ? rows.map((r) => `<form class="ov-logs-form" method="post" action="/logs/mine/reviews/${r.id}/close"><p class="wide" data-review-name="${esc(r.name_key)}">#${r.id} · ${esc(platformName(r.platform))} · <bdi>${esc(r.name_key)}</bdi> · ${esc(r.proven_at)}</p><button type="submit">Mark reviewed</button></form>`).join('') : '<p>No proofs waiting.</p>')
                + chip('/logs/mine', 'arrow-left', 'Back'),
        });
    }));
    router.post('/logs/mine/reviews/:id/close', ours, wrap(async (req, res) => {
        if (!staffOf(req.mineActor) || !/^[1-9][0-9]{0,17}$/.test(req.params.id)) return res.status(404).end();
        await claims.closeReview(req.params.id);
        return res.redirect(303, '/logs/mine/reviews');
    }));

    router.get('/logs/mine', wrap(async (req, res) => {
        const owner = ownerOf(req, res), pf = String(req.query.platform || ''), name = nameOf(req.query.name) || '', ref = canonicalRef(req.query.ref);
        const held = owner ? await claims.listForSubject(owner) : [];
        const waiting = owner ? await claims.reviews(owner) : [];
        const chans = owner && roomFor(req.mineActor) ? await rooms.rooms(owner) : [];
        const own = await ownChannelOf(req.mineActor);
        if (own && roomFor(req.mineActor, await mine.roomOffSince(OWN_CHANNELS, own.id))) chans.unshift({ platform: OWN_CHANNELS, channel: own.id, channel_name: own.name, own: true });
        const kind = roomFor(req.mineActor) ? `<fieldset class="ov-logs-pick wide"><legend>What is yours</legend>${[['name', 'My name'], ['room', 'My channel']].map(([v, t]) => `<label><input type="radio" name="kind" value="${v}"${(req.query.kind === 'room') === (v === 'room') ? ' checked' : ''}>${t}</label>`).join('')}</fieldset>` : '';
        const said = { 'room-on': 'Your channel is back in the public log.', 'room-off': 'Your channel is out of the public log.' }[req.query.done];
        return mineSend(req, res, {
            body: `<h1>Your lines in the log</h1>${said ? `<p class="ov-logs-note" role="status">${esc(said)}</p>` : ''}<p class="ov-logs-sub">${kind ? 'Prove a name or a channel is yours, then take your own lines, or the whole channel, out of the public log.' : 'Prove a name is yours, then take your own lines out of the public log.'} You do not need an OpenVibe account.</p>`
                + (staffOf(req.mineActor) ? chip('/logs/mine/reviews', 'user', 'Review name proofs') : '')
                + waiting.map((r) => `<p class="ov-logs-note">Waiting for staff review: ${platformMark(r.platform)} <bdi>${esc(r.name_key)}</bdi></p>`).join('')
                + (held.length ? `<h2>${icon('user')} Your names</h2><ul class="ov-logs-rooms">${held.map((c) => `<li><a href="${esc(minePath(c.platform, c.name))}">${platformMark(c.platform)} ${esc(c.name)} <span>${c.verified ? 'Proven' : String(c.expires_at) > new Date().toISOString() ? 'Waiting for the code' : 'The code ran out'}</span></a></li>`).join('')}</ul>` : '')
                + (chans.length ? `<h2>${icon('hash')} Your channels</h2><ul class="ov-logs-rooms">${chans.map((c) => `<li><a href="${esc(roomPath(c.platform, c.channel))}">${placeMark(c.platform)} ${esc(c.channel_name || c.channel)} <span>${c.own ? 'Yours on OpenVibe.Live' : 'Proven'}</span></a></li>`).join('')}</ul>` : '')
                + (held.length || chans.length ? `<h2>${icon('plus')} Prove another</h2>` : '')
                + `<form class="ov-logs-form" method="post" action="/logs/mine">${ref ? `<input type="hidden" name="ref" value="${esc(ref.ref)}">` : ''}${kind}`
                + `<label class="f wide">Your name there <input type="text" name="name" value="${esc(name)}" maxlength="80" required autocomplete="off" autocapitalize="off" spellcheck="false"></label>`
                + `<fieldset class="ov-logs-pick wide"><legend>Where you chat</legend>${PLACES.map(([v, t], i) => `<label><input type="radio" name="platform" value="${v}"${(pf ? pf === v : !i) ? ' checked' : ''}>${esc(t)}</label>`).join('')}</fieldset>`
                + `<button type="submit">Get my code</button></form>`,
        });
    }));

    router.post('/logs/mine', ours, issueLimit, wrap(async (req, res) => {
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const room = b.kind === 'room' && roomFor(req.mineActor);
        const name = nameOf(b.name), pf = proves(b.platform, room ? 'channel' : 'name') ? String(b.platform) : null, ref = canonicalRef(b.ref);
        const plain = (status, h1, words) => mineSend(req, res, { status, body: `<h1>${esc(h1)}</h1><p class="ov-logs-sub">${esc(words)}</p><div class="ov-logs-acts">${askPerson(ref && ref.ref)}${chip('/logs/mine', 'arrow-left', 'Back')}</div>` });
        if (room && !pf) {
            const where = platforms.LIST.filter((p) => p.code.channel).map((p) => p.name);
            return plain(200, 'A channel there cannot be proven here', `A code works in your own ${[where.slice(0, -1).join(', '), where.slice(-1)[0]].filter(Boolean).join(' or ')} chat. Your own OpenVibe.Live channel needs none: sign in, and it is on this page.`);
        }
        if (b.platform === 'guest' || (listed(b.platform) && listed(b.platform).ask && !pf)) {
            return plain(200, 'This name cannot be proven here', b.platform === 'guest'
                ? 'An anon name is not one person: anybody can type it. Open the line and use Request removal, and a person will read it.'
                : `Two people on ${platformName(b.platform)} can have the same name, so a code cannot tell them apart yet. Open the line and use Request removal, and a person will read it.`);
        }
        if (!name || !pf) return plain(422, 'Type your name and pick where you chat', 'The name is the one people see beside your lines, up to 80 letters.');
        if (room) {
            const code = await rooms.issue({ subjectId: ownerOf(req, res, true), platform: pf, name });
            const wait = roomWait(pf, code.name);
            return mineSend(req, res, {
                body: `<h1>Type this code in your channel</h1><p class="ov-logs-sub">Type it in the chat of your own ${esc(platformName(pf))} channel, as <b>${esc(name)}</b>, in the next 30 minutes. ${esc(platformName(pf))} tells us whose channel it is, so that proves the channel is yours. For another channel, get another code. The line with the code never shows in the log.</p>`
                    + `<p class="ov-mine-code">${esc(code.code)}</p>`
                    + `<p class="ov-logs-sub">Type only a code you got on this page yourself. Whoever got the code can take your channel out of the log and put it back.</p>`
                    + `<p class="ov-logs-note" role="status" aria-live="polite" data-mine-wait="${esc(`${wait}&json=1`)}" data-mine-go="${esc(wait)}">Waiting for your code…</p>`
                    + `<div class="ov-logs-acts">${chip(wait, 'check', 'I typed it')}</div>` + MINE_SCRIPT,
            });
        }
        const out = await claims.issue({ subjectId: ownerOf(req, res, true), platform: pf, name, reviewOnConflict: true });
        if (out.review) {
            if (!out.code) return res.redirect(303, '/logs/mine');
            return mineSend(req, res, {
                body: `<h1>Ask staff to review this name</h1><p class="ov-logs-sub">This name already has a claim. Post this code as <bdi>${esc(name)}</bdi> in a ${esc(platformName(pf))} chat that OpenVibe shows within 30 minutes. When we see it, staff will get your proof. This does not transfer the name.</p>`
                    + `<p class="ov-mine-code ov-mine-review">${esc(out.code)}</p>`
                    + `<div class="ov-logs-acts">${chip('/logs/mine', 'check', 'I posted it')}</div>`,
            });
        }
        if (out.alreadyVerified) return res.redirect(303, minePath(pf, name));
        const where = platformName(pf);
        const state = `/logs/mine/state?${new URLSearchParams({ platform: pf, name })}`;
        return mineSend(req, res, {
            body: `<h1>Post this code</h1><p class="ov-logs-sub">Post it in any ${esc(where)} chat that OpenVibe shows, as <b>${esc(name)}</b>, in the next 30 minutes. Only you can write as ${esc(name)} there, so that proves the name is yours. The line with the code never shows in the log.</p>`
                + `<p class="ov-mine-code">${esc(out.code)}</p>`
                + `<p class="ov-logs-note" role="status" aria-live="polite" data-mine-wait="${esc(state)}" data-mine-go="${esc(minePath(pf, name))}">Waiting for your code…</p>`
                + `<div class="ov-logs-acts">${chip(minePath(pf, name), 'check', 'I posted it')}</div>` + MINE_SCRIPT,
        });
    }));

    router.get('/logs/mine/state', wrap(async (req, res) => {
        const pf = proves(req.query.platform) ? String(req.query.platform) : null, name = nameOf(req.query.name);
        const owner = ownerOf(req, res);
        res.set('Cache-Control', 'no-store').json({ state: pf && name && owner ? await mine.state(owner, pf, name) : 'none' });
    }));

    // Where a room code is: ?json=1 for the code page's script, else a page that says it (proven: the channel's own page).
    router.get('/logs/mine/room', wrap(async (req, res) => {
        const pf = proves(req.query.platform, 'channel') ? String(req.query.platform) : null, name = nameOf(req.query.name), owner = ownerOf(req, res);
        const st = pf && name && owner ? await rooms.state(owner, pf, name) : { state: 'none' };
        const go = st.state === 'proven' ? roomPath(pf, st.channel) : null;
        if (req.query.json) return res.set('Cache-Control', 'no-store').json({ state: st.state, ...(go ? { go } : {}) });
        if (go) return res.redirect(303, go);
        const again = `/logs/mine?${new URLSearchParams({ kind: 'room', platform: pf || '', name: name || '' })}`;
        const words = { elsewhere: ELSEWHERE, waiting: 'Your code has not come yet. It can take a minute.' }[st.state] || 'The code ran out. Get a new one.';
        return mineSend(req, res, { body: `<h1>Not proven yet</h1><p class="ov-logs-sub" role="status">${esc(words)}</p><div class="ov-logs-acts">${st.state === 'waiting' || st.state === 'elsewhere' ? chip(req.originalUrl, 'retry', 'Check again') : ''}${chip(again, 'arrow-right', 'Get a code')}</div>` });
    }));
    const roomOf = (req) => {
        const ch = String(req.params.channel || '');
        if (req.params.platform === OWN_CHANNELS) return /^[1-9][0-9]{0,15}$/.test(ch) ? { pf: OWN_CHANNELS, ch, own: true } : null;
        const pf = proves(req.params.platform, 'channel') ? req.params.platform : null;
        return pf && ch && ch.length <= 120 && !/[\x00-\x1f\x7f]/.test(ch) ? { pf, ch } : null;
    };
    // The owner's proof of the room, or null: for an OpenVibe.Live channel, that it is the signed-in account's own (and the
    // switch is open to them, or the channel is out and may always be put back).
    const roomProof = async (req, res, room) => {
        if (!room) return null;
        if (!room.own) { const owner = ownerOf(req, res); return owner ? rooms.proofOf(owner, room.pf, room.ch) : null; }
        const own = await ownChannelOf(req.mineActor);
        return own && own.id === room.ch && roomFor(req.mineActor, await mine.roomOffSince(room.pf, room.ch)) ? { channel: own.id, channel_name: own.name } : null;
    };
    router.get('/logs/mine/room/:platform/:channel', wrap(async (req, res) => {
        const room = roomOf(req);
        const proof = await roomProof(req, res, room);
        if (!proof) return notFound(req, res, 'That channel');
        const offSince = await mine.roomOffSince(room.pf, room.ch), here = roomPath(room.pf, room.ch), shown = proof.channel_name || proof.channel;
        const said = { off: 'Your channel is out of the public log.', on: 'Your channel is back in the public log.' }[req.query.done];
        return mineSend(req, res, {
            body: `<p class="ov-logs-eyebrow">${placeMark(room.pf)} ${esc(placeName(room.pf))}</p><h1>Your channel ${esc(shown)}</h1>`
                + (said ? `<p class="ov-logs-note" role="status">${esc(said)}</p>` : '')
                + `<p class="ov-logs-sub">${offSince ? `Out of the public log since ${esc(whenWords(offSince))} UTC.` : 'Every line in this channel is in the public log: yours and everybody else’s.'}</p>`
                + `<h2>${icon('eye-off')} Out of the public log</h2><ul class="ov-logs-sub"><li>What goes: every line in this channel, everybody’s, old and new. They leave the log pages, the search and the API at once. The AI reads them no more, and the AI forgets what it read there.</li>`
                + (room.own ? `<li>What stays: this is the public log only. Your live chat, the chat beside your recordings and your own streamer tools do not change.</li>` : '')
                + `<li>${room.own ? 'The lines' : 'What stays: the live chat does not change. The lines'} are kept, just not shown in public. Copies on other sites, or that people saved, cannot be called back.</li>`
                + `<li>You can put it back any time. What was said while it was out stays out.</li></ul>`
                + `<form class="ov-logs-form" method="post" action="${esc(here)}/log"><fieldset class="ov-logs-pick wide"><legend>This channel</legend>`
                + [['on', 'In the public log'], ['off', 'Out of the public log']].map(([v, t]) => `<label><input type="radio" name="log" value="${v}"${(v === 'off') === !!offSince ? ' checked' : ''}>${t}</label>`).join('')
                + `</fieldset><button type="submit">Save</button></form>`
                + `<nav class="ov-logs-nav">${chip('/logs/mine', 'arrow-left', 'Yours')}</nav>`,
        });
    }));
    router.post('/logs/mine/room/:platform/:channel/log', ours, wrap(async (req, res) => {
        const room = roomOf(req), b = req.body && typeof req.body === 'object' ? req.body : {};
        if (!room) return notFound(req, res, 'That channel');
        const here = roomPath(room.pf, room.ch);
        if ((b.log !== 'off' && b.log !== 'on') || !roomFor(req.mineActor, b.log === 'on' ? await mine.roomOffSince(room.pf, room.ch) : null)) return res.redirect(303, here);
        // Your own OpenVibe.Live channel: whose it is comes from the live context, and setOwnChannel reads it again in the write.
        const user = room.own && req.mineActor && req.mineActor.kind === 'user' ? req.mineActor.user : null;
        const out = room.own ? (user && await ownChannelOf(req.mineActor) ? await mine.setOwnChannel(user.id, room.ch, b.log === 'on') : { ok: false })
            : await mine.setRoom(ownerOf(req, res), room.pf, room.ch, b.log === 'on');
        if (!out.ok) return res.redirect(303, here);
        // Put back while the switch is closed to this person, the channel's page is gone with it (roomFor): the answer is
        // /logs/mine, saying so, never a page that answers 404.
        return res.redirect(303, await roomProof(req, res, room) ? `${here}?done=${b.log}` : `/logs/mine?done=room-${b.log}`);
    }));

    router.get('/logs/mine/:platform/:name', wrap(async (req, res) => {
        const pf = proves(req.params.platform) ? req.params.platform : null, name = nameOf(req.params.name);
        if (!pf || !name) return notFound(req, res, 'That name');
        const owner = ownerOf(req, res), key = nameKeyOf(name), here = minePath(pf, key);
        const state = owner ? await mine.state(owner, pf, key) : 'none';
        if (state !== 'proven') {
            const again = `/logs/mine?${new URLSearchParams({ platform: pf, name: key })}`;
            return mineSend(req, res, { body: `<h1>${state === 'waiting' ? 'Not proven yet' : 'Prove this name first'}</h1><p class="ov-logs-sub">${state === 'waiting' ? `Your code has not come from ${esc(key)} on ${esc(platformName(pf))} yet. It can take a minute. Lost the code? Get a new one.` : `This browser has not proven ${esc(key)} on ${esc(platformName(pf))}.`}</p><div class="ov-logs-acts">${state === 'waiting' ? chip(here, 'retry', 'Check again') : ''}${chip(again, 'arrow-right', 'Get a code')}</div>` });
        }
        const [{ messages: rows, nextCursor }, done, info, offSince] = [await mine.lines(pf, key, { cursor: req.query.cursor || undefined }), await mine.batches(owner, pf, key), await mine.person(pf, key), await mine.logOffSince(pf, key)];
        const n = Math.max(0, Number(req.query.n) || 0), lines = (k) => `${k} line${k === 1 ? '' : 's'}`;
        const said = { out: `Took out ${lines(n)}. You can put ${n === 1 ? 'it' : 'them'} back for a day.`, back: `Put back ${lines(n)}.`, none: 'Nothing was taken out. Pick a line first.',
            off: 'The log is off for this name.', on: 'The log is back on for this name.', notes: 'Saved who reads your AI notes.' }[req.query.done];
        const logSwitch = !logOffFor(req.mineActor, offSince) ? '' : `<h2>${icon(offSince ? 'eye-off' : 'eye')} New lines</h2><form class="ov-mine-log" method="post" action="${esc(here)}/log">`
            + `<p>${offSince ? `The log is off for ${esc(key)} since ${esc(whenWords(offSince))} UTC. What you say now stays out of it. If you switch it back on, what you said while it was off still stays out, and your lines in Global chat go back in the log ${LOG_OFF_SETTLE_MIN} minutes later, so a copy that comes late stays out too.` : `What you say as ${esc(key)} goes in the public log. Switch it off and what you say from now on stays out of it.`}</p>`
            + `<button class="ov-logs-chip" type="submit" name="log" value="${offSince ? 'on' : 'off'}">${icon(offSince ? 'eye' : 'eye-off')} ${offSince ? 'Switch the log back on' : 'Switch the log off for this name'}</button></form>`;
        return mineSend(req, res, {
            body: `<p class="ov-logs-eyebrow">${platformMark(pf)} ${esc(platformName(pf))}</p><h1>Your lines as ${esc(key)}</h1>`
                + `<p class="ov-logs-sub">${lines(info.counts.total)} in the public log. A line you take out leaves the log pages, the search and the sitemap at once.</p>`
                + (said ? `<p class="ov-logs-note" role="status">${esc(said)}</p>` : '')
                + logSwitch
                + (done.length ? `<h2>${icon('history')} Taken out today</h2><ul class="ov-mine-undo">${done.map((d) => `<li><form method="post" action="${esc(here)}/undo"><input type="hidden" name="batch" value="${esc(d.batch)}"><span>${lines(d.count)}, ${esc(whenWords(d.at))} UTC</span><button class="ov-logs-chip" type="submit">Put back</button></form></li>`).join('')}</ul>` : '')
                + (rows.length ? `<form method="post" action="${esc(here)}/remove"><ul class="ov-logs-list">${rows.map((m) => `<li><label class="ov-mine-pick"><input type="checkbox" name="ref" value="${esc(m.ref)}"><time class="ov-logs-at" datetime="${esc(isoOf(m.timestamp))}">${esc(dayChip(isoOf(m.timestamp).slice(0, 10)))}</time><span class="ov-logs-text">${bars(esc(m.text))}</span></label></li>`).join('')}</ul>`
                    + `<div class="ov-logs-acts"><button class="ov-logs-chip" type="submit">Take out the ones I picked</button><button class="ov-logs-chip" type="submit" name="all" value="1">Take out all ${lines(info.counts.total)}</button></div></form>`
                    : '<p class="ov-logs-empty">None of your lines are in the public log.</p>')
                + await notesSection(pf, key, here)
                + `<nav class="ov-logs-nav">${nextCursor ? chip(`${here}?cursor=${encodeURIComponent(nextCursor)}`, 'arrow-down', 'Older lines') : ''}${chip('/logs/mine', 'arrow-left', 'Your names')}</nav>`,
        });
    }));

    // Your AI notes for a proven name (server/ai/relay-notes.js): what the AI wrote about it, and who reads that. Only the
    // owner reaches this. A failed lookup says so and offers no choice, never one of the three.
    const NOTES = [['public', 'Public'], ['private', 'Private: only I see them'], ['off', 'Off']];
    async function notesSection(pf, key, here) {
        let choice = null, text = '';
        try {
            choice = await relayNotes.visibility(pf, key);
            const ru = await require('../db/database').getRelayUser(pf, key);
            const notes = ru ? await require('../ai/chat-ai').getRelayUserInsight(ru.id) : null;
            text = notes ? notes.overview_alltime || notes.overview_24h || '' : '';
        } catch (err) { console.warn('[Logs] AI notes lookup failed:', err.message); }
        const head = `<h2>${icon('brain')} Your AI notes</h2><p class="ov-logs-sub">What the AI writes about how you chat as ${esc(key)}. When public, search and the AI read it too.</p>`;
        if (!choice) return `${head}<p class="ov-logs-note" role="status">We could not check this right now. Try again in a minute.</p>`;
        return head + (text ? `<p class="ov-logs-note">${esc(text)}</p>` : '')
            + `<form class="ov-logs-form" method="post" action="${esc(here)}/notes"><fieldset class="ov-logs-pick wide"><legend>Who reads them</legend>`
            + NOTES.map(([v, t]) => `<label><input type="radio" name="notes" value="${v}"${v === choice ? ' checked' : ''}>${esc(t)}</label>`).join('')
            + `</fieldset><p class="ov-logs-sub wide">Public: anyone. Private: still made, shown only to you when you are signed in, gone from public places within a minute. Off: deletes them and makes no more.</p>`
            + '<button type="submit">Save</button></form>';
    }

    const mineWrite = (fn) => [ours, wrap(async (req, res) => {
        const pf = proves(req.params.platform) ? req.params.platform : null, name = nameOf(req.params.name);
        if (!pf || !name) return notFound(req, res, 'That name');
        const out = await fn(ownerOf(req, res), pf, nameKeyOf(name), req.body && typeof req.body === 'object' ? req.body : {}, req);
        if (!out.ok) return res.redirect(303, minePath(pf, name));
        return res.redirect(303, `${minePath(pf, name)}?done=${out.done}&n=${out.count}`);
    })];
    router.post('/logs/mine/:platform/:name/remove', ...mineWrite(async (owner, pf, key, b) => {
        const out = await mine.remove(owner, pf, key, { refs: [].concat(b.ref || []).map(String), all: b.all === '1' });
        return { ...out, done: out.count ? 'out' : 'none' };
    }));
    router.post('/logs/mine/:platform/:name/notes', ...mineWrite(async (owner, pf, key, b) => {
        const choice = relayNotes.CHOICES.includes(String(b.notes)) ? String(b.notes) : null;
        return { ok: !!choice && await relayNotes.setVisibility(owner, pf, key, choice), done: 'notes', count: 0 };
    }));
    router.post('/logs/mine/:platform/:name/undo', ...mineWrite(async (owner, pf, key, b) => ({ ...await mine.undo(owner, pf, key, b.batch), done: 'back' })));
    router.post('/logs/mine/:platform/:name/log', ...mineWrite(async (owner, pf, key, b, req) => {
        if (b.log !== 'off' && b.log !== 'on') return { ok: false };
        // "Off" asks for the setting or staff only, never for "already off": that was read before the write, so "back on"
        // pressed at the same moment would make the way back a way to switch the log off again while the setting is off.
        if (!logOffFor(req.mineActor, b.log === 'on' ? await mine.logOffSince(pf, key) : null)) return { ok: false };
        return { ...await mine.setLog(owner, pf, key, b.log === 'on'), done: b.log };
    }));

    // The archive sitemap is visibility-sensitive: it is never retained in-process or downstream (no-store),
    // so a room going private, an opt-out or an archive removal leaves it at once. Each request builds from the
    // current publicDays snapshot; the generation/revision fence rejects any build overtaken by a removal
    // committed here or by another worker, and repeats it before answering.
    async function buildSitemap() {
        const urls = [];
        const add = (u) => { if (urls.length < SITEMAP_MAX_URLS) urls.push(u); };
        add({ loc: `${site}/logs`, changefreq: 'daily', priority: 0.8 });
        const today = todayUtc();
        const days = await archive.publicDays({ since: shiftDay(today, -61), until: shiftDay(today, 1), limit: SITEMAP_MAX_URLS - 1 });
        for (const day of days.global) add({ loc: `${site}/logs/global/${day}`, lastmod: day, changefreq: 'never', priority: 0.7 });
        for (const r of days.rooms) add({ loc: `${site}/logs/rooms/${encodeURIComponent(r.room)}/${r.day}`, lastmod: r.day, changefreq: 'never', priority: 0.5 });
        for (const c of days.channels) add({ loc: `${site}/logs/rooms/${encodeURIComponent(c.server)}/${encodeURIComponent(c.channel)}/${c.day}`, lastmod: c.day, changefreq: 'never', priority: 0.5 });
        for (const l of days.relays) add({ loc: `${site}/logs/relay/${encodeURIComponent(l.platform)}/${l.day}`, lastmod: l.day, changefreq: 'never', priority: 0.5 });
        return seo.sitemapXml(urls);
    }
    router.get('/logs/sitemap.xml', wrap(async (req, res) => {
        // Both GET and Express's implicit HEAD need the current origin view, never a retained XML response.
        res.type('application/xml').set('Cache-Control', 'no-store');
        while (!res.destroyed) {
            const generation = sitemapGeneration;
            const revision = await removal.sitemapRevision();
            if (generation !== sitemapGeneration) continue;
            const xml = await buildSitemap();
            const current = await removal.sitemapRevision();
            // An approval may commit during the publicDays reads, including from another Chat worker. Do not
            // serve that older snapshot; repeat against the new committed revision.
            if (generation !== sitemapGeneration || current !== revision) continue;
            return res.send(xml);
        }
    }));

    return router;
}

// The local generation also fences a build that was already in flight when this worker committed.
let sitemapGeneration = 0;
function invalidateSitemap() { sitemapGeneration++; }

module.exports = { createLogRoutes, validDay, shiftDay, dayBounds, isoOf, invalidateSitemap };
