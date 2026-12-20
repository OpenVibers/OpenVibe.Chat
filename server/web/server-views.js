'use strict';
/**
 * A server owner's real view numbers (12-16, Task 8): GET OpenVibe.Media's /api/v1/views/counts with real=1.
 *
 * Ownership is derived server-side on the settings route (can.owner), then Chat reads Media with its own service
 * principal after the check — never a browser-supplied creator and never another person's token. Media ignores
 * client-provided chat ownership for the same reason.
 *
 * A server's ref is { service: 'chat', kind: 'server', id: <server slug> }; the answer is
 * { ref, counts: { views, peak_concurrent, ...real } }. Any failure is null: the settings page still renders.
 */
const config = require('../config');

async function authHeadersFor(opts = {}) {
    if (typeof opts.authHeaders === 'function') return await opts.authHeaders();
    if (Object.prototype.hasOwnProperty.call(opts, 'token')) return opts.token ? { Authorization: `Bearer ${opts.token}` } : null;
    try { return await require('../net/service-auth').headers('openvibe.media', config.media.scope); }
    catch { return null; }
}

async function countsForServer(server, tokenOrOpts, maybeOpts = {}) {
    const opts = typeof tokenOrOpts === 'string' ? { ...maybeOpts, token: tokenOrOpts }
        : (tokenOrOpts && typeof tokenOrOpts === 'object' ? tokenOrOpts : maybeOpts);
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    const timeoutMs = opts.timeoutMs || 1500;
    const slug = String((server && server.slug) || '');
    if (!slug) return null;
    try {
        const auth = await authHeadersFor(opts);
        if (!auth) return null;
        const base = String(opts.mediaUrl || (config.media && config.media.baseUrl) || 'http://127.0.0.1:4100').replace(/\/+$/, '');
        const u = new URL(`${base}/api/v1/views/counts`);
        u.searchParams.set('service', 'chat');
        u.searchParams.set('kind', 'server');
        u.searchParams.set('id', slug);
        u.searchParams.set('real', '1');
        const res = await fetchImpl(u.href, {
            headers: { Accept: 'application/json', ...auth },
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res || !res.ok) return null;
        const body = await res.json().catch(() => null);
        const counts = body && body.counts && typeof body.counts === 'object' ? body.counts : null;
        return counts ? { ref: { service: 'chat', kind: 'server', id: slug }, counts } : null;
    } catch { return null; }
}

/**
 * Per-room real opens for a server's rooms, for the owner's audience panel: one /counts call with `ids=` using the
 * same service-principal auth after the route's owner check. Returns { [room id]: counts } or null on failure.
 */
async function countsForRooms(rooms, tokenOrOpts, maybeOpts = {}) {
    const opts = typeof tokenOrOpts === 'string' ? { ...maybeOpts, token: tokenOrOpts }
        : (tokenOrOpts && typeof tokenOrOpts === 'object' ? tokenOrOpts : maybeOpts);
    const service = opts.service || 'chat';
    const kind = opts.kind || 'room';
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    const timeoutMs = opts.timeoutMs || 1500;
    const ids = (Array.isArray(rooms) ? rooms : []).map((r) => String(r && r.id != null ? r.id : r || '')).filter((id) => /^\d+$/.test(id));
    if (!ids.length) return null;
    try {
        const auth = await authHeadersFor(opts);
        if (!auth) return null;
        const base = String(opts.mediaUrl || (config.media && config.media.baseUrl) || 'http://127.0.0.1:4100').replace(/\/+$/, '');
        const u = new URL(`${base}/api/v1/views/counts`);
        u.searchParams.set('service', service);
        u.searchParams.set('kind', kind);
        u.searchParams.set('ids', ids.slice(0, 200).join(','));
        u.searchParams.set('real', '1');
        const res = await fetchImpl(u.href, {
            headers: { Accept: 'application/json', ...auth },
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
