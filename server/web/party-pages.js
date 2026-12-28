'use strict';
/**
 * openvibe.party, Watch Together's host (Party watch v1, plan R1): Chat serves it beside openvibe.chat, so a party is
 * a Chat room and its chat, socket, clock and remote already exist (server/rooms/parties.js, sync-clock.js,
 * control-lease.js).
 *
 *   GET  /                    "Start a party": one field, paste any OpenVibe link (signed in; sign-in otherwise)
 *   GET  /new?media=&title=   signed in: starts the party and 303s to /p/<slug>?k=<secret>; signed out: sign-in and
 *                             back here. `source_url` (the page it was started from) is optional, as the API's is.
 *   GET  /p/:slug?k=          the party page shell: the Shared Frame, a <main data-party="<slug>"> and the empty
 *                             regions the page's own script fills (server/rooms/parties.js keeps the data), with the
 *                             party view as JSON in #party-data. The link's secret joins the person and is never
 *                             echoed into the page.
 *   /auth/*                   sign-in with OpenVibe.Network: its own host-only session and its own redirect URI on
 *                             Chat's OAuth client (<party base>/auth/callback, in Network's seed)
 *   /shared/*, /web/*         the Frame's scripts and the site's stylesheet, the same files openvibe.chat serves
 *
 * A stranger without the link (or with a wrong secret) gets the missing-room 404, exactly as on openvibe.chat.
 */
const crypto = require('crypto');
const express = require('express');
const path = require('path');
const cache = require('openvibe-shared/cache-policy');
const seo = require('openvibe-shared/seo');
const ovServe = require('openvibe-shared/serve');
const { renderPage, contentSecurityPolicy, esc } = require('./layout');
const { createSessionRoutes } = require('./session');
const { viewerOf } = require('./pages');
const parties = require('../rooms/parties');
const radio = require('../rooms/radio');
const syncClock = require('../rooms/sync-clock');
const partyPool = require('../rooms/party-pool');
const { isOwner } = require('../auth/permissions');
const radioSource = (v) => ({ creator: 'Creator upload', creative_commons: 'Creative Commons', public_domain: 'Public domain', ai: 'AI-made music' })[v] || v;
const radioLicence = (v) => v === 'creator_grant' ? 'Creator’s permission to stream' : v === 'public_domain' ? 'Public domain mark' : v;

const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public', 'web');
const SITE = Object.freeze({ name: 'OpenVibe.Party', service: 'party', links: [{ key: 'start', label: 'Start a party', href: '/' }] });
const DESCRIPTION = 'Watch together: start a party on any OpenVibe video and everyone watches in step, with the chat beside it.';

const escJson = (value) => JSON.stringify(value).replace(/</g, '\\u003c');

/** A title out of the link someone pasted: the last path segment, or the host's name. */
function titleFromMedia(media) {
    try {
        const u = new URL(media);
        const last = decodeURIComponent((u.pathname.split('/').filter(Boolean).pop() || ''));
        const words = last.replace(/[-_]+/g, ' ').replace(/\.(mp4|webm|m3u8|mov|mkv|m4v)$/i, '').replace(/\s+/g, ' ').trim();
        return (words || `${u.hostname} party`).slice(0, 80);
    } catch { return 'Watch party'; }
}

