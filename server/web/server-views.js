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


// Trusted ownership: Chat tells Media's view store who owns a chat server/room ref (only Chat's service
// principal may call it). A small TTL cache avoids repeating the binding on every page render.
const OWNER_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const OWNER_TTL_MS = 5 * 60_000;
const _ownersSynced = new Map();

/**
 * Bind the trusted owner of chat view refs in Media ({ kind: 'server'|'channel'|'room', id, owner }). Best effort:
 * returns true when Media accepted it (or every ref was still fresh in cache), false otherwise. Never throws.
 */
async function syncOwnership(refs, opts = {}) {
    const list = (Array.isArray(refs) ? refs : []).map((r) => ({
        kind: String((r && r.kind) || ''),
        id: r && r.id != null ? String(r.id) : '',
        owner: r && r.owner ? String(r.owner) : null,
    })).filter((r) => ['server', 'channel', 'room'].includes(r.kind) && r.id && r.id.length <= 200 && (!r.owner || OWNER_RE.test(r.owner)));
    if (!list.length) return false;
    const now = Date.now();
    const fresh = list.filter((r) => {
        const state = _ownersSynced.get(`${r.kind}:${r.id}`);
        return !(state && state.owner === (r.owner || '') && now - state.at < OWNER_TTL_MS);
    });
    if (!fresh.length) return true;
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    const timeoutMs = opts.timeoutMs || 1000;
    try {
        const auth = await authHeadersFor(opts);
        if (!auth) return false;
        const base = String(opts.mediaUrl || (config.media && config.media.baseUrl) || 'http://127.0.0.1:4100').replace(/\/+$/, '');
        const res = await fetchImpl(`${base}/internal/views/chat-ownership`, {
            method: 'POST',
            headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...auth },
            body: JSON.stringify({ refs: fresh }),
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res || !res.ok) return false;
        for (const r of fresh) {
            if (_ownersSynced.size > 5000) _ownersSynced.clear();
            // One current owner per ref: an A→B→A transfer inside the TTL must still tell Media about the final A.
            _ownersSynced.set(`${r.kind}:${r.id}`, { owner: r.owner || '', at: now });
        }
        return true;
    } catch { return false; }
}

function resetOwnershipCache() { _ownersSynced.clear(); }

// Startup backfill bounds: a large deployment could have tens of thousands of chat refs; page the keyset reads
// (servers, rooms and standalone rooms) and flush to Media in 200-ref batches so memory stays bounded, with an
// explicit overall ceiling on one startup pass. Remaining refs are picked up by the next deployment/startup.
const BACKFILL_PAGE_SIZE = 200;
const BACKFILL_MAX_REFS = 20000;

/**
 * Backfill trusted ownership in Media for existing public Chat servers, their channel rooms, and standalone
 * public rooms. Best effort, keyset-paged and batched at Media's 200-ref limit; stops after maxRefs refs
 * (default BACKFILL_MAX_REFS) and reports `capped: true` when the ceiling was hit.
 * Returns { refs, batches, ok, capped }.
 */
async function backfillOwnership(opts = {}) {
    const db = require('../db/database');
    const pageSizeRaw = parseInt(opts.pageSize, 10);
    const pageSize = Number.isFinite(pageSizeRaw) && pageSizeRaw > 0 ? Math.min(1000, pageSizeRaw) : BACKFILL_PAGE_SIZE;
    const maxRaw = parseInt(opts.maxRefs, 10);
    const maxRefs = Number.isFinite(maxRaw) && maxRaw > 0 ? Math.min(100000, maxRaw) : BACKFILL_MAX_REFS;
    let refs = 0, batches = 0, ok = true, capped = false;
    const pending = [];
    const push = (r) => {
        if (refs >= maxRefs) { capped = true; return false; }
        pending.push(r);
        refs++;
        return true;
    };
    const flush = async (all = false) => {
        while (pending.length >= 200 || (all && pending.length)) {
            const chunk = pending.splice(0, 200);
            batches++;
            const good = await syncOwnership(chunk, opts);
            if (!good) ok = false;
        }
    };
    let lastServerId = -1;
    while (!capped) {
        const servers = await db.all("SELECT id, slug, owner_subject FROM chat_servers WHERE visibility = 'public' AND archived_at IS NULL AND id > ? ORDER BY id LIMIT ?", [lastServerId, pageSize]);
        if (!servers.length) break;
        for (const s of servers) {
            lastServerId = s.id;
            const owner = s.owner_subject || null;
            if (!push({ kind: 'server', id: String(s.slug), owner })) break;
            let lastRoomId = -1;
            while (!capped) {
                const rooms = await db.all('SELECT id, channel_slug FROM rooms WHERE server_id = ? AND archived_at IS NULL AND id > ? ORDER BY id LIMIT ?', [s.id, lastRoomId, pageSize]);
                if (!rooms.length) break;
                for (const r of rooms) {
                    lastRoomId = r.id;
                    if (!push({ kind: 'room', id: String(r.id), owner })) break;
                    if (r.channel_slug && !push({ kind: 'channel', id: `${s.slug}/${r.channel_slug}`, owner })) break;
                }
                if (capped) break;
                await flush();
            }
            if (capped) break;
        }
        await flush();
    }
    if (!capped) {
        let lastRoomId = -1;
        while (!capped) {
            const standalone = await db.all("SELECT id, owner_subject FROM rooms WHERE server_id IS NULL AND visibility = 'public' AND archived_at IS NULL AND assistant = 0 AND id > ? ORDER BY id LIMIT ?", [lastRoomId, pageSize]);
            if (!standalone.length) break;
            for (const r of standalone) {
                lastRoomId = r.id;
                if (!push({ kind: 'room', id: String(r.id), owner: r.owner_subject || null })) break;
            }
            if (capped) break;
            await flush();
        }
    }
    await flush(true);
    return { refs, batches, ok, capped };
}

module.exports = { countsForServer, countsForRooms, syncOwnership, backfillOwnership, resetOwnershipCache };
