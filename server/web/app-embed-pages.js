'use strict';
/**
 * OpenVibe.Chat inside another OpenVibe site (12-11, the owner: "Just use openvibe.chat, like use the interface from
 * there … make sure that it just uses the same code unified from openvibe.chat … the left sidebar … tabs at the top …
 * call people and all the other features"). Live's chat page (and the menu's Chat door) frames Chat's own pages:
 *
 *   GET  /embed/app?path=/…   a bootstrap only OpenVibe sites may frame. It asks the host for the person's Network token
 *                             (postMessage, both sides checking the origin), signs the frame in and opens the path.
 *   POST /embed/session       { token } from that page (same origin only): the token is verified, then set as ov_token
 *                             with ov_embed=1, both Secure, SameSite=None and Partitioned: kept only for the host's site,
 *                             so every Chat page in the frame is signed in as on openvibe.chat. { token: null } opens
 *                             it signed out (Global chat is public to read).
 *   GET  /embed/whoami        { signed_in }: whether the cookie stuck (a browser that keeps no partitioned cookie, Safari,
 *                             gets a link to open Chat on its own instead).
 *
 * A page whose request carries ov_embed lets the site that signed it in frame it and leaves out Chat's own bar and footer
 * (the host has its own); embed-app.js on every such page takes a fresh token from the host whenever it sends one.
 *
 * Which sites (12-11, the menu's Chat door on every OpenVibe site): every domain in the contracts' service manifests, as
 * the chat socket's first-party list (app.js FIRST_PARTY). ov_embed keeps the one site that signed the frame in, and a
 * page lets only that site frame it: one origin in frame-ancestors, never eighty (a header that long risks the proxy's
 * buffer).
 */
const rateLimit = require('express-rate-limit');
const { esc, asset } = require('./layout');
const { externalFirstPaint } = require('./theme-first-paint');

/** The OpenVibe sites that may frame Chat's app and post it a token (the bootstrap page's fallback list when the host is unknown). */
const CORE = ['https://openvibe.live', 'https://www.openvibe.live', 'https://openvibe.network', 'https://openvibe.games',
    'https://openvibe.tools', 'https://openvibe.party'];
function embedOrigins(config) {
    const list = new Set(CORE);
    for (const o of (config && config.extraOrigins) || []) { try { list.add(new URL(o).origin); } catch { /* not an origin */ } }
    if (!(config && config.isProduction)) ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://127.0.0.1:3999'].forEach((o) => list.add(o));
    return [...list];
}

let manifestOrigins = null;
/** Every OpenVibe site, from the contracts' service manifests (the same list as the chat socket's FIRST_PARTY). */
function siteOrigins() {
    if (manifestOrigins) return manifestOrigins;
    const out = new Set();
    try {
        const m = require('openvibe-contracts').services.manifests;
        for (const svc of Array.isArray(m) ? m : Object.values(m || {})) {
            for (const host of (svc && Array.isArray(svc.domains) ? svc.domains : [])) {
                if (typeof host === 'string' && /^[a-z0-9.-]+$/.test(host)) out.add(`https://${host}`);
            }
        }
    } catch { /* no manifests: the core list alone */ }
    manifestOrigins = out;
    return out;
}

/** The origin if an OpenVibe site may frame Chat's app (www. or not), else null. */
function allowedOrigin(value, config) {
    let origin;
    try { origin = new URL(String(value || '')).origin; } catch { return null; }
    if (embedOrigins(config).includes(origin)) return origin;
    const bare = origin.replace(/^https:\/\/www\./, 'https://');
    return siteOrigins().has(origin) || siteOrigins().has(bare) ? origin : null;
}

/** The site this frame was signed in for (ov_embed), or null when the request is not embedded. */
function embedOriginOf(req, config) {
    const v = req && req.cookies && req.cookies.ov_embed;
    if (!v) return null;
    if (v === '1') return 'legacy';
    return allowedOrigin(v, config);
}

const COOKIE = 'Path=/; Secure; SameSite=None; Partitioned';
const TOKEN_MAX_AGE = 3600;     // the host refreshes it well before (embed-app.js takes every token it sends)
const EMBED_MAX_AGE = 86400;

function isEmbedded(req, config) {
    return !!embedOriginOf(req, config);
}

/** Who may frame an embedded page: the site that signed it in (an ov_embed=1 from before 12-11: the core list). */
const isPublicChannelPath = (path) => /^\/channel\/[A-Za-z0-9._-]{1,80}\/?$/.test(String(path || ''));

