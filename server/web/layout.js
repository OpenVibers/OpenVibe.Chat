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
// The look before first paint (the owner, 12-25: the page flashes; plan L42, as on OpenVibe.Live). theme-loader.js
// loads deferred, and until it ran only Shared's critical script (app-icon headTags) painted, and only a theme the
// visitor picked (ov_theme): a visitor on the default look saw Chat's blue fallbacks turn teal, and one whose painted
// look is not ov_theme's (Auto light and dark, a season) saw it change too. look-boot paints what this browser painted
// last here (ov_paint, kept by theme-loader.js), or the look a link from another OpenVibe page carried. It comes after
// the critical script, so a browser from before it (ov_theme, no ov_paint yet) keeps that paint, and before any
// stylesheet. Not in a frame: embed-app.js puts the host's look on there.
// A link's look is taken only when it is newer than this browser's own choice, as theme-loader.js's adoptLook keeps it:
// Shared's look-boot paints the link's look first, so a link from an older OpenVibe tab painted its old colours over the
// theme just picked here until the loader ran (review of #1143). The loader takes the link's theme and its display each
// on its own date (ov_theme, ov_display, with its clamp of a date from the future; a display only when the link carries
// one), so the link's paint is the finished page's when it brings something newer and nothing it brings is replaced:
// each of its theme and display is either not older than this browser's, or the same as this browser's (the same
// built-in theme id; every display setting equal). With Paper on both, a newer theme here and a newer display on the
// link (Auto to Manual on a dark device), the page finishes in the link's light Paper, not in the dark Paper painted
// here last (review of #1143, point 3). Otherwise this browser's last paint. Should Shared's script change shape, Chat
// leaves look-boot out (the critical script still paints a picked theme, as before it) rather than paint a stale link.
// The link's paint is what its tab showed, and a tab trying a theme (?ov-try=, the gallery's preview) shows that theme
// while the link names the saved one (theme-loader.js lookToken: t is _shown.id, p the painted page). The loader here
// never paints the preview, so the link's paint is taken only when it is a paint of the link's theme (Y): a season's
// (a preview clears data-ov-season), the theme itself, or on Auto its other half (PAIRS, read from the pinned loader;
// a theme without one gives way to the default's half) in this device's light or dark. A preview of Vibe from a tab on
// Paper painted Vibe's dark colours here until the loader settled on Paper (review of #1143, point 3).
const LOADER_SRC = (() => { try { return fs.readFileSync(require.resolve('openvibe-shared/theme-loader'), 'utf8'); } catch { return ''; } })();
const PAIRS = (() => {
    try {
        const m = LOADER_SRC.match(/const PAIRS = (\{[^}]+\});/), d = LOADER_SRC.match(/const DEFAULT_ID = '([a-z0-9-]+)';/);
        const pairs = JSON.parse(m[1].replace(/'/g, '"'));
        return d && pairs[d[1]] ? { pairs, def: d[1] } : null;
    } catch { return null; }
})();
// A custom theme on a newer link is kept by the loader with the link's painted colours as its own (adoptLook: more than
// eight safe colours, an id it accepts), so when that theme is what this page shows (Manual, or on Auto its mode is this
// device's: MODES, else its --color-scheme) the finished page wears the link's paint, a preview's too. A newer Ocean
// Deep customized on Manual, followed from a tab previewing Paper, painted the dark Paper kept here (Hacker) until the
// loader painted Paper (review of #1143, point 3 of the third round).
const MODES = (() => {
    try { return JSON.parse(LOADER_SRC.match(/const MODES = (\{[^}]+\});/)[1].replace(/'/g, '"')); } catch { return null; }
})();
const SCHEME_AT = require('openvibe-shared/look-boot').KEYS.indexOf('--color-scheme');
const LINK_TAKEN = 'if(L&&L.v===1)P=L.p}';
const LINK_IF_NEWER = 'if(L&&L.v===1){var N=Date.now(),C=function(x){x=Number(x)||0;return x>N+6e4?N:x},'
    + "R=function(k){try{var o=JSON.parse(localStorage.getItem(k)||'null');return o&&typeof o==='object'?o:null}catch(e){return null}},"
    + "G=function(o){return o&&Number(o.at)>0?Number(o.at):0},o=R('ov_theme'),q=R('ov_display'),E=L.d&&typeof L.d==='object',"
    + 'T=C(L.ta),D=E?C(L.da):0,t=G(o),s=G(q),H=!!(o&&L.t&&!L.c&&!o.custom&&(o.id||o.slug)===L.t),Q=!!(E&&q),j,'
    + `F=${PAIRS ? JSON.stringify(PAIRS.pairs) : 'null'},A=L.p&&typeof L.p==='object'&&L.p.a&&typeof L.p.a==='object'?L.p.a:{},`
    + "x=A['data-theme'],M=A['data-theme-mode'],U=E&&L.d.scheme==='auto',"
    + "W=U&&typeof matchMedia==='function'?(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'):'',"
    + "Y=typeof x==='string'&&!!L.t&&(!!A['data-ov-season']||(x===L.t&&!U)||(U&&(!W||!M||M===W)&&(x===L.t||!!F&&(F[L.t]?x===F[L.t]"
    + `:(x===${JSON.stringify(PAIRS ? PAIRS.def : '')}||x===${JSON.stringify(PAIRS ? PAIRS.pairs[PAIRS.def] : '')})))));`
    + `var O=${MODES ? JSON.stringify(MODES) : 'null'},B=L.p&&typeof L.p==='object'&&Array.isArray(L.p.k)?L.p.k:null,n=0,i,`
    + "Z=!!L.c&&T>t&&!!B&&/^[a-z0-9][a-z0-9-]{0,63}$/.test(String(L.t||''))"
    + `&&(!U||!!O&&(O[L.t]||(String(B[${SCHEME_AT}]||'')==='light'?'light':'dark'))===(W||'dark'));`
    + "if(Z)for(i=0;i<K.length;i++)if(String(B[i]||'')&&ok.test(String(B[i]||'')))n++;if(n<9)Z=false;Y=Y||Z;"
    + "if(Q)for(j in L.d)if(j!=='at'&&String(L.d[j])!==String(q[j]))Q=false;"
    + 'if(Y&&(T>t||D>s)&&(T>=t||H)&&(D>=s||Q))P=L.p}}';
const SHARED_BOOT = require('openvibe-shared/look-boot').BOOT;
const BOOT = SHARED_BOOT.split(LINK_TAKEN).length === 2 ? SHARED_BOOT.replace(LINK_TAKEN, () => LINK_IF_NEWER) : '';
const LOOK_BOOT = BOOT ? `<script>${BOOT}</script>` : '';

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
        `frame-src 'self' https://openvibe.bot https://openvibe.chat https://*.openvibe.link https://openvibe.network${partyProviders ? ' https://www.youtube-nocookie.com https://player.twitch.tv https://embed.twitch.tv' : ''}`,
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
 * on another of Chat's hosts, openvibe.party, in the same Frame under its own name), mainAttrs (attributes for the
 * <main>, e.g. openvibe.party's data-party="<slug>"), party (a watch party's page: Shared's player.css/player.js and
 * ov-sync.js, then public/web/party.css and party.js, Opus's design), canonical: false (no canonical link or og:url:
 * a party's address carries its key, and a phone's Share would send the bare one).
 */
function renderPage(o) {
    const { config } = o;
    if (!o.robots) throw new TypeError('renderPage needs explicit robots');
    const site = o.site || {};
    const siteName = site.name || SITE_NAME;
    const siteService = site.service || 'chat';
    const siteLinks = site.links || links(o);
    // fullTitle: a page that names the site itself (the front page) takes no suffix.
    const title = o.fullTitle || (o.title ? `${o.title} · ${siteName}` : siteName);
    let head = sharedSeo.headTags({
        title, description: o.description || DEFAULT_DESCRIPTION, canonical: o.canonical === false ? undefined : `${config.web.baseUrl}${o.path || '/'}`,
        robots: o.robots, siteName, type: 'website', jsonLd: o.jsonLd,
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
    const html = `<!DOCTYPE html>
<html lang="en"${o.embedded ? ` data-embed-origins="${esc((o.embedOrigins || []).join(' '))}"` : ''}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${head}
${appIcon.headTags({ site: 'network' })}
${o.embedded ? '' : LOOK_BOOT}
${INSTALL_LINKS}
<link rel="stylesheet" href="${asset('chat.css')}">
${chatAiMark ? `<link rel="stylesheet" href="${ovServe.url('chat-ai-mark.css')}">` : ''}
<link rel="stylesheet" href="${ovServe.url('messages.css')}">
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
${String(o.body || '').includes('oc-msg') || String(o.body || '').includes('oc-feed') ? `<script src="${ovServe.url('user-card.js')}" defer></script>\n` : ''}${String(o.body || '').includes('id="oc-compose"') ? `<script src="${ovServe.url('ov-composer.js')}" defer></script>\n<script src="${asset('composer.js')}" defer></script>` : ''}
${(o.scripts || []).map((n) => `<script src="${asset(n)}" defer></script>`).join('\n')}
<script src="${ovServe.url('theme-loader.js')}" defer></script>
${o.script && o.page?.view === 'global' ? `<script src="${ovServe.url('ov-glyphs.js')}" defer></script>` : ''}
${VIEWS_SCRIPT}
${SCROLL_SCRIPT}
${o.embedded ? `<script src="${asset('embed-app.js')}"></script>` : `<script src="${ovServe.url('navbar.js')}" defer></script>`}
${String(o.body || '').includes('data-ov-machines') ? '<script src="/shared/machines.js" defer></script>' : ''}
<script src="${ovServe.url('footer.js')}" defer></script>
${o.script && chatAiMark ? `<script src="${ovServe.url('chat-ai-mark-client.js')}" defer></script>` : ''}
${o.page?.roomCards ? `<script src="${asset('global-room-feed.js')}" defer></script>` : ''}
${o.script ? `<script src="${asset('chat-history.js')}" defer></script>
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
<body class="${[cls, o.app ? 'oc-app-body' : '', o.embedded ? 'oc-embedded' : ''].filter(Boolean).join(' ')}"${scale}>
<a class="oc-skip" href="#main">Skip to content</a>
${o.embedded ? '' : frame.serverNav({ name: siteName, service: siteService, home: '/', links: siteLinks.map(({ label, href }) => ({ label, href })) })}
<main id="main" class="${o.app ? 'vb-wrap' : `oc-main${o.shell ? ' oc-main--shell' : (o.wide ? ' oc-main--wide' : '')}`}"${o.mainAttrs ? ` ${o.mainAttrs}` : ''}>
<noscript><p class="oc-account">${who}</p></noscript>
${o.body || ''}
</main>
${o.app || o.embedded || footerVariant === 'none' ? '' : frame.footer({ service: siteService, variant: footerVariant, updates: '/updates' })}
<script>
window.__OV_PAGE = ${JSON.stringify({ navbar: navConfig(o, config, site, siteLinks), footer: { service: siteService, variant: footerVariant, mount: '#ov-footer', brandName: siteName, updates: '/updates' }, chat: o.page || null }).replace(/</g, '\\u003c')};
document.addEventListener('DOMContentLoaded', function () {
  try { if (window.OpenVibeNavbar) OpenVibeNavbar.init(window.__OV_PAGE.navbar); } catch (e) { /* the Frame is optional */ }
  try { if (window.OpenVibeFooter) OpenVibeFooter.init(window.__OV_PAGE.footer); } catch (e) { /* */ }
});
</script>
</body>
</html>`;
    return o.nonce ? html.replace(/<script>/g, `<script nonce="${o.nonce}">`) : html;
}

/**
 * Terms, privacy and DMCA for this site (openvibe-shared/legal, the Frame's footer links them): Shared's page with
 * look-boot after its critical script and before its deferred theme loader, as on renderPage's pages and on
 * OpenVibe.Live's legal pages. Anything that is not that page (open stats' JSON) passes as it is.
 */
function legalPages() {
    const legal = require('openvibe-shared/legal');
    const ovLegal = legal.handler({ id: 'chat', service: 'chat', host: 'openvibe.chat', name: SITE_NAME, profile: 'ugc' });
    const at = '<script src="/shared/theme-loader.js" defer></script>';
    return function chatLegal(req, res, next) {
        const send = res.send.bind(res);
        res.send = (body) => send(typeof body === 'string' && body.includes(at) ? body.replace(at, () => LOOK_BOOT + at) : body);
        return ovLegal(req, res, next);
    };
}

module.exports = { renderPage, legalPages, contentSecurityPolicy, inlineScriptHashes, SPECULATION_RULES, asset, assetVersion, esc, SITE_NAME, DEFAULT_DESCRIPTION, NETWORK_URL };
