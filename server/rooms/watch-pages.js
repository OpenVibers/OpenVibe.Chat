'use strict';
/**
 * OpenVibe.Video's watch pages, as Watch Together reads them (MediaHub /api/v1/video/watchable): what a party plays for
 * a watch page, whether a watch page plays a given file, and what the party home offers to pick.
 *
 * A person pastes a watch page (openvibe.video/watch?v=…), not a file: Video says which file plays, its title and its
 * picture, for anything anyone with the link may watch (public or unlisted, ready, no content label). The home's grid
 * is Video's latest. Both are read from the server with a short timeout and cached a minute; Video slow or down leaves
 * the grid out and a pasted page unresolved (the person is told to try again), never a broken party.
 *
 * A watch page named as a file's source is believed only when Video answers that this page plays this very file
 * (vouchedSource). Every way a party starts (openvibe.party/new, POST /api/chat/parties, the rooms API) reaches it
 * through parties.createMedia, so no path skips it. Video not answering is never a yes: no old answer is used.
 */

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
const isWatchPage = (url) => { try { const u = new URL(url); return PAGE_HOSTS.has(u.hostname.toLowerCase()); } catch { return false; } };

/**
 * A watch page's party media: { page: { media, title, source_url, thumbnail_url } }, or { refused } with why:
 * 'not_openvibe' (not a watch page), 'down' (Video did not answer) or 'not_watchable' (Video says no
 * anyone-with-the-link video is there).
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

/**
 * The watch page `source` as the source of the file `media`: the page (canonical address, title, picture) only when
 * Video answers that it plays exactly this file; null when it plays another file, is private or unknown, Video
 * does not answer, or `media` is not a file address (a Media ref is nothing Video can vouch for).
 */
async function vouchedSource(media, source) {
    if (typeof media !== 'string' || !isWatchPage(source)) return null;
    const { page } = await watchablePage(source);
    return page && page.media === media ? page : null;
}

async function latestWatchable() {
    const doc = (await fromVideo('latest', '/api/v1/video/watchable/latest?limit=8', { keepFailure: true, isAnswer: (b) => !!b && typeof b === 'object' && Array.isArray(b.items) })).value;
    return (doc && Array.isArray(doc.items) ? doc.items : [])
        .filter((x) => x && httpsOrNull(x.page_url) && isWatchPage(x.page_url) && typeof x.title === 'string')
        .slice(0, 8);
}

module.exports = { isWatchPage, watchablePage, vouchedSource, latestWatchable };
