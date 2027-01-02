'use strict';
const { nameAttr } = require('./names');
/**
 * openvibe.chat page shell (server/web/). Every page is server-rendered and readable without
 * JavaScript; the OpenVibe Frame (navbar, footer, themes) comes from this site's own /shared/ copy of
 * openvibe-shared, and public/web/chat.js adds the live feed and the composer.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const ovServe = require('openvibe-shared/serve');
const { mark: chatAiMark } = require('./global-room-feed');
const sharedSeo = require('openvibe-shared/seo');
const social = require('openvibe-shared/social');
const appIcon = require('openvibe-shared/app-icon');
// A crawlable icon (search engines cannot use the data: favicon) and the installable app's manifest, both the shared set.
const INSTALL_LINKS = [
    `<link rel="apple-touch-icon" href="${require('openvibe-shared/app-icons').url('chat', 192)}">`,
    `<link rel="manifest" href="${ovServe.manifestUrl('chat')}">`,
].join('\n');
const frame = require('openvibe-shared/frame');
const lookBoot = require('openvibe-shared/look-boot');
const { seasonSheet } = require('./theme-first-paint');
// The look before first paint (the owner, 12-25: openvibe.party's pages flashed, and Chat's: the same page shell).
// theme-loader.js loads deferred, so the head starts with one script that paints what the loader is about to paint:
// - Shared's look-boot: the look this browser last painted here (ov_paint, which theme-loader.js writes after every
//   paint), or the one a link from another OpenVibe page carried (?ov_look=).
// - theme-loader.js takes the theme and the display (ov_display: a season, light or dark by the device, change the
//   colours too) from a link each on its own, the link's only when its date is later (adoptLook). The first paint
//   shows the one record that already is that look, read for each pair: here's theme and display: this site's own
//   (ov_paint, look-boot reads the address as if it had no ov_look). The link's both: the link's paint. Mixed, with one
//   built-in theme on both sides (Vibe here and there): the paint of the side whose display wins is that look (the
//   link's display, turned seasons off: the link; here's: ov_paint). Mixed with two themes no record is that look:
//   here's theme with the link's newer display paints only the theme picked here (the ov_theme script below, no
//   season or mode a stale ov_paint still carries); the link's newer theme with here's display keeps the link's paint
//   (the theme that will show; the loader then sets this site's display).
// - Shared's ov_theme script (the theme the visitor picked, from its head tags) runs only when look-boot painted
//   nothing: no ov_paint yet, a season whose dates are over (look-boot leaves it for the loader), a record with no
//   colour. It never paints over what look-boot painted, and it is taken out of the head tags so it runs only here.
let THEME_JS = '';
const FRAME_HEAD = appIcon.headTags({ site: 'network' }).replace(/<script>([\s\S]*?)<\/script>/, (m, js) => { THEME_JS = js; return ''; });
// A link's paint is what its tab showed, and a tab trying a theme (?ov-try=, the gallery's preview) shows that theme
// while the link names the saved one (theme-loader.js lookToken: t is _shown.id, p the painted page). The loader here
// never paints the preview, so where the rule above takes the link's paint, it is taken only when it is a paint of the
// link's theme (Y): a season's (a preview clears data-ov-season), the theme itself, or, on Auto (the display that
// wins: the link's when it is newer and carries one, else this site's), its other half (PAIRS, read from the pinned
// loader; a theme without one gives way to the default's half) in this device's light or dark. A preview of Vibe from
// a tab on Paper painted Vibe's dark colours here until the loader settled on Paper (review of #1143).
// A newer custom theme on a link is kept by the loader with the link's painted colours as its own (adoptLook: more than
// eight safe colours, an id it accepts), a preview's too, so when that theme is what this page shows (Manual, or on Auto
// its mode is this device's: MODES, else its --color-scheme) the link's paint is the finished page's (Z). A newer
// customized Ocean Deep on Manual, followed from a tab previewing Paper, must paint Paper (review of #1143).
// A paint that names another theme than these is not taken: this browser's last paint, as before a link. A paint that
// names no theme (no data-theme) is left to the rule above. Should the loader's PAIRS, MODES or look-boot's colour test
// not be readable, of a paint that names a theme only what can still be told is taken (the theme itself or a season).
const LOADER_SRC = (() => { try { return fs.readFileSync(require.resolve('openvibe-shared/theme-loader'), 'utf8'); } catch { return ''; } })();
const PAIRS = (() => {
    try {
        const m = LOADER_SRC.match(/const PAIRS = (\{[^}]+\});/), d = LOADER_SRC.match(/const DEFAULT_ID = '([a-z0-9-]+)';/);
        const pairs = JSON.parse(m[1].replace(/'/g, '"'));
        return d && pairs[d[1]] ? { pairs, def: d[1] } : null;
    } catch { return null; }
})();
const MODES = (() => {
    try { return JSON.parse(LOADER_SRC.match(/const MODES = (\{[^}]+\});/)[1].replace(/'/g, '"')); } catch { return null; }
})();
const SAFE_COLOUR = (lookBoot.BOOT.match(/,ok=(\/\^[^\n]*?\$\/i),m=/) || [])[1] || 'null';
const SCHEME_AT = lookBoot.KEYS.indexOf('--color-scheme');
const PAINT_OF_LINK = "if(loc===location){var E=L.d&&typeof L.d==='object',"
    + "sc=function(o){return o&&typeof o==='object'&&(o.scheme==='auto'||o.scheme==='manual')?o.scheme:''},"
    + "U=((E&&ld&&sc(L.d))||sc(D)||'manual')==='auto',"
    + "W=U&&typeof matchMedia==='function'?(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'):'',"
    + "A=L.p&&typeof L.p==='object'&&L.p.a&&typeof L.p.a==='object'?L.p.a:{},x=A['data-theme'],M=A['data-theme-mode'],"
    + `F=${PAIRS ? JSON.stringify(PAIRS.pairs) : 'null'},`
    + "Y=typeof x==='string'&&!!L.t&&(!!A['data-ov-season']||(x===L.t&&!U)||(U&&(!W||!M||M===W)&&(x===L.t||!!F&&(F[L.t]?x===F[L.t]"
    + `:(x===${JSON.stringify(PAIRS ? PAIRS.def : '')}||x===${JSON.stringify(PAIRS ? PAIRS.pairs[PAIRS.def] : '')}))))),`
    + `O=${MODES ? JSON.stringify(MODES) : 'null'},K=${JSON.stringify(lookBoot.KEYS)},ok=${SAFE_COLOUR},`
    + "B=L.p&&typeof L.p==='object'&&Array.isArray(L.p.k)?L.p.k:null,c=0,i,"
    + "Z=!!L.c&&ta>at&&!!B&&!!ok&&/^[a-z0-9][a-z0-9-]{0,63}$/.test(String(L.t||''))"
    + `&&(!U||!!O&&(O[L.t]||(String(B[${SCHEME_AT}]||'')==='light'?'light':'dark'))===(W||'dark'));`
    + "if(Z)for(i=0;i<K.length;i++)if(String(B[i]||'')&&ok.test(String(B[i]||'')))c++;if(c<9)Z=false;"
    + "if(typeof x==='string'&&!Y&&!Z)loc={search:''}}";
// Only a link both look-boot and the loader read (after an OpenVibe page, version 1) is weighed: any other is no link.
const LINK_IF_NEWER = "ls=localStorage;var m=/[?&]ov_look=([^&#]+)/.exec(location.search);"
    + "if(m&&m[1].length<4000&&document.referrer&&/(^|\\.)(openvibe\\.[a-z]{2,12}|openre\\.stream)$/i.test(new URL(document.referrer).hostname)){"
    + "var L=JSON.parse(atob(decodeURIComponent(m[1]).replace(/-/g,'+').replace(/_/g,'/')));if(!L||L.v!==1)throw 0;var "
    + "T=JSON.parse(localStorage.getItem('ov_theme')||'null'),at=T&&Number(T.at)>0?Number(T.at):0,ta=Number(L&&L.ta)||0,now=Date.now();if(ta>now+60000)ta=now;"
    + "var D=JSON.parse(localStorage.getItem('ov_display')||'null'),dl=D&&Number(D.at)>0?Number(D.at):0,da=Number(L&&L.da)||0;if(da>now+60000)da=now;"
    + "var id=T&&String(T.id||T.slug||''),same=!!id&&!T.custom&&!L.c&&id===String(L.t||''),ld=da>dl;"
    + "if(at>ta){if(!ld)loc={search:''};else if(!same){loc={search:''};ls={getItem:function(){return null}}}}"
    + "else if(at===ta){if(dl>da)loc={search:''}}else if(dl>da&&same)loc={search:''};" + PAINT_OF_LINK + "}";
// Shared's new look-boot intentionally writes nothing for a plain saved paint (f:0) when the season sheet
// is present. In that case the old ov_theme fallback must not paint default blue over today's season. Use the
// same link/local selection above, including the mixed-date localStorage wrapper, not a rejected paint.
const PLAIN_SEASON = seasonSheet() ? "try{if(document.querySelector('link[href*=\"theme-season.css\"]')){var P=loc===location&&L&&L.v===1?L.p:null;"
    + "if(!P)P=JSON.parse(ls.getItem('ov_paint')||'null');if(P&&P.k&&P.f===0)return}}catch(e){}" : '';
const LOOK_BOOT = `<script>(function(){var d=document.documentElement,n=d.style.length,loc=location,ls;try{${LINK_IF_NEWER}}catch(e){}`
    + `(function(location,localStorage){${lookBoot.BOOT}})(loc,ls);if(d.style.length>n)return;${PLAIN_SEASON}${THEME_JS}})();</script>`;

const SITE_NAME = 'OpenVibe.Chat';
const NETWORK_URL = 'https://openvibe.network';
const DEFAULT_DESCRIPTION = 'OpenVibe.Chat: the network-wide chat room and your direct messages, one account across every OpenVibe site.';
const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public', 'web');

// openvibe-shared 4.457.0 ships ov-views.js (OpenVibeViews: the two-count views client). Load it on every Chat page
// once the shared package has it; before that the pages' guarded view calls do nothing (12-16, Task 8).
let VIEWS_SCRIPT = '';
try {
    if (fs.existsSync(path.join(path.dirname(require.resolve('openvibe-shared/package.json')), 'ov-views.js'))) {
        VIEWS_SCRIPT = `<script src="${ovServe.url('ov-views.js')}" defer></script>`;
    }
} catch { /* the shared package is required elsewhere; without it there is no views script */ }
// Shared scrollbars (plan-chat-overhaul-1216 section 4): ov-scroll.js auto-scans [data-ov-scroll]
// elements (the shell's rail, side, members and page columns carry overlay) and attaches later
// markup itself. Loaded on every page like ov-views; without the attribute nothing attaches.
let SCROLL_SCRIPT = '';
try {
    if (fs.existsSync(path.join(path.dirname(require.resolve('openvibe-shared/package.json')), 'ov-scroll.js'))) {
        SCROLL_SCRIPT = `<script src="${ovServe.url('ov-scroll.js')}" defer></script>`;
    }
} catch { /* without the shared package there are no shared scrollbars */ }
// The site's own places (the owner, 2026-10-28: "reanalyze all the nav bars… redundant… not front facing of what the
// important stuff is"): the five people use every visit carry an icon, the rest fold into the navbar's More (Shared
// 4.22). Search is the menu's orb by the logo and what shipped is the footer's.
const LINKS = [
    { key: 'vibe', label: 'Vibe', href: '/vibe', icon: 'wand' },
    { key: 'global', label: 'Global chat', href: '/', icon: 'globe' },
    { key: 'rooms', label: 'Rooms', href: '/rooms', icon: 'hash' },
    { key: 'messages', label: 'Messages', href: '/messages', icon: 'chat' },
    { key: 'inbox', label: 'Inbox', href: '/inbox', icon: 'inbox' },
    { key: 'servers', label: 'Servers', href: '/servers', more: true },
    { key: 'settings', label: 'Settings', href: '/settings', more: true },
];

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const hashes = new Map();
/** The content hash in a /web asset's URL: what `?v=` must equal for the bytes to be immutable. */
function assetVersion(rel) {
    if (!hashes.has(rel)) {
        let v = 'dev';
        try { v = crypto.createHash('sha256').update(fs.readFileSync(path.join(PUBLIC_DIR, rel))).digest('hex').slice(0, 10); } catch { /* missing asset */ }
        hashes.set(rel, v);
    }
    return hashes.get(rel);
}
// The names of the platforms the browser's list does not hold yet (server/chat/platforms.js unlistedNames): a data block,
// which never runs, read by public/web/relay-platforms.js. "<" is written as \u003c, so no name can end the block.
const RELAY_NAMES = () => `<script type="application/json" id="ov-relay-names">${JSON.stringify(require('../chat/platforms').unlistedNames()).replace(/</g, '\\u003c')}</script>\n`;
function asset(rel) {
    return `/web/${rel}?v=${assetVersion(rel)}`;
}