function createPartyRoutes({ config }) {
    const router = express.Router();
    const base = String(config.party.baseUrl).replace(/\/+$/, '');
    const wsOrigin = base.replace(/^http/, 'ws');
    const partyConfig = {
        ...config,
        baseUrl: base,
        web: { ...config.web, baseUrl: base },
        oauth: { ...config.oauth, redirectUri: config.party.redirectUri, scope: config.party.scope },
    };
    const viewers = { resolve: async (req) => await viewerOf(req) };

    const hostOf = (req) => String((req.headers && req.headers.host) || '').toLowerCase().replace(/:\d+$/, '');
    const isPartyHost = (req) => hostOf(req) === config.party.host || hostOf(req) === `www.${config.party.host}`;

    const page = async (req, res, status, o) => {
        const actor = o.actor || await viewerOf(req);
        const nonce = crypto.randomBytes(16).toString('base64');
        res.status(status)
            .set('Cache-Control', cache.htmlHeaders({ private: true }))
            .set('Content-Security-Policy', contentSecurityPolicy(nonce, wsOrigin, !!o.party))
            .type('html')
            .send(renderPage({ config: partyConfig, actor, nonce, site: SITE, ...o }));
    };

    router.use('/auth', createSessionRoutes({ config: partyConfig, viewers }));
    router.use('/shared', ovServe.handler());
    router.use('/web', express.static(PUBLIC_DIR, { index: false, setHeaders(res) { res.setHeader('Cache-Control', 'public, max-age=300'); } }));

    const notice = (kind, text) => `<p class="oc-notice oc-${kind}" role="${kind === 'error' ? 'alert' : 'status'}">${esc(text)}</p>`;

    // ── OpenVibe.Video (MediaHub /api/v1/video/watchable): what a party plays for a watch page, and what to pick ──
    // A person pastes a watch page (openvibe.video/watch?v=…), not a file: Video says which file plays, its title and its
    // picture, for anything anyone with the link may watch (public or unlisted, ready, no content label). The home's
    // grid is Video's latest. Both are read from the server with a short timeout and cached a minute; Video slow or down
    // leaves the grid out and a pasted page unresolved (the person is told to try again), never a broken party.
    // A test names its own stand-in; a test that does not never reaches the real site.
    const videoUrl = () => String(process.env.CHAT_PARTY_VIDEO_URL || (process.env.NODE_ENV === 'test' ? '' : 'https://openvibe.video')).replace(/\/+$/, '');
    const PAGE_HOSTS = new Set(['openvibe.video', 'www.openvibe.video', 'openvibe.live', 'www.openvibe.live']);
    const watchCache = new Map();   // key → { at, value, seq }
    let watchSeq = 0;   // the order the questions were sent in: a slow answer never replaces one asked after it
    /**
     * Video's answer: { value } when it answered (null when it says no: its own 404 problem, code video.not_watchable,
     * the one answer for private, processing, labelled and unknown alike), or { down: true } when it did not (no answer
     * in time, a network error, a 5xx, not JSON, a 404 that is not Video's problem, a 200 that is not the answer
     * `isAnswer` names). Neither path uses an old answer: a pasted link's failure is not kept, so the next try asks
     * again; the home's grid (`keepFailure`) is left out for the minute, so a video made private while Video is down is
     * neither started nor offered from an old answer. An answer that comes back after a later question's answer was
     * kept (Video slow, then the video made private) is not kept and not used: the later answer is.
     */
    const saysNotWatchable = (body) => !!body && typeof body === 'object' && body.code === 'video.not_watchable';
    async function fromVideo(what, path, { keepFailure = false, isAnswer = () => true } = {}) {
        const at = videoUrl();
        if (!at) return { down: true };
        const key = `${at} ${what}`;
        const hit = watchCache.get(key);
        if (hit && Date.now() - hit.at < 60_000) return { value: hit.value };
        const seq = ++watchSeq;
        let value = null;
        try {
            const r = await fetch(`${at}${path}`, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(2500) });
            if (r.status === 404 && saysNotWatchable(await r.json())) value = null;
            else if (r.ok) {
                value = await r.json();
                if (!isAnswer(value)) throw new Error('Video answered something else');
            } else throw new Error(`Video answered ${r.status}`);
        } catch {
            if (!keepFailure) return { down: true };
            value = null;
        }
        const later = watchCache.get(key);
        if (later && later.seq > seq) return { value: later.value };
        if (watchCache.size > 500) watchCache.clear();
        watchCache.set(key, { at: Date.now(), value, seq });
        return { value };
    }
    const httpsOrNull = (v) => (typeof v === 'string' && /^https:\/\/[^\s"'<>]{1,2048}$/.test(v) ? v : null);
    /**
     * A watch page's party media: { page: { media, title, source_url, thumbnail_url } }, or { refused } with why:
     * 'down' (Video did not answer) or 'not_watchable' (Video says no anyone-with-the-link video is there).
     */
    async function watchablePage(url) {
        let u;
        try { u = new URL(url); } catch { return { refused: 'not_openvibe' }; }
        if (!PAGE_HOSTS.has(u.hostname.toLowerCase())) return { refused: 'not_openvibe' };
        if (u.protocol === 'http:') u.protocol = 'https:';   // a pasted http:// watch page is the same page
        if (u.protocol !== 'https:') return { refused: 'not_openvibe' };
        const page = u.toString();
        const answer = await fromVideo(`one:${page}`, `/api/v1/video/watchable?url=${encodeURIComponent(page)}`,
            { isAnswer: (b) => !!b && typeof b === 'object' && !Array.isArray(b) && typeof b.file_url === 'string' });
        if (answer.down) return { refused: 'down' };
        const item = answer.value;
        const media = item && httpsOrNull(item.file_url);
        if (!media) return { refused: 'not_watchable' };
        return { page: { media, title: String(item.title || '').slice(0, 200), source_url: httpsOrNull(item.page_url) || page, thumbnail_url: httpsOrNull(item.thumbnail_url) } };
    }
    const isWatchPage = (url) => { try { const u = new URL(url); return PAGE_HOSTS.has(u.hostname.toLowerCase()); } catch { return false; } };
    async function latestWatchable() {
        const doc = (await fromVideo('latest', '/api/v1/video/watchable/latest?limit=8', { keepFailure: true, isAnswer: (b) => !!b && typeof b === 'object' && Array.isArray(b.items) })).value;
        return (doc && Array.isArray(doc.items) ? doc.items : [])
            .filter((x) => x && httpsOrNull(x.page_url) && isWatchPage(x.page_url) && typeof x.title === 'string')
            .slice(0, 8);
    }
    /**
     * What a person asked to watch, made playable: a watch page becomes its file; a file stays as it is. Refused, it is
     * { refused } with one plain reason (REFUSED), never whether a private video is there.
     */
    async function playable({ media, title, source }) {
        if (!isWatchPage(media)) {
            try { syncClock._mediaOf(media); } catch { return { refused: 'not_openvibe' }; }
            return { media, title, source, thumb: null };
        }
        const { page, refused } = await watchablePage(media);
        if (refused) return { refused };
        return { media: page.media, title: title || page.title, source: page.source_url, thumb: page.thumbnail_url };
    }
    const REFUSED = Object.freeze({
        not_openvibe: 'That is not an OpenVibe link. Paste a video link from OpenVibe.Video.',
        down: 'OpenVibe.Video didn’t answer. Try again in a moment.',
        not_watchable: 'That video can’t be watched together. It may be private, still processing or labelled.',
    });
    const refusedTo = (res, reason) => res.redirect(303, `/?error=${encodeURIComponent(REFUSED[reason] || REFUSED.not_watchable)}`);
    const sized = (thumb, w) => {
        if (!thumb) return null;
        try { return new URL(thumb).hostname === 'openvibe.media' ? `${thumb}${thumb.includes('?') ? '&' : '?'}w=${w}&fmt=webp` : thumb; } catch { return null; }
    };
    const duration = (sec) => {
        const n = Number(sec);
        if (!(n > 0)) return '';
        const h = Math.floor(n / 3600), m = Math.floor((n % 3600) / 60), x = Math.floor(n % 60);
        return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`;
    };

    router.get('/', async (req, res) => {
        const actor = await viewerOf(req);
        const signedIn = actor.kind === 'user';
        const error = req.query.error ? notice('error', String(req.query.error).slice(0, 200)) : '';
        // null is Radio not answering, which the page names; [] is a catalogue with nothing published yet.
        const [picks, tracks] = await Promise.all([latestWatchable(), radio.catalogue().catch((err) => {
            if (err instanceof parties.PartyError && err.code === 'radio.unavailable') return null;
            throw err;
        })]);
        const mine = signedIn ? await parties.mine(actor.user, { limit: 6 }).catch(() => []) : [];
        const since = (iso) => {
            const days = Math.floor((Date.now() - Date.parse(iso)) / 86400_000);
            return days <= 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`;
        };
        const yours = mine.length ? `<section class="pty-mine" aria-labelledby="pty-mine-h">
<h2 id="pty-mine-h">Your parties</h2>
<ul class="pty-mine-list">${mine.map((x) => `<li><a href="/p/${encodeURIComponent(x.id)}"><strong>${esc(x.title)}</strong><span>${x.hosting ? 'You started it' : 'You joined'} · ${esc(since(x.started_at))}</span></a></li>`).join('')}</ul>
</section>` : '';
        // An action, not a page: /new starts a party (a guest is sent to sign in), so crawlers are told not to follow it
        // (plan-crawl-1206 e: Search Console counted 221 redirects from these links).
        const startHref = (x) => `/new?media=${encodeURIComponent(x.page_url)}&title=${encodeURIComponent(x.title)}`;
        // Two plain choices, not a dropdown (Opus's design pass): where the shared computer runs. The OpenVibe
        // choice is live only while the owner's pool has a machine; the line below it says the plain truth.
        const available = await partyPool.availability().catch(() => ({ enabled: false, machines: 0, desktops: 0, free: 0, queued: 0 }));
        const poolCanStart = available.enabled && available.machines > 0;
        const poolLine = !available.enabled
            ? 'OpenVibe computers are not on yet.'
            : available.machines === 0
                ? 'No OpenVibe computer is registered yet.'
                : available.free > 0
                    ? `${available.free} of ${available.desktops} OpenVibe computer${available.desktops === 1 ? '' : 's'} free.`
                    : `All ${available.desktops} OpenVibe computer${available.desktops === 1 ? '' : 's'} busy${available.queued ? ` · ${available.queued} in line` : ''}.`;
        const desktopStart = signedIn ? `<form class="pty-desktop-start" method="get" action="/new">
<h2 class="pty-start-h">Start a shared computer</h2>
<div class="pty-host-choice">
<button type="submit" name="desktop" value="link" class="pty-host"><strong>On my computer</strong><span>Free. Runs in the Link app on your computer.</span></button>
<button type="submit" name="desktop" value="openvibe" class="pty-host"${poolCanStart ? '' : ' disabled'} aria-describedby="pty-openvibe-availability"><strong>On OpenVibe</strong><span id="pty-openvibe-availability">${esc(poolLine)}</span></button>
</div>
</form>` : `<p class="pty-cta"><a class="oc-button" href="/auth/login?next=%2F">Sign in to start a shared computer</a></p>`;
        const start = signedIn
            ? `<form class="pty-paste" method="get" action="/new">
<label for="party-media">Paste a video link</label>
<div class="pty-paste-row"><input id="party-media" name="media" type="url" inputmode="url" autocomplete="off" required placeholder="https://openvibe.video/watch?v=…"><button type="submit" class="oc-button">Start a party</button></div>
<p class="pty-hint">A recording, a clip or an upload on OpenVibe.Video, or a video file on OpenVibe.</p>
</form>`
            : '';
        const grid = picks.length ? `<section class="pty-pick" aria-labelledby="pty-pick-h">
<h2 id="pty-pick-h">Pick something to watch</h2>
<ul class="pty-grid">${picks.map((x) => `<li class="pty-card"><a href="${esc(startHref(x))}" rel="nofollow">
<span class="pty-thumb">${sized(x.thumbnail_url, 480) ? `<img src="${esc(sized(x.thumbnail_url, 480))}" alt="" loading="lazy" decoding="async">` : '<span class="pty-thumb-none" aria-hidden="true"></span>'}${duration(x.duration_s) ? `<span class="pty-dur">${esc(duration(x.duration_s))}</span>` : ''}<span class="pty-go" aria-hidden="true">Watch together</span></span>
<span class="pty-title">${esc(x.title)}</span>
${x.channel ? `<span class="pty-by">@${esc(String(x.channel).slice(0, 40))}</span>` : ''}
</a></li>`).join('')}</ul>
<p class="pty-more"><a href="https://openvibe.video/">More on OpenVibe.Video</a>: every watch page has a Watch together button.</p>
</section>` : '';
        await page(req, res, 200, {
            actor, title: 'Watch together', path: '/', robots: 'index, follow', footer: 'full', partyHome: true,
            description: DESCRIPTION, jsonLd: [seo.jsonLd.website({ name: 'OpenVibe.Party', url: `https://${config.party.host}/`, description: DESCRIPTION })],
            body: `<header class="pty-hero">
<p class="pty-eyebrow">OpenVibe.Party</p>
<h1>Share a computer with friends</h1>
<p class="oc-lede">Open a browser or music service together. Everyone sees and hears the same desktop, with one remote and a chat.</p>
${error}
${desktopStart}
</header>
${yours}
<section class="pty-other" aria-labelledby="pty-other-h"><h2 id="pty-other-h">Other ways to watch</h2>${start}</section>
<section class="pty-radio" aria-labelledby="pty-radio-h"><h2 id="pty-radio-h">OpenVibe Radio</h2><p>Listen together using music its creator has shared for streaming. Every track shows its source and licence.</p>
${!tracks ? '<p>OpenVibe Radio is not answering right now. Its tracks show here again when it is back.</p>' : tracks.length ? `<ul class="pty-radio-list">${tracks.slice(0, 12).map((t) => `<li><div><strong>${esc(t.title)}</strong><span>${esc(t.artist)}${t.ai_made ? ' · AI-made music' : ''}</span><small>Source: ${esc(radioSource(t.source))} · <a href="${esc(t.licence_url)}">${esc(radioLicence(t.licence))}</a>${t.source_url ? ` · <a href="${esc(t.source_url)}">Original source</a>` : ''}</small></div><a class="oc-button" href="/new?radio=${encodeURIComponent(t.id)}">Listen together</a></li>`).join('')}</ul>` : '<p>No Radio tracks are published yet. Creators can mark their own audio uploads as music on OpenVibe.Download.</p>'}
<p>To listen to Spotify or YouTube Music together, start a shared computer and open the service inside it.</p></section>
${grid}
<section class="pty-how" aria-labelledby="pty-how-h">
<h2 id="pty-how-h">How it works</h2>
<ol>
<li><strong>Pick a video</strong><span>Any recording, clip or upload on OpenVibe.Video.</span></li>
<li><strong>Send the invite</strong><span>The link lets your friends in. Nobody else finds the party.</span></li>
<li><strong>Watch in step</strong><span>Whoever holds the remote plays, pauses and skips for everyone.</span></li>
</ol>
</section>`,
        });
    });

    // GET /new asks before it starts anything: a link (Watch together on a video page, or one pasted anywhere) must never
    // start a party in a signed-in person's name on its own. The page names what will play; Start is a same-origin POST.
    router.get('/new', async (req, res) => {
        const actor = await viewerOf(req);
        if (actor.kind !== 'user') return res.redirect(303, `/auth/login?next=${encodeURIComponent(req.originalUrl)}`);
        if (req.query.desktop) {
            const hosting = String(req.query.desktop);
            if (hosting !== 'link' && hosting !== 'openvibe') return res.redirect(303, '/');
            if (hosting === 'openvibe') {
                const available = await partyPool.availability().catch(() => ({ enabled: false, machines: 0, desktops: 0, free: 0, queued: 0 }));
                if (!available.enabled || available.machines === 0) return page(req, res, 503, { actor, title: 'No OpenVibe computer is available', path: '/new', robots: 'noindex, nofollow', footer: 'compact', partyHome: true,
                    body: `<section class="oc-party-confirm pty-confirm"><h1>${available.enabled ? 'No OpenVibe computer is registered yet' : 'OpenVibe computers are not on yet'}</h1><p>${available.enabled ? 'The owner can add one on the pool panel; until then you can host this party on your own computer with Link.' : 'You can host this party on your own computer with Link.'}</p><p><a class="oc-button" href="/new?desktop=link">Host it on my computer</a> <a href="/" class="oc-muted">Not now</a></p></section>` });
                const line = available.free > 0
                    ? `An OpenVibe computer is free. It starts when the OpenVibe Link on that machine picks the party up.`
                    : `Every OpenVibe computer is busy right now. You will wait in line (${available.queued + 1}${available.queued ? ' behind the parties already waiting' : 'st'}) and it starts as soon as one is free.`;
                return page(req, res, 200, { actor, title: 'Start a shared computer on OpenVibe', path: '/new', robots: 'noindex, nofollow', footer: 'compact', partyHome: true,
                    body: `<section class="oc-party-confirm pty-confirm"><h1>Start a shared computer on OpenVibe?</h1><p>OpenVibe runs a temporary browser for this party on one of its own computers. People you invite can watch, and you can pass the remote.</p><p class="oc-muted">${esc(line)}</p><form method="post" action="/new"><input type="hidden" name="desktop_hosting" value="openvibe"><button class="oc-button" type="submit">Start the party</button> <a href="/" class="oc-muted">Not now</a></form></section>` });
            }
            const machine = String(req.query.machine || '');
            const node = String(req.query.desktop_node_id || '');
            return page(req, res, 200, { actor, title: 'Start a shared computer', path: '/new', robots: 'noindex, nofollow', footer: 'compact', partyHome: true,
                body: `<section class="oc-party-confirm pty-confirm"><h1>Start a shared computer?</h1><p>Link runs a temporary browser in a container on your selected computer. People you invite can watch, and you can pass the remote.</p><form method="post" action="/new"><div data-ov-machines data-needs="browser" data-name="machine" data-principal-name="desktop_node_id" data-value="${esc(machine)}" data-principal-value="${esc(node)}"></div><input type="hidden" name="desktop_hosting" value="link"><button class="oc-button" type="submit">Start the party</button> <a href="/" class="oc-muted">Not now</a></form></section>` });
        }
        if (req.query.radio) {
            let chosen;
            try { chosen = await radio.track(String(req.query.radio)); } catch { return res.redirect(303, '/?error=That%20Radio%20track%20is%20not%20available'); }
            return page(req, res, 200, { actor, title: 'Start a listening party', path: '/new', robots: 'noindex, nofollow', footer: 'compact', partyHome: true,
                body: `<section class="oc-party-confirm pty-confirm"><h1>Start a listening party?</h1><p class="oc-lede"><strong>${esc(chosen.title)}</strong> by ${esc(chosen.artist)}</p><p>Source: ${esc(radioSource(chosen.source))} · <a href="${esc(chosen.licence_url)}">${esc(radioLicence(chosen.licence))}</a>${chosen.ai_made ? ' · AI-made music' : ''}</p><p>Everyone hears the track at the party’s position. You control the queue and can allow everyone to add and skip.</p><form method="post" action="/new"><input type="hidden" name="radio_track_id" value="${esc(chosen.id)}"><button class="oc-button" type="submit">Start listening</button></form></section>` });
        }
        const asked = String(req.query.media || '').trim();
        if (!asked) return res.redirect(303, `/?error=${encodeURIComponent('Paste an OpenVibe link to start a party')}`);
        const want = await playable({ media: asked, title: String(req.query.title || '').replace(/\s+/g, ' ').trim().slice(0, 200), source: req.query.source_url ? String(req.query.source_url).slice(0, 2048) : '' });
        if (want.refused) return refusedTo(res, want.refused);
        const media = want.media;
        const title = want.title || titleFromMedia(media);
        const source = want.source || '';
        let host = '';
        try { host = new URL(source || media).hostname; } catch { host = ''; }
        await page(req, res, 200, {
            actor, title: 'Start a party', path: '/new', robots: 'noindex, nofollow', footer: 'compact',
            partyHome: true,
            body: `<section class="oc-party-confirm pty-confirm">
<h1>Start a watch party?</h1>
${want.thumb && sized(want.thumb, 640) ? `<img class="pty-confirm-thumb" src="${esc(sized(want.thumb, 640))}" alt="" decoding="async">` : ''}
<p class="oc-lede"><strong>${esc(title)}</strong>${host ? ` <span class="oc-muted">from ${esc(host)}</span>` : ''}</p>
<p class="oc-muted">Everyone you invite watches the same moment, with a chat beside it. You hold the remote, and you can pass it on.</p>
<form method="post" action="/new">
<input type="hidden" name="media" value="${esc(media)}">
<input type="hidden" name="title" value="${esc(title)}">
${source ? `<input type="hidden" name="source_url" value="${esc(source)}">` : ''}
<button type="submit" class="oc-button">Start the party</button> <a href="/" class="oc-muted">Not now</a>
</form>
</section>`,
        });
    });

    router.post('/new', express.urlencoded({ extended: false, limit: '8kb' }), async (req, res) => {
        const actor = await viewerOf(req);
        if (actor.kind !== 'user') return res.redirect(303, '/auth/login?next=%2F');
        // Started from this site only: a cookie-carrying POST from anywhere else is refused.
        const origin = String(req.get('origin') || '');
        const fetchSite = String(req.get('sec-fetch-site') || '');
        if ((origin && origin !== base) || (fetchSite && fetchSite !== 'same-origin')) return res.status(403).type('text/plain').send('Start a party from openvibe.party itself.');
        if (req.body && req.body.desktop_hosting) {
            try {
                const out = await parties.createDesktop(actor.user, { desktop_hosting: String(req.body.desktop_hosting), desktop_node_id: String(req.body.desktop_node_id || ''), title: 'Shared computer' });
                return res.redirect(303, `/p/${encodeURIComponent(out.party.id)}?k=${encodeURIComponent(out.join_secret)}`);
            } catch (err) {
                return res.redirect(303, `/?error=${encodeURIComponent(err && err.status && err.message ? err.message : 'The shared computer could not be started')}`);
            }
        }
        if (req.body && req.body.radio_track_id) {
            try {
                const out = await radio.start(actor.user, { radio_track_id: String(req.body.radio_track_id) });
                return res.redirect(303, `/p/${encodeURIComponent(out.party.id)}?k=${encodeURIComponent(out.join_secret)}`);
            } catch (err) {
                return res.redirect(303, `/?error=${encodeURIComponent(err instanceof parties.PartyError ? err.message : 'That listening party could not be started')}`);
            }
        }
        const asked = String((req.body && req.body.media) || '').trim();
        if (!asked) return res.redirect(303, `/?error=${encodeURIComponent('Paste an OpenVibe link to start a party')}`);
        // A watch page posted here directly (not through the confirmation) is made playable the same way.
        const want = await playable({ media: asked, title: String((req.body && req.body.title) || '').replace(/\s+/g, ' ').trim().slice(0, 200), source: (req.body && req.body.source_url) || '' });
        if (want.refused) return refusedTo(res, want.refused);
        const media = want.media;
        const title = want.title || titleFromMedia(media);
        try {
            const out = await parties.create(actor.user, { media, source_url: want.source || null, title });
            return res.redirect(303, `/p/${encodeURIComponent(out.party.id)}?k=${encodeURIComponent(out.join_secret)}`);
        } catch (err) {
            const message = err instanceof parties.PartyError ? err.message : 'That party could not be started';
            return res.redirect(303, `/?error=${encodeURIComponent(message)}`);
        }
    });

    // ── The owner's pool panel (openvibe.party/pool): the switch and the Link machines OpenVibe may use ──
    // Plain markup on purpose: layout, styling and copy are the design pass's.
    const sameOrigin = (req) => {
        const origin = String(req.get('origin') || '');
        const site = String(req.get('sec-fetch-site') || '');
        return (!origin || origin === base) && (!site || site === 'same-origin');
    };
    const poolPanel = async (req, res, { error = '' } = {}) => {
        const data = await partyPool.panel();
        const machineRows = data.machines.length ? `<table><thead><tr><th>Machine</th><th>Principal</th><th>Runs</th><th>Desktops</th><th>In use</th><th>Offered</th><th></th></tr></thead><tbody>${data.machines.map((m) => `<tr>
<td>${esc(m.name)}</td><td><code>${esc(m.principal_id)}</code></td><td>${esc(m.can_run.join(', '))}</td><td>${esc(String(m.desktops))}</td><td>${esc(String(m.load))}</td><td>${m.enabled ? 'yes' : 'no'}</td>
<td><form method="post" action="/pool/machines/${encodeURIComponent(m.principal_id)}/delete"><button type="submit" class="oc-link">Remove</button></form></td>
</tr>`).join('')}</tbody></table>` : '<p class="oc-muted">No OpenVibe computers are registered yet.</p>';
        const holdRows = data.holds.length ? `<table><thead><tr><th>Party</th><th>State</th><th>Machine</th><th>Person</th><th>Held</th></tr></thead><tbody>${data.holds.map((h) => `<tr><td><a href="/p/${encodeURIComponent(h.party)}">${esc(h.title || h.party)}</a></td><td>${esc(h.state)}</td><td>${h.machine ? `<code>${esc(h.machine)}</code>` : '—'}</td><td><code>${esc(h.actor)}</code></td><td>${esc(String(h.created_at || ''))}</td></tr>`).join('')}</tbody></table>` : '<p class="oc-muted">No party is waiting for or running on an OpenVibe computer.</p>';
        return await page(req, res, 200, {
            actor: await viewerOf(req), title: 'OpenVibe computers', path: '/pool', robots: 'noindex, nofollow', footer: 'compact', partyHome: true,
            body: `<section class="oc-party-confirm pty-confirm">
<h1>OpenVibe computers</h1>
<p class="oc-muted">These are OpenVibe’s own Link machines. When a party asks for an OpenVibe computer, placement picks one with a free desktop and holds it for that party. There is no rental and no charge: the machines are the owner’s own.</p>
${error ? notice('error', error) : ''}
<p>OpenVibe computers are <strong>${data.enabled ? 'on' : 'off'}</strong>.</p>
<form method="post" action="/pool/enabled"><input type="hidden" name="enabled" value="${data.enabled ? '0' : '1'}"><button type="submit" class="oc-button">${data.enabled ? 'Turn the pool off' : 'Turn the pool on'}</button></form>
</section>
<section class="oc-party-confirm pty-confirm"><h2>Machines</h2>
${machineRows}
<h3>Add a machine</h3>
<p class="oc-muted">Pair the machine in OpenVibe Link first; its principal is on your machines page on openvibe.network. Enter what it can run and how many desktops it may host at once.</p>
<form method="post" action="/pool/machines">
<label>Principal <input name="principal_id" required pattern="lnk_[0-9A-HJKMNP-TV-Z]{26}" placeholder="lnk_…"></label>
<label>Name <input name="name" required maxlength="80" placeholder="Dell tower 1"></label>
<label>Desktops <input name="desktops" type="number" min="1" max="50" value="1" required></label>
<label><input type="checkbox" name="can_run" value="desktop" checked> Desktop parties</label>
<label><input type="checkbox" name="can_run" value="browser"> Browsers</label>
<button type="submit" class="oc-button">Add the machine</button>
</form></section>
<section class="oc-party-confirm pty-confirm"><h2>Parties on OpenVibe computers</h2>
${holdRows}
<p class="oc-muted">${data.queued} waiting in line.</p>
</section>`,
        });
    };

    router.get('/pool', async (req, res) => {
        const actor = await viewerOf(req);
        if (actor.kind !== 'user' || !isOwner(actor.user)) return page(req, res, 403, {
            actor, title: 'Not the owner', path: '/pool', robots: 'noindex, nofollow', footer: 'compact',
            body: '<h1>Only the owner runs OpenVibe’s computers</h1><p><a href="/">Start a party</a></p>',
        });
        return await poolPanel(req, res);
    });

    router.post('/pool/enabled', express.urlencoded({ extended: false, limit: '2kb' }), async (req, res) => {
        const actor = await viewerOf(req);
        if (actor.kind !== 'user' || !isOwner(actor.user)) return res.status(403).type('text/plain').send('Only the owner changes the pool.');
        if (!sameOrigin(req)) return res.status(403).type('text/plain').send('Change the pool from openvibe.party itself.');
        await partyPool.setEnabled(String(req.body && req.body.enabled) === '1', actor.user.subject_id || null);
        return res.redirect(303, '/pool');
    });

    router.post('/pool/machines', express.urlencoded({ extended: false, limit: '4kb' }), async (req, res) => {
        const actor = await viewerOf(req);
        if (actor.kind !== 'user' || !isOwner(actor.user)) return res.status(403).type('text/plain').send('Only the owner changes the pool.');
        if (!sameOrigin(req)) return res.status(403).type('text/plain').send('Change the pool from openvibe.party itself.');
        try {
            const raw = req.body || {};
            const fields = partyPool.registrationOf({ principal_id: raw.principal_id, name: raw.name, desktops: raw.desktops,
                can_run: [].concat(raw.can_run == null ? [] : raw.can_run), enabled: true });
            await partyPool.upsert({ ...fields, owner_subject: actor.user.subject_id });
            return res.redirect(303, '/pool');
        } catch (err) {
            return await poolPanel(req, res, { error: err && err.message ? err.message : 'That machine was not added' });
        }
    });

    router.post('/pool/machines/:principal/delete', async (req, res) => {
        const actor = await viewerOf(req);
        if (actor.kind !== 'user' || !isOwner(actor.user)) return res.status(403).type('text/plain').send('Only the owner changes the pool.');
        if (!sameOrigin(req)) return res.status(403).type('text/plain').send('Change the pool from openvibe.party itself.');
        await partyPool.removeMachine(String(req.params.principal || ''));
        return res.redirect(303, '/pool');
    });

    const notFound = async (req, res) => page(req, res, 404, {
        title: 'Page not found', path: req.path, robots: 'noindex, nofollow', footer: 'compact',
        body: `<h1>This party is not here</h1><p class="oc-muted">The link may be wrong, or the party may have ended.</p><p><a class="oc-button" href="/">Start a party</a></p>`,
    });

    router.get('/p/:slug', async (req, res, next) => {
        try {
            const actor = await viewerOf(req);
            const user = actor.kind === 'user' ? actor.user : null;
            const row = await parties.bySlug(req.params.slug);
            const party = parties.partyOf(row);
            const key = req.query.k;
            // The link's secret is the invitation: joining it here is the same path the API's join uses. A person who
            // is already a member is simply let in. An ended party (or a banned account) still shows its page.
            if (row && party && user && parties.keyMatches(party, key)) {
                try { await parties.joinWithLink(row, party, user, key); } catch (err) {
                    if (!(err instanceof parties.PartyError)) throw err;
                    if (err.status === 404) return await notFound(req, res);
                }
            }
            const out = row && party ? await parties.detail(row, party, { user, key }) : null;
            if (!out) return await notFound(req, res);
            // The Share step (12-05, at 390x844: the host copied the bare room address and the guest got the 404). Only
            // the host, on a link whose key still opens the party, before it ends: the page fills in that link (the key
            // is never echoed into the HTML), so what the host copies is what lets a guest in.
            const shareStep = !!(user && !out.ended_at && Number(user.id) === Number(party.host_user_id) && parties.keyMatches(party, key));
            await page(req, res, 200, {
                // No canonical (nor og:url) on a party: a phone's own Share sends the canonical, which is the bare address.
                actor, title: out.title, path: `/p/${out.id}`, canonical: false, robots: 'noindex, nofollow', footer: 'compact',
                description: 'Watch together on OpenVibe.',
                mainAttrs: `data-party="${esc(out.id)}"`, party: true, wide: true,
                body: `<article class="oc-party${out.kind === 'radio' ? ' is-radio' : ''}">
<header class="oc-party-head"><h1>${esc(out.title)}</h1><p class="oc-muted">Started by ${esc(out.host_name || 'someone')}</p>${out.ended_at ? `<p class="oc-party-ended" role="status">This party has ended. Its chat stays here to read. <a href="/">Start a party</a></p>` : ''}${out.kind === 'desktop' && out.desktop && out.desktop.where ? `<p class="oc-party-where" data-party-where>${esc(out.desktop.where.line)}</p>` : ''}${shareStep ? '<section class="oc-party-share" data-party-share hidden aria-labelledby="party-share-h"><h2 id="party-share-h">Your party is ready</h2><p>Send this link. Only people who have it can join.</p></section>' : ''}</header>
<div class="oc-party-stage" data-party-stage aria-label="${out.kind === 'radio' ? 'The music stage' : 'The video'}">${out.kind === 'radio' ? '' : '<div class="oc-party-music" data-party-music aria-label="Music"></div>'}</div>
<div class="oc-party-people" data-party-people aria-label="People here"></div>
<div class="oc-party-chat" data-party-chat aria-label="Chat"></div>
<div class="oc-party-remote" data-party-remote aria-label="The remote"></div>
<div class="oc-party-invite" data-party-invite aria-label="Invite"></div>
</article>
<script type="application/json" id="party-data">${escJson({ party: out, server_time_ms: Date.now(), self: user && user.subject_id ? { subject: user.subject_id, name: user.display_name || user.username || null } : null })}</script>`,
            });
        } catch (err) { next(err); }
    });

    // The party host's own 404 for a browser (the same words as Chat's), and the JSON 404 for anything else.
    // Crawlers (the 11-23 network crawl: openvibe.party had no robots.txt or sitemap of its own, and the full footer's
    // Updates link answered 404 here). The home is the one public page; a party, the pool and /new are not indexed.
    const partySite = String(partyConfig.baseUrl || `https://${config.party.host}`).replace(/\/+$/, '');
    router.get('/robots.txt', (req, res) => {
        res.type('text/plain').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 })).send(seo.robotsTxt({
            sitemaps: [`${partySite}/sitemap.xml`],
            allow: ['/'],
            disallow: ['/p/', '/new', '/pool', '/auth/', '/api/'],
        }));
    });
    router.get('/sitemap.xml', (req, res) => {
        res.type('application/xml').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 }))
            .send(seo.sitemapXml([{ loc: `${partySite}/`, changefreq: 'weekly', priority: 1 }]));
    });
    // llms.txt (llmstxt.org): what the site is for, and how an agent starts a party with a person. Starting one is the person's: /new asks
    // first and needs their sign-in, and a party's own page opens only with its invite link.
    router.get('/llms.txt', (req, res) => {
        res.type('text/plain').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 })).send(seo.llmsTxt({
            name: SITE.name, summary: DESCRIPTION,
            details: 'Everyone in a party sees and hears the same video or the same shared computer, with one remote and a chat. A party is private: only its invite link lets someone in.',
            sections: [
                { title: 'Start here', links: [
                    { title: 'Watch together', url: `${partySite}/`, html: true, note: 'start a shared computer, pick a video, or listen to OpenVibe Radio' },
                    { title: 'Start with a video', url: `${partySite}/new?media=`, html: true, note: 'give a person this address with a video page from openvibe.video, URL-encoded, after media= (and title= if you like); it asks them to sign in and to confirm, and starts nothing on its own' },
                ] },
                { title: 'Where the videos are', links: [{ title: 'OpenVibe.Video', url: 'https://openvibe.video/llms.txt', note: 'every watch page has a Watch together button' }] },
            ],
            optional: [
                { title: 'OpenVibe.Chat', url: 'https://openvibe.chat/llms.txt', note: 'the service behind a party: its chat, its API and its developer page' },
                { title: 'Sitemap', url: `${partySite}/sitemap.xml` },
            ],
        }));
    });
    // What shipped is Chat's (openvibe.party is served by OpenVibe.Chat): the footer's Updates goes there.
    router.get('/updates', (req, res) => res.redirect(301, 'https://openvibe.chat/updates'));

    router.use((req, res, next) => {
        if ((req.method !== 'GET' && req.method !== 'HEAD') || /^\/(api|internal|ws|auth|shared|web)(\/|$)/.test(req.path)) return next();
        return page(req, res, 404, {
            title: 'Page not found', path: req.path, robots: 'noindex, nofollow', footer: 'compact',
            body: `<h1>Page not found</h1><p><a href="/">Start a party</a></p>`,
        }).catch(next);
    });

    return { router, isPartyHost };
}

module.exports = { createPartyRoutes, titleFromMedia, SITE };
