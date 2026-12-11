'use strict';
/**
 * A message that is one GIF link plays as the GIF, in every chat that draws [gif:] (12-11; the owner, after a viewer's
 * pasted Tenor page showed as a bare address: "add tenor gif support to all chats", "make sure our modular
 * multi-platform GIF support … supports just direct links in the chat").
 *
 *   asGifTag(text) → '[gif:<the GIF file>]' when the whole message is one link to a GIF, else the text as it was
 *
 * Known without a request:
 *   - a GIF file on Tenor, Giphy or KLIPY (GIF_HOSTS; .gif or .webp): the shared composer sends a picked KLIPY GIF
 *     as its bare address, and people paste files;
 *   - a Giphy page (giphy.com/gifs/<slug>-<id>, giphy.com/embed/<id>, gph.is is not followed) → its media file.
 * Read once through the link previews' guarded fetch (link-previews.js fetchFollowing: egress-checked public https,
 * two redirects, 4 s, 512 KiB, no cookies) and kept a day, at most 2.5 s at send time (slower: the link stays a link):
 *   - a Tenor page (tenor.com/view/…, tenor.com/<lang>/view/…) → its og:image, a media1.tenor.com GIF.
 * KLIPY pages draw their picture in the browser (no og:image), so a KLIPY page link stays a link with its preview.
 */
const GIF_HOSTS = Object.freeze([
    'media.tenor.com', 'media1.tenor.com', 'c.tenor.com',
    'media.giphy.com', 'media0.giphy.com', 'media1.giphy.com', 'media2.giphy.com', 'media3.giphy.com', 'media4.giphy.com', 'i.giphy.com',
    'static.klipy.com',
]);
const FILE = /\.(gif|webp)$/i;
const TENOR_PAGE = /^\/(?:[a-z]{2}(?:-[A-Za-z]{2})?\/)?view\/[A-Za-z0-9%_.-]+-\d{4,}\/?$/;
const GIPHY_PAGE = /^\/(?:gifs|embed|clips)\/(?:[A-Za-z0-9-]*-)?([A-Za-z0-9]{6,})\/?$/;
const CACHE_MS = 86_400_000;
const WAIT_MS = 2500;
const cache = new Map();   // page url → { at, gif|null }

let _fetch = null;          // tests: (url) => { status, body }
const fetchPage = (url) => (_fetch ? _fetch(url) : require('./link-previews').fetchFollowing(url));

/** The one https address a message is, or null. */
function onlyLink(text) {
    const t = String(text || '').trim();
    if (!/^https:\/\/\S+$/i.test(t) || t.length > 2048) return null;
    try {
        const u = new URL(t);
        return u.username || u.password ? null : u;
    } catch { return null; }
}

/** A GIF file address on a known host, as is. */
function directGif(u) {
    return GIF_HOSTS.includes(u.hostname) && FILE.test(u.pathname) ? `https://${u.hostname}${u.pathname}` : null;
}

function giphyGif(u) {
    if (!/^(www\.)?giphy\.com$/i.test(u.hostname)) return null;
    const m = GIPHY_PAGE.exec(u.pathname);
    return m ? `https://media.giphy.com/media/${m[1]}/giphy.gif` : null;
}

function tenorPage(u) {
    return /^(www\.)?tenor\.com$/i.test(u.hostname) && TENOR_PAGE.test(u.pathname) ? `https://tenor.com${u.pathname}` : null;
}

/** The GIF a Tenor page shows: its og:image (or twitter:image) when that is a GIF file on Tenor's media hosts. */
function tenorGifOf(html) {
    const metas = String(html || '').match(/<meta\b[^>]*>/gi) || [];
    for (const want of ['og:image', 'twitter:image']) {
        for (const tag of metas) {
            const key = /(?:property|name)\s*=\s*"([^"]+)"/i.exec(tag);
            const val = /content\s*=\s*"([^"]+)"/i.exec(tag);
            if (!key || !val || key[1].toLowerCase() !== want) continue;
            try {
                const g = directGif(new URL(val[1].replace(/&amp;/g, '&')));
                if (g) return g;
            } catch { /* the next tag */ }
        }
    }
    return null;
}

async function resolveTenor(page) {
    const hit = cache.get(page);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.gif;
    let gif = null;
    try {
        let timer = null;
        const late = new Promise((r) => { timer = setTimeout(() => r(null), WAIT_MS); });
        const res = await Promise.race([fetchPage(page), late]).finally(() => clearTimeout(timer));
        gif = res && res.body ? tenorGifOf(String(res.body)) : null;
    } catch { gif = null; }
    cache.set(page, { at: Date.now(), gif });
    if (cache.size > 5000) cache.delete(cache.keys().next().value);
    return gif;
}

/** The message as a [gif:] tag when it is one link to a GIF; otherwise unchanged. Never throws. */
async function asGifTag(text) {
    const u = onlyLink(text);
    if (!u) return text;
    const direct = directGif(u) || giphyGif(u);
    if (direct) return `[gif:${direct}]`;
    const page = tenorPage(u);
    if (page) {
        const gif = await resolveTenor(page);
        if (gif) return `[gif:${gif}]`;
    }
    return text;
}

module.exports = {
    asGifTag, onlyLink, directGif, giphyGif, tenorPage, tenorGifOf, GIF_HOSTS,
    _setFetch(fn) { _fetch = fn || null; }, _reset() { _fetch = null; cache.clear(); },
};