/** The site's links, with the signed-in person's unread counts (o.counts: { rooms, messages }). */
function links(o) {
    const counts = o.counts || {};
    return LINKS.map((l) => ({ key: l.key, href: l.href, icon: l.icon, more: l.more, label: counts[l.key] > 0 ? `${l.label} (${counts[l.key] > 99 ? '99+' : counts[l.key]})` : l.label }));
}

function navConfig(o, config, site = {}, siteLinks = null) {
    const counts = o.counts || {};
    return {
        service: site.service || 'chat',
        user: o.actor?.kind === 'user' ? o.actor.user : null,
        apiBase: NETWORK_URL,
        links: (siteLinks || site.links || links(o)).map((l) => ({ label: l.label, href: l.href, ...(l.icon ? { icon: l.icon } : {}), ...(l.more ? { more: true } : {}), active: o.active === l.key })),
        history: { type: 'conversation', title: o.title || site.name || SITE_NAME, image_url: o.historyImage || null, private: !!o.private, mature: !!o.mature },
        // The phone's bottom bar (Shared's app bar, appbar.js): Home, Servers, Vibe, Activity and You — one
        // bar for every OpenVibe app (the plan, 2026-11-09, stage V2).
        // The Activity place carries a dot while something in it is unread (Shared's appbar.js draws `dot`).
        appBar: require('./shell').APP_BAR.map(({ dot, ...l }) => ({ ...l, ...(dot ? { dot: !!counts.activity } : {}), active: o.active === l.page })),
        silentLogin: `${config.web.baseUrl}/auth/login?silent=1&next={url}`,
        sessionUrl: '/auth/me',
        loginUrl: `/auth/login?next=${encodeURIComponent(o.path || '/')}`,
        logoutUrl: '/auth/logout?next={path}',
        notificationsRealtime: true,   // the bell hears new notifications over OpenVibe.Events (Shared 1.22.0)
        // A page under the hash policy (no nonce) gets its prefetch rules from the Speculation-Rules header instead
        // (/speculation-rules.json): Chrome ignores 'inline-speculation-rules' beside hashes (plan 7.2, 12-09).
        ...(o.nonce ? {} : { speculate: false }),
    };
}