function frameAncestorsFor(req, config) {
    const o = embedOriginOf(req, config);
    if (o) return o === 'legacy' ? embedOrigins(config) : [o];
    // No cookie stuck (a browser that keeps no cookies at all): the bootstrap lands the frame with
    // oc_from=<the framing site>, and only a real iframe request may claim it — a forged oc_from
    // names an ancestor the browser then insists on, which is exactly the framing site allowed, so
    // nobody else gains a frame. Signed-in data still needs the ov_token cookie either way.
    const dest = req && req.headers && String(req.headers['sec-fetch-dest'] || '');
    if (dest === 'iframe' && isPublicChannelPath(req.path)) {
        const from = allowedOrigin(req.query && req.query.oc_from, config);
        if (from) return [from];
    }
    return null;
}

function mountAppEmbedPages(router, { viewerOf, config }) {
    const origins = embedOrigins(config);
    const csp = (ancestors) => [
        "default-src 'self'", `script-src 'self'`, "style-src 'self' 'unsafe-inline'", "img-src 'self' data: https:",
        "connect-src 'self'", `frame-ancestors ${ancestors.join(' ')}`, "base-uri 'self'", "form-action 'self'", "object-src 'none'",
    ].join('; ');
    const sameOrigin = (req) => {
        const site = String(req.get('sec-fetch-site') || '');
        if (site) return site === 'same-origin';
        const origin = String(req.get('origin') || '');
        try { return !!origin && new URL(origin).origin === new URL(config.web.baseUrl).origin; } catch { return false; }
    };

    router.get('/embed/app', (req, res) => {
        // The host says who it is in the Referer (its frame asks referrerPolicy 'origin'); an OpenVibe site gets just
        // itself in frame-ancestors, anything else the core list.
        const host = allowedOrigin(req.get('referer'), config);
        const ancestors = host ? [host] : origins;
        const raw = String(req.query.path || '/');
        // Only a path on this site: never another host, never a scheme.
        const path = /^\/(?!\/)[\w\-./?=&%#@:~+]*$/.test(raw) ? raw.slice(0, 300) : '/';
        res.set('Content-Security-Policy', csp(ancestors)).set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer').type('html').send(`<!doctype html>
<html lang="en" data-embed-origins="${esc(ancestors.join(' '))}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>OpenVibe.Chat</title>${externalFirstPaint()}<link rel="stylesheet" href="${asset('chat.css')}"></head>
<body class="oc-embedded oc-embed-boot"><main id="oc-embed-boot" data-path="${esc(path)}">
<p class="oc-embed-wait" role="status">Opening OpenVibe.Chat…</p>
<div class="oc-embed-trouble" role="alert" hidden><p><b>Chat is not answering.</b></p><p>It keeps trying by itself.</p><button type="button" class="oc-embed-retry">Try again</button></div>
<p class="oc-embed-fallback" hidden>This browser keeps no sign-in inside another site. <a href="${esc(config.web.baseUrl)}${esc(path)}" target="_blank" rel="noopener">Open OpenVibe.Chat</a></p>
</main><script src="${asset('embed-app.js')}"></script></body></html>`);
    });

    const sessionLimit = rateLimit({ windowMs: 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false });
    router.post('/embed/session', sessionLimit, async (req, res) => {
        if (!sameOrigin(req)) return res.status(403).json({ error: 'Only the embed page may sign this frame in' });
        const token = req.body && req.body.token;
        // The site that sent the token (embed-app.js passes the message's origin): only it may frame the pages after.
        const host = allowedOrigin(req.body && req.body.origin, config);
        if (!host) return res.status(400).json({ error: 'Not an OpenVibe site' });
        const cookies = [`ov_embed=${encodeURIComponent(host)}; ${COOKIE}; Max-Age=${EMBED_MAX_AGE}`];
        if (token != null) {
            if (typeof token !== 'string' || token.length > 8192 || !/^[\w.-]+$/.test(token)) return res.status(400).json({ error: 'Not a token' });
            let user = null;
            try { user = await require('../auth/auth').authenticateWs(token); } catch { user = null; }
            if (!user) return res.status(401).json({ error: 'The token is not valid' });
            cookies.push(`ov_token=${token}; ${COOKIE}; HttpOnly; Max-Age=${TOKEN_MAX_AGE}`);
        } else {
            cookies.push(`ov_token=; ${COOKIE}; HttpOnly; Max-Age=0`);
        }
        res.set('Set-Cookie', cookies).set('Cache-Control', 'no-store').status(204).end();
    });

    router.get('/embed/whoami', async (req, res) => {
        const viewer = await viewerOf(req).catch(() => null);
        res.set('Cache-Control', 'no-store').json({ signed_in: !!(viewer && viewer.kind === 'user') });
    });
}

module.exports = { mountAppEmbedPages, embedOrigins, isEmbedded, frameAncestorsFor, allowedOrigin };
