'use strict';
/**
 * OpenVibe.Video's watch pages, as Watch Together reads them (MediaHub /api/v1/video/watchable): what a party plays for
 * a watch page, whether a watch page plays a given file, and what the party home offers to pick.
 *
 * A person pastes a watch page (openvibe.video/watch?v=…), not a file: Video says which file plays, its title and its
 * picture, for anything anyone with the link may watch (public or unlisted, ready, no content label). The home's grid
 * is Video's latest. Both are read from the server with a short timeout and cached a minute; Video slow or down leaves
 * the grid out and a pasted page unresolved (the person is told), never a broken party.
 *
 * A watch page named as a file's source is believed only on a fresh answer from Video that this page plays this very
 * file (vouchedSource). Every way a party starts (openvibe.party/new, POST /api/chat/parties, the rooms API) reaches
 * it through parties.createMedia, so no path skips it. An answer kept from before Video stopped answering is not one.
 */

// A test names its own stand-in; a test that does not never reaches the real site.
const videoUrl = () => String(process.env.CHAT_PARTY_VIDEO_URL || (process.env.NODE_ENV === 'test' ? '' : 'https://openvibe.video')).replace(/\/+$/, '');
const PAGE_HOSTS = new Set(['openvibe.video', 'www.openvibe.video', 'openvibe.live', 'www.openvibe.live']);
const watchCache = new Map();   // key → { at, value, kept } (kept: Video did not answer; this is the last answer it gave)

/**
 * Video's answer for a fixed path, or null. `fresh` callers never take the last answer kept while Video does not
 * answer: for them a timeout or a refused connection is "Video did not say so".
 */
async function fromVideo(what, path, { fresh = false } = {}) {
    const at = videoUrl();
    if (!at) return null;
    const key = `${at} ${what}`;
    const hit = watchCache.get(key);
    if (hit && Date.now() - hit.at < 60_000 && !(fresh && hit.kept)) return hit.value;
    let value = null;
    let kept = false;
    try {
        const r = await fetch(`${at}${path}`, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(2500) });
        value = r.ok ? await r.json() : null;
    } catch {
        if (fresh) return null;
        value = hit ? hit.value : null;
        kept = !!hit;
    }
    if (watchCache.size > 500) watchCache.clear();
    watchCache.set(key, { at: Date.now(), value, kept });
    return value;
}

const httpsOrNull = (v) => (typeof v === 'string' && /^https:\/\/[^\s"'<>]{1,2048}$/.test(v) ? v : null);
const isWatchPage = (url) => { try { const u = new URL(url); return PAGE_HOSTS.has(u.hostname.toLowerCase()); } catch { return false; } };

/** A watch page's party media: { media, title, source_url, thumbnail_url } — or null when it is not one Video vouches for. */
async function watchablePage(url, { fresh = false } = {}) {
    let u;
    try { u = new URL(url); } catch { return null; }
    if (u.protocol !== 'https:' || !PAGE_HOSTS.has(u.hostname.toLowerCase())) return null;
    const item = await fromVideo(`one:${url}`, `/api/v1/video/watchable?url=${encodeURIComponent(url)}`, { fresh });
    const media = item && httpsOrNull(item.file_url);
    if (!media) return null;
    return { media, title: String(item.title || '').slice(0, 200), source_url: httpsOrNull(item.page_url) || url, thumbnail_url: httpsOrNull(item.thumbnail_url) };
}

/**
 * The watch page `source` as the source of the file `media`: the page (canonical address, title, picture) only when
 * Video answers now that it plays exactly this file; null when it plays another file, is private or unknown, Video
 * does not answer, or `media` is not a file address (a Media ref is nothing Video can vouch for).
 */
async function vouchedSource(media, source) {
    if (typeof media !== 'string' || !isWatchPage(source)) return null;
    const page = await watchablePage(source, { fresh: true });
    return page && page.media === media ? page : null;
}

async function latestWatchable() {
    const doc = await fromVideo('latest', '/api/v1/video/watchable/latest?limit=8');
    return (doc && Array.isArray(doc.items) ? doc.items : [])
        .filter((x) => x && httpsOrNull(x.page_url) && isWatchPage(x.page_url) && typeof x.title === 'string')
        .slice(0, 8);
}

module.exports = { isWatchPage, watchablePage, vouchedSource, latestWatchable };