/**
 * The shared navbar's prefetch rules (openvibe-shared navbar.js hookMoves, the same three rules), served as a file
 * the Speculation-Rules header names on pages under the hash policy. Same-site pages are prefetched and prerendered
 * when the pointer settles; another OpenVibe site's links ([data-ov-net-link]) are prefetched.
 */
const SPECULATION_SAME_SITE = { and: [{ href_matches: '/*' }, { not: { href_matches: ['/auth/*', '/api/*', '/logout*', '/*logout*', '/signout*', '/internal/*', '/*.zip', '/*.pdf'] } }, { not: { selector_matches: '[data-no-prefetch], [download], [rel~=nofollow]' } }] };
const SPECULATION_RULES = Object.freeze({
    prefetch: [{ source: 'document', where: SPECULATION_SAME_SITE, eagerness: 'moderate' }, { source: 'document', where: { selector_matches: '[data-ov-net-link]' }, eagerness: 'moderate' }],
    prerender: [{ source: 'document', where: SPECULATION_SAME_SITE, eagerness: 'moderate' }],
});

/**
 * The policy's inline scripts by their content (plan 7.2): one sha256 source per inline <script> of the page, so the
 * same page gives the same policy and body (its ETag holds across visits), where a nonce changed both every time.
 * An inline script is one with no src; JSON-LD and other data blocks never run and need none.
 */
