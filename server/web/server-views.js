'use strict';
/**
 * A server owner's real view numbers (12-16, Task 8): GET OpenVibe.Media's /api/v1/views/counts with real=1, using the
 * owner's own Network token (the ov_token cookie's JWT) — never a service token and never anyone else's token.
 *
 * A server's ref is { service: 'chat', kind: 'server', id: <server slug> }; the events sent from the server page carry
 * the owner's subject as `creator`, so Media answers the owner's token with the real counts. The answer is
 * { ref, counts: { views, peak_concurrent, ...real } } (people, watched, engaged, completed, watch_seconds,
 * avg_watch_seconds, click_through, bot_share, by_site). Any failure is null: the settings page still renders.
 */
const config = require('../config');

async function countsForServer(server, token, { fetchImpl = globalThis.fetch, timeoutMs = 1500, mediaUrl } = {}) {
    const slug = String((server && server.slug) || '');
    if (!slug || !token) return null;
    try {
        const base = String(mediaUrl || (config.media && config.media.baseUrl) || 'http://127.0.0.1:4100').replace(/\/+$/, '');
        const u = new URL(`${base}/api/v1/views/counts`);
        u.searchParams.set('service', 'chat');
        u.searchParams.set('kind', 'server');
        u.searchParams.set('id', slug);
        u.searchParams.set('real', '1');
        const res = await fetchImpl(u.href, {
            headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res || !res.ok) return null;
        const body = await res.json().catch(() => null);
        const counts = body && body.counts && typeof body.counts === 'object' ? body.counts : null;
        return counts ? { ref: { service: 'chat', kind: 'server', id: slug }, counts } : null;
    } catch { return null; }
}

/**
 * Per-room real opens for a server's rooms, for the owner's audience panel: one /counts call with `ids=` and the
 * owner's own token. Returns { [room id]: counts } (the same counts shape as countsForServer) or null on failure.
 */
async function countsForRooms(rooms, token, { fetchImpl = globalThis.fetch, timeoutMs = 1500, mediaUrl, service = 'chat', kind = 'room' } = {}) {
    const ids = (Array.isArray(rooms) ? rooms : []).map((r) => String(r && r.id != null ? r.id : r || '')).filter((id) => /^\d+$/.test(id));
    if (!ids.length || !token) return null;
    try {
        const base = String(mediaUrl || (config.media && config.media.baseUrl) || 'http://127.0.0.1:4100').replace(/\/+$/, '');
        const u = new URL(`${base}/api/v1/views/counts`);
        u.searchParams.set('service', service);
        u.searchParams.set('kind', kind);
        u.searchParams.set('ids', ids.slice(0, 200).join(','));
        u.searchParams.set('real', '1');
        const res = await fetchImpl(u.href, {
            headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res || !res.ok) return null;
        const body = await res.json().catch(() => null);
        const counts = body && body.counts && typeof body.counts === 'object' ? body.counts : null;
        if (!counts) return null;
        const out = {};
        for (const id of ids) {
            const c = counts[`${service}:${kind}:${id}`];
            if (c && typeof c === 'object') out[id] = c;
        }
        return out;
    } catch { return null; }
}

module.exports = { countsForServer, countsForRooms };