function inlineScriptHashes(html) {
    const out = new Set();
    const re = /<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = re.exec(html))) {
        const attrs = m[1] || '';
        if (/\ssrc\s*=/i.test(attrs)) continue;
        const type = /\stype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs);
        if (type && !/^(text|application)\/(javascript|ecmascript)$|^module$/i.test(type[1])) continue;
        out.add(`'sha256-${require('crypto').createHash('sha256').update(m[2], 'utf8').digest('base64')}'`);
    }
    return [...out];
}

/**
 * The pages' Content-Security-Policy. Chat renders other people's words live, so injected script is the risk this
 * stops: scripts only from this site (and Cloudflare's analytics beacon), inline ones only with this response's
 * nonce. Styles may be inline (style attributes), pictures and media come from anywhere over https (posted
 * pictures, avatars), and connections go to this site, Network (sign-in, the Frame) and Events (release and
 * notification streams). Checked on production pages with the policy attached before shipping (2026-10-17).
 */
function contentSecurityPolicy(nonce, wsOrigin = 'wss://openvibe.chat', partyProviders = false, hashes = null, frameAncestors = "'self'") {
    // hashes (plan 7.2): the page's inline scripts by content, and no nonce; its prefetch rules come from the
    // Speculation-Rules header. Otherwise the nonce, and 'inline-speculation-rules' for the navbar's rules (Shared 4.70).
    const inline = Array.isArray(hashes) ? hashes.join(' ') : `'nonce-${nonce}' 'inline-speculation-rules'`;
    return [
        "default-src 'self'",
        `script-src 'self'${inline ? ` ${inline}` : ''} https://static.cloudflareinsights.com${partyProviders ? ' https://www.youtube.com https://embed.twitch.tv' : ''}`,
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob: https:",
        "media-src 'self' blob: https:",
        "font-src 'self' data:",
        // https://openvibe.chat: on Chat's other host (openvibe.party) the shared navbar's Messages count and the Dock
        // still call Chat's DM API there (openvibe.party is on the credentialed CORS list, server/app.js).
        // https://openvibe.actor: a Vibe chat draws the agent's canvas beside it (plan HO9), only the two canvas
        // GETs and only with the person's own Bearer (the Actor API's CORS route).
        // https://openvibe.media: the composer sends a picked file to Media's attachments with the person's Bearer
        // (Shared ov-composer.js); without it every DM and room attachment failed as "The file did not upload" (12-13).
        `connect-src 'self' ${wsOrigin} https://openvibe.chat https://openvibe.media https://openvibe.actor https://openvibe.network https://openvibe.quest wss://openvibe.network https://openvibe.events wss://openvibe.events https://cloudflareinsights.com`,
        // A workspace room's shared screen: a screen share page from OpenVibe.Bot (rooms.screen_url).
        // https://openvibe.chat: the shared mini-player's chat embeds Chat's channel room on every site
        // it follows people to — on Chat's other host (openvibe.party, the party pages) 'self' is the
        // party origin, so the Chat frame needs naming here too (Shared #933 review).
        // https://openvibe.media: a PDF a message carries shows its pages in its file card when pressed (ov-files.js).
        `frame-src 'self' https://openvibe.bot https://openvibe.chat https://*.openvibe.link https://openvibe.media https://openvibe.network${partyProviders ? ' https://www.youtube-nocookie.com https://player.twitch.tv https://embed.twitch.tv' : ''}`,
        // In another OpenVibe site's frame (app-embed-pages.js): those sites; otherwise this one only.
        `frame-ancestors ${frameAncestors}`,
        "base-uri 'self'",
        "object-src 'none'",
        "form-action 'self' https://openvibe.network",
    ].join('; ');
}

/**
 * o: title, description, path, robots (required), body, active, actor, config, page (JSON for chat.js), nonce (the
 * response's CSP nonce: every inline <script> carries it), train (false: a person on the page said no to AI training),
 * prefs (the person's chat preferences: timestamps, compact, font_scale, show_badges), counts (unread
 * rooms/messages for the navigation), script / callScript / ringScript (public/web/chat.js, call.js, ring.js: a call
 * coming in, on every page of a signed-in person while calls are on), app (Vibe's full-window app, server/web/vibe-pages.js:
 * vibe.css + vibe-md.js + vibe.js, and no footer), kit (the network's conversation UI, openvibe-shared/thread: kit.css,
 * thread.css, kit-web.js and ov-thread.js; Vibe's pages and the support inbox), canvas (openvibe-shared's ov-canvas.js
 * on Vibe's chat pages: the agent's panel beside the chat, plan HO9), appScript and appStyle (the app's own
 * script and stylesheet instead of vibe.js and vibe.css: inbox.js and inbox.css), feedView
 * (a feed's card on the page: Shared's ov-feed + feed-view.css + feed-view.js, server/feeds/), scripts (more of
 * public/web's scripts by name, e.g. support.js), player (Shared's player.css + player.js: the network's video
 * player, for the pages that carry a video), footer ('full', the default, on front pages, directories and docs;
 * 'compact', one quiet line, on pages people work in: a room, a channel, a conversation, a task, settings),
 * inlineStyles (CSS the page needs and the site's stylesheet cannot hold: the rule that shows the picked block of a
 * pick block is written for the page, because there is one per block), site ({ name, service, links }: a page served
 * on another of Chat's hosts, openvibe.party, in the same Frame under its own name), crumbs (the trail a public page below
 * the home shows, `[{ name, url }]` with the last one without a url; the default is the site and the page's own title,
 * and `false` shows none), mainAttrs (attributes for the
 * <main>, e.g. openvibe.party's data-party="<slug>"), viewOpens (the public items the page shows, refs
 * { service, kind, id, site }: the first is the <main>'s data-ov-view-open, any other a hidden marker inside it;
 * openvibe-shared's ov-views.js opens each once, also after a move without a load, and stops it when the page is left,
 * so no script of Chat's calls OpenVibeViews.open), viewOpensAfterJoin (the page's opens wait for its room socket's
 * confirmed public join, below), party (a watch party's page: Shared's player.css/player.js and
 * ov-sync.js, then public/web/party.css and party.js, Opus's design), canonical: false (no canonical link or og:url:
 * a party's address carries its key, and a phone's Share would send the bare one).
 */
function renderPage(o) {
    const { config } = o;
    if (!o.robots) throw new TypeError('renderPage needs explicit robots');
    const site = o.site || {};
    // viewOpensAfterJoin (a room's, a channel's or a forum's page, whose room or server can be made private while it is
    // open): the markers wait as data-oc-view-wait, which ov-views.js does not read, and public/web/chat.js turns each
    // into data-ov-view-open only while its room socket has confirmed a public join (room_joined counted: true), and back
    // on a disconnect. A tab whose socket never joins, or is cut off, sends Media nothing it cannot vouch for.
    const viewAttr = o.viewOpensAfterJoin ? 'data-oc-view-wait' : 'data-ov-view-open';
    const views = (Array.isArray(o.viewOpens) ? o.viewOpens : []).filter((r) => r && r.service && r.kind && r.id != null)
        .map((r) => `${viewAttr}="${esc(`${r.service}:${r.kind}:${r.id}`)}"${r.site ? ` data-ov-view-site="${esc(r.site)}"` : ''}`);
    const siteName = site.name || SITE_NAME;
    const siteService = site.service || 'chat';
    const siteLinks = site.links || links(o);
    // fullTitle: a page that names the site itself (the front page) takes no suffix.
    const title = o.fullTitle || (o.title ? `${o.title} · ${siteName}` : siteName);
    // A public page below the home says where it sits (the owner, 12-27: pages say what they belong to): the trail is on
    // the page and in its structured data. A page may pass its own (`crumbs: [{ name, url }]`, the last without a url);
    // otherwise it is the site and the page's own title. The home, the pages kept out of the index and the app's own
    // screens (a room, a conversation, settings) show none.
    const pagePath = o.path || '/';
    const wantsCrumbs = o.crumbs !== false && !o.app && !o.shell && !o.embedded && pagePath !== '/' && /^index/.test(o.robots || '');
    const crumbs = !wantsCrumbs ? [] : (o.crumbs || [{ name: siteName, url: '/' }, { name: o.title || o.fullTitle || pagePath, url: pagePath }]);
    const base = String(config.web.baseUrl).replace(/\/+$/, '');
    const trail = crumbs.length
        ? `<nav class="oc-crumbs" aria-label="Breadcrumbs">${crumbs.map((c, i) => `${i ? ' / ' : ''}${c.url && i < crumbs.length - 1 ? `<a href="${esc(c.url)}">${esc(c.name)}</a>` : `<span aria-current="page">${esc(c.name)}</span>`}`).join('')}</nav>\n`
        : '';
    const jsonLd = [...[].concat(o.jsonLd || []), ...(crumbs.length ? [sharedSeo.jsonLd.breadcrumbs(crumbs.map((c) => ({ name: c.name, url: `${base}${c.url || pagePath}` })))] : [])];
    let head = sharedSeo.headTags({
        title, description: o.description || DEFAULT_DESCRIPTION, canonical: o.canonical === false ? undefined : `${config.web.baseUrl}${o.path || '/'}`,
        robots: o.robots, siteName, type: 'website', jsonLd: jsonLd.length ? jsonLd : undefined,
        // train: given only by a page that asked (the chat log, server/archive/ai-training.js); anything but true adds
        // noai, noimageai. Not given keeps the site's default.
        ...(Object.hasOwn(o, 'train') ? { train: o.train } : {}),
        // Indexable pages share the site's card (openvibe-shared/social); private ones advertise nothing.
        image: /^index/.test(o.robots) ? social.url('chat') : undefined, imageAlt: /^index/.test(o.robots) ? siteName : undefined,
    });
    // A public page names its Markdown twin and the site's llms.txt (openvibe-shared/agent-layer); gated and
    // private pages have no twin and advertise none.
    if (/^index/.test(o.robots)) head += '\n' + sharedSeo.linkHeaderTags(`${config.web.baseUrl}${o.path || '/'}`, `${config.web.baseUrl}/llms.txt`).head;
    const actor = o.actor || { kind: 'anonymous' };
    const who = actor.kind === 'user'
        ? `<span>Signed in as <span${nameAttr(actor.user, actor.user.username)}>${esc(actor.user.display_name || actor.user.username)}</span></span> · <a href="/auth/logout?next=${encodeURIComponent(o.path || '/')}">Sign out</a>`
        : `<a href="/auth/login?next=${encodeURIComponent(o.path || '/')}">Sign in with OpenVibe</a>`;
    const p = o.prefs || {};
    const cls = [p.compact ? 'oc-compact' : '', p.timestamps ? 'oc-times' : '', p.show_badges === false ? 'oc-nobadges' : ''].filter(Boolean).join(' ');
    const scale = typeof p.font_scale === 'number' ? ` style="--oc-scale:${Math.min(1.4, Math.max(0.8, p.font_scale))}"` : '';
    // 'none': the app shell's own pages (the plan, 2026-11-09, stage V2) have no footer: the conversation
    // fills the screen, and the phone's bottom bar is Shared's app bar.
    const footerVariant = o.footer === 'compact' ? 'compact' : (o.footer === 'none' ? 'none' : 'full');
    // The printed bar is drawn for the signed-in person, so the browser's init gets their user too (the same bar) but no
    // token: the page never prints one. Shared's navbar asks for the session only when it is given no user, so the boot
    // script below asks with refreshAuth(); without it the bell, presence, the Dock and a room box's Images and Files
    // (OpenVibeNavbar.viewerToken, the openvibe-navbar-auth event) never get the person's token.
    const navbar = navConfig(o, config, site, siteLinks);
    const personCard = o.script && ['global', 'room', 'dm'].includes(o.page?.view);
    // The shared box's look (ov-composer.css) is in the head wherever a box is mounted: Chat's own box (id="oc-compose",
    // public/web/composer.js) and the kit's (ov-thread.js loads ov-composer.js). ov-composer.js added it only when it
    // ran, so the mounted box was drawn for a moment without its look (a box three times as tall). It keeps the id
    // ov-composer.js looks for (ovc-styles), so the script uses this link and adds no second one, and it stays the
    // head's last stylesheet, where the script put it.
    const composerStyles = String(o.body || '').includes('id="oc-compose"') || Boolean(o.kit);
    const html = `<!DOCTYPE html>
<html lang="en"${o.embedded ? ` data-embed-origins="${esc((o.embedOrigins || []).join(' '))}"` : ''}>
<head>
<meta charset="utf-8">
${seasonSheet()}
${LOOK_BOOT}
<meta name="viewport" content="width=device-width, initial-scale=1">
${head}
${FRAME_HEAD}
${!o.embedded && frame.finishedNav ? frame.preloadTags() : ''}
${INSTALL_LINKS}
<link rel="stylesheet" href="${asset('chat.css')}">
${chatAiMark ? `<link rel="stylesheet" href="${ovServe.url('chat-ai-mark.css')}">` : ''}
<link rel="stylesheet" href="${ovServe.url('messages.css')}">
${o.script || o.relayLines || String(o.body || '').includes('ovln-') ? `<link rel="stylesheet" href="${ovServe.url('ov-relay-lines.css')}">` : ''}
${o.shell ? `<link rel="stylesheet" href="${asset('chat-shell.css')}">` : ''}
<link rel="stylesheet" href="${ovServe.url('items.css')}">
<script src="${ovServe.url('items.js')}" defer></script>
${o.showcase ? `<link rel="stylesheet" href="${ovServe.url('showcase.css')}">` : ''}
${o.upload ? `<link rel="stylesheet" href="${ovServe.url('ov-upload.css')}">` : ''}
${(o.inlineStyles || []).map((css) => `<style>${css}</style>`).join('\n')}
${o.kit || o.shell ? `<link rel="stylesheet" href="${ovServe.url('kit.css')}">` : ''}
${o.kit ? `<link rel="stylesheet" href="${ovServe.url('thread.css')}">` : ''}
${String(o.body || '').includes('data-ai-choice') ? `<link rel="stylesheet" href="${ovServe.url('ov-ai-choice.css')}">\n<script src="${ovServe.url('ov-ai-choice.js')}" defer></script>` : ''}
${o.app || o.appStyle ? `<link rel="stylesheet" href="${asset(o.appStyle || 'vibe.css')}">` : ''}
${o.feedView ? `<link id="ovfeed-css" rel="stylesheet" href="${ovServe.url('ov-feed.css')}">\n<link rel="stylesheet" href="${asset('feed-view.css')}">\n<script src="${ovServe.url('ov-feed.js')}" defer></script>\n<script src="${asset('feed-view.js')}" defer></script>` : ''}
${o.partyHome ? `<link rel="stylesheet" href="${asset('party-home.css')}">` : ''}
${o.player ? `<link rel="stylesheet" href="${ovServe.url('player.css')}">\n<script src="${ovServe.url('player.js')}" defer></script>` : ''}
${o.party ? `<link rel="stylesheet" href="${ovServe.url('player.css')}">\n<link rel="stylesheet" href="${asset('party.css')}">\n<script src="${ovServe.url('player.js')}" defer></script>\n<script src="${ovServe.url('ov-sync.js')}" defer></script>\n<script src="${asset('party-providers.js')}" defer></script>\n<script src="${asset('party-provider-sync.js')}" defer></script>\n<script src="${asset('party.js')}" defer></script>` : ''}
${o.script || o.app ? `<script src="${asset('agent-run-card.js')}" defer></script>` : ''}
${String(o.body || '').includes('id="oc-compose"') || o.app ? `<script src="${ovServe.url('messages.js')}" defer></script>` : ''}
${String(o.body || '').includes('oc-msg') || String(o.body || '').includes('oc-feed') || o.app ? `<link rel="stylesheet" href="${ovServe.url('ov-linkcard.css')}">\n<script src="${ovServe.url('ov-linkcard.js')}" defer></script>` : ''}
${o.script || String(o.body || '').includes('data-ovfv') || String(o.body || '').includes('ovfv-line') ? `<link rel="stylesheet" href="${ovServe.url('ov-files.css')}">\n<script src="${ovServe.url('ov-files.js')}" defer></script>\n<script src="${asset('file-card.js')}" defer></script>` : ''}
${composerStyles ? `<link id="ovc-styles" rel="stylesheet" href="${ovServe.url('ov-composer.css')}">` : ''}
${personCard || String(o.body || '').includes('oc-msg') || String(o.body || '').includes('oc-feed') ? `<script src="${ovServe.url('user-card.js')}" defer></script>\n` : ''}${personCard ? `<script src="${ovServe.url('ov-user.js')}" defer></script>\n` : ''}${String(o.body || '').includes('id="oc-compose"') ? `<script src="${ovServe.url('ov-composer.js')}" defer></script>\n<script src="${asset('composer.js')}" defer></script>` : ''}
${o.relayLines ? `<script src="${ovServe.url('ov-relay-lines.js')}" defer></script>` : ''}
${(o.scripts || []).map((n) => `<script src="${asset(n)}" defer></script>`).join('\n')}
<script src="${ovServe.url('theme-loader.js')}" defer></script>
${personCard ? `<script src="${ovServe.url('ov-glyphs.js')}" defer></script>` : ''}
${o.script || o.app ? `<script src="${ovServe.url('ov-home.js')}" defer></script>` : ''}
${VIEWS_SCRIPT}
${SCROLL_SCRIPT}
${o.embedded ? `<script src="${asset('embed-app.js')}"></script>` : `<script src="${ovServe.url('navbar.js')}" defer></script>`}
${String(o.body || '').includes('data-ov-machines') ? '<script src="/shared/machines.js" defer></script>' : ''}
${String(o.body || '').includes('data-ov-searchbox') ? `<script src="${ovServe.url('ov-searchbox.js')}" defer></script>` : ''}
${String(o.body || '').includes('data-ov-days') ? `<script src="${ovServe.url('ov-picker.js')}" defer></script>` : ''}
<script src="${ovServe.url('footer.js')}" defer></script>
${o.script && chatAiMark ? `<script src="${ovServe.url('chat-ai-mark-client.js')}" defer></script>` : ''}
${o.page?.roomCards ? `<script src="${asset('global-room-feed.js')}" defer></script>` : ''}
${o.script ? `${RELAY_NAMES()}<script src="${asset('relay-platforms.js')}" defer></script>
<script src="${ovServe.url('ov-relay-lines.js')}" defer></script>
<script src="${asset('chat-history.js')}" defer></script>
<script src="${asset('chat.js')}" defer></script>` : ''}
${(o.shell || o.page?.roomCards) ? `<script src="${asset('chat-shell.js')}" defer></script>` : ''}
${o.callScript ? `<script src="${asset('call.js')}" defer></script>` : ''}
${o.ringScript ? `<script src="${asset('ring.js')}" defer></script>` : ''}
${o.kit ? `<script src="${ovServe.url('kit-web.js')}" defer></script>\n<script src="${ovServe.url('ov-thread.js')}" defer></script>` : ''}
${o.canvas ? `<script src="${ovServe.url('ov-canvas.js')}" defer></script>` : ''}
${o.upload ? `<script src="${ovServe.url('ov-upload.js')}" defer></script>` : ''}
${o.app ? `<script src="${asset('vibe-md.js')}" defer></script>\n<script src="${asset(o.appScript || 'vibe.js')}" defer></script>` : ''}
${String(o.body || '').includes('data-vb-speak') ? `<script src="${ovServe.url('ov-speak.js')}" defer></script>\n<script src="${asset('vibe-speak.js')}" defer></script>` : ''}
</head>
<body class="${[cls, o.app ? 'oc-app-body' : '', o.embedded ? 'oc-embedded' : '', o.textPane ? 'oc-text-pane' : ''].filter(Boolean).join(' ')}"${scale}>
<a class="oc-skip" href="#main">Skip to content</a>
${o.embedded || o.textPane ? '' : frame.finishedNav ? frame.finishedNav({ name: siteName, service: siteService, home: '/', url: `${config.web.baseUrl}${o.path || '/'}`, navbar }) : frame.serverNav({ name: siteName, service: siteService, home: '/', links: siteLinks.map(({ label, href }) => ({ label, href })) })}
<main id="main" class="${o.app ? 'vb-wrap' : `oc-main${o.shell ? ' oc-main--shell' : (o.wide ? ' oc-main--wide' : '')}`}"${o.mainAttrs ? ` ${o.mainAttrs}` : ''}${views.length ? ` ${views[0]}` : ''}>
${views.slice(1).map((a) => `<span hidden ${a}></span>`).join('')}<noscript><p class="oc-account">${who}</p></noscript>
${trail}${frame.inlineIcons ? frame.inlineIcons(o.body || '') : o.body || ''}
</main>
${o.app || o.embedded || footerVariant === 'none' ? '' : frame.footer({ service: siteService, variant: footerVariant, updates: '/updates' })}
<script>
window.__OV_PAGE = ${JSON.stringify({ navbar, footer: { service: siteService, variant: footerVariant, mount: '#ov-footer', brandName: siteName, updates: '/updates' }, chat: o.page || null }).replace(/</g, '\\u003c')};
document.addEventListener('DOMContentLoaded', function () {
  try { if (window.OpenVibeNavbar) { OpenVibeNavbar.init(window.__OV_PAGE.navbar); if (window.__OV_PAGE.navbar.user && typeof OpenVibeNavbar.refreshAuth === 'function') OpenVibeNavbar.refreshAuth(); } } catch (e) { /* the Frame is optional */ }
  try { if (window.OpenVibeFooter) OpenVibeFooter.init(window.__OV_PAGE.footer); } catch (e) { /* */ }
});
</script>
</body>
</html>`;
    return o.nonce ? html.replace(/<script>/g, `<script nonce="${o.nonce}">`) : html;
}

/**
 * Terms, privacy and DMCA for this site (openvibe-shared/legal, the Frame's footer links them): Shared's page with the
 * same first paint as renderPage's pages. Its own ov_theme script (Shared's head tags) is swapped for LOOK_BOOT, which
 * runs that script only when look-boot painted nothing, so it cannot paint over the kept look; a page without it gets
 * LOOK_BOOT before its deferred theme loader. Anything that is not that page (open stats' JSON) passes as it is.
 */
function legalPages() {
    const legal = require('openvibe-shared/legal');
    const ovLegal = legal.handler({ id: 'chat', service: 'chat', host: 'openvibe.chat', name: SITE_NAME, profile: 'ugc' });
    const at = '<script src="/shared/theme-loader.js" defer></script>';
    const themeTag = THEME_JS ? `<script>${THEME_JS}</script>` : '';
    const withBoot = (body) => {
        const season = seasonSheet();
        // Shared 4.576+ legal pages carry their own first paint (shell.firstPaint: the season sheet, the display styles,
        // theme-first.js), after the inline theme script. Chat's boot is theme-first.js's code plus its link and ov_theme
        // rules, and it must follow the sheet: it takes theme-first.js's place, and no second sheet is added.
        const first = `<script src="${ovServe.url('theme-first.js')}"></script>`;
        if (season && body.includes('theme-season.css') && body.includes(first)) {
            return (themeTag ? body.replace(themeTag, '') : body).replace(first, () => LOOK_BOOT)
                .replace(at, `<script src="${ovServe.url('theme-loader.js')}" defer></script>`);
        }
        const boot = (season ? season + '\n' : '') + LOOK_BOOT;
        const doc = themeTag && body.includes(themeTag) ? body.replace(themeTag, () => boot) : body.replace(at, () => boot + at);
        return season ? doc.replace(at, `<script src="${ovServe.url('theme-loader.js')}" defer></script>`) : doc;
    };
    return function chatLegal(req, res, next) {
        const send = res.send.bind(res);
        res.send = (body) => send(typeof body === 'string' && body.includes(at) ? withBoot(body) : body);
        return ovLegal(req, res, next);
    };
}

module.exports = { renderPage, legalPages, contentSecurityPolicy, inlineScriptHashes, SPECULATION_RULES, asset, assetVersion, esc, SITE_NAME, DEFAULT_DESCRIPTION, NETWORK_URL };
