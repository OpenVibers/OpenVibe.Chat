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
// Per-ref FIFO locks: two ownership updates for the same ref must reach Media in call order (an older slow request
// cannot complete after a newer owner transfer and restore the former owner) and must not overwrite the newer cache
// entry. Locks for multi-ref batches are acquired in sorted key order so overlapping batches cannot deadlock.
const _ownerLocks = new Map();

function acquireOwnerKey(key) {
    const held = _ownerLocks.get(key);
    if (!held) {
        _ownerLocks.set(key, { waiters: [] });
        return Promise.resolve(() => releaseOwnerKey(key));
    }
    return new Promise((resolve) => {
        held.waiters.push(() => resolve(() => releaseOwnerKey(key)));
    });
}

function releaseOwnerKey(key) {
    const held = _ownerLocks.get(key);
    if (!held) return;
    const next = held.waiters.shift();
    if (next) next();
    else _ownerLocks.delete(key);
}

async function acquireOwnerLocks(keys) {
    const ordered = [...new Set(keys)].sort();
    const releases = [];
    try {
        for (const key of ordered) releases.push(await acquireOwnerKey(key));
    } catch (err) {
        while (releases.length) releases.pop()();
        throw err;
    }
    let released = false;
    return () => {
        if (released) return;
        released = true;
        while (releases.length) releases.pop()();
    };
}

function ownerRefs(refs) {
    return (Array.isArray(refs) ? refs : []).map((r) => ({
        kind: String((r && r.kind) || ''),
        id: r && r.id != null ? String(r.id) : '',
        owner: r && r.owner ? String(r.owner) : null,
    })).filter((r) => ['server', 'channel', 'room'].includes(r.kind) && r.id && r.id.length <= 200 && (!r.owner || OWNER_RE.test(r.owner)));
}

/**
 * Bind the trusted owner of chat view refs in Media ({ kind: 'server'|'channel'|'room', id, owner }). Best effort:
 * returns true when Media accepted it (or every ref was still fresh in cache), false otherwise. Never throws.
 * Calls sharing a ref are serialized in invocation order so a delayed old-owner request can never land after a newer
 * transfer or overwrite its cached owner.
 *
 * opts.current (the page path): an async function that reads the refs' owners from the database again once the
 * locks are held, right before the send, so a render that loaded its row before a withdrawal or archive can never
 * send the old owner after the change's own update. It answers refs for the same keys (others are dropped); when it
 * fails nothing is sent (a failed read is never "no owner").
 *
 * opts.force (the outbox): send every ref even when the cache says Media holds that owner already. A queued change is
 * removed only on Media's own acknowledgment of this send, never on what an earlier send is believed to have left.
 * Any send whose answer is not an acceptance (refused, timed out, reply lost) forgets the cached owner of its refs:
 * Media may have applied it, so the cache no longer knows what Media holds.
 *
 * Every send carries a version (nextOwnershipVersion), taken once the locks are held and before the owners are read.
 * Media may still apply a send Chat stopped waiting for (timed out, reply lost) after a later send was acknowledged;
 * the later one read its owners after the earlier one took its version, so it carries the higher one, and Media writes a
 * ref only over a lower version: the late send of an old owner never lands over a later clear, however late it comes.
 * Only an answer that says so (versioned: true) is an acceptance. A Media that applies every write in arrival order
 * (today's) is never sent an owner at all, only clears (see sendOwnership), and its answers acknowledge nothing: the
 * outbox keeps its rows and sends every page of them again each pass, and the reader switch is never sent to it.
 */
async function syncOwnership(refs, opts = {}) {
    return (await sendOwnership(refs, opts)) === 'accepted';
}

/**
 * syncOwnership's send, with Media's answer told apart: 'accepted' (Media said it keeps the newest version and every
 * ref went with its real owner), 'applied' (a 2xx that is no acceptance: Media took what was sent, but either does not
 * say it keeps versions or got clears in place of owners), 'failed' (nothing is known: refused, timed out, reply lost,
 * no version or no owner read).
 *
 * A send that names an owner goes only to a Media that has just said it keeps the newest version (versionedMedia): a
 * Media that applies every write as it arrives would let such a send, answered late or never, land over a later clear
 * and give the former owner back their real numbers. Such a Media gets clears only, which no late arrival can turn
 * into anyone's access: the refs that are nobody's now, and with opts.clearWhenUnversioned (the outbox: a withdrawal,
 * a transfer, an archive) every ref as nobody's, so a transfer never leaves the former owner bound.
 */
async function sendOwnership(refs, opts = {}) {
    let list = ownerRefs(refs);
    if (!list.length) return 'failed';
    const release = await acquireOwnerLocks(list.map((r) => `${r.kind}:${r.id}`));
    try {
        // The version first, the owners after: a change committed before this read is seen by it (see above).
        let version;
        try { version = await nextOwnershipVersion(); } catch { return 'failed'; }
        if (typeof opts.current === 'function') {
            let read;
            try { read = ownerRefs(await opts.current()); } catch { return 'failed'; }
            const keys = new Set(list.map((r) => `${r.kind}:${r.id}`));
            list = read.filter((r) => keys.has(`${r.kind}:${r.id}`));
            if (!list.length) return 'accepted';   // none of them is there any more: nothing to bind
        }
        const now = Date.now();
        let fresh = opts.force ? list : list.filter((r) => {
            const state = _ownersSynced.get(`${r.kind}:${r.id}`);
            return !(state && state.owner === (r.owner || '') && now - state.at < OWNER_TTL_MS);
        });
        if (!fresh.length) return 'accepted';
        const forget = () => { for (const r of fresh) _ownersSynced.delete(`${r.kind}:${r.id}`); };
        // Only clears go to a Media that has not said it keeps versions: no owner is ever written there.
        let partial = false;
        if (fresh.some((r) => r.owner)) {
            const media = await versionedMedia(version, opts);
            if (media === 'failed') { forget(); return 'failed'; }
            if (media === 'unversioned') {
                forget();
                partial = true;
                fresh = opts.clearWhenUnversioned ? fresh.map((r) => ({ ...r, owner: null })) : fresh.filter((r) => !r.owner);
                if (!fresh.length) return 'applied';
            }
        }
        const res = await postOwnership({ refs: fresh, version }, opts);
        if (res === 'failed') { forget(); return 'failed'; }
        if (res !== 'versioned' || partial) { forget(); return 'applied'; }
        for (const r of fresh) {
            if (_ownersSynced.size > 5000) _ownersSynced.clear();
            // One current owner per ref: an A→B→A transfer inside the TTL must still tell Media about the final A.
            _ownersSynced.set(`${r.kind}:${r.id}`, { owner: r.owner || '', at: now });
        }
        return 'accepted';
    } finally { release(); }
}

/** One POST to Media's ownership route → 'versioned' | 'unversioned' (a 2xx that does not say so) | 'failed'. */
async function postOwnership(body, opts = {}) {
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    const timeoutMs = opts.timeoutMs || 1000;
    try {
        const auth = await authHeadersFor(opts);
        if (!auth) return 'failed';
        const base = String(opts.mediaUrl || (config.media && config.media.baseUrl) || 'http://127.0.0.1:4100').replace(/\/+$/, '');
        const res = await fetchImpl(`${base}/internal/views/chat-ownership`, {
            method: 'POST',
            headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...auth },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res || !res.ok) return 'failed';
        return await acceptedVersioned(res) ? 'versioned' : 'unversioned';
    } catch { return 'failed'; }
}

/**
 * Whether Media keeps the newest version of each ref, asked right before each send that names an owner and before the
 * activation, with a send that names no ref (today's Media applies nothing for it and answers a plain ok). Never kept:
 * a Media put back to an older release is asked again by the next send. → 'versioned' | 'unversioned' | 'failed'.
 */
async function versionedMedia(version, opts = {}) {
    return await postOwnership({ refs: [], version, probe: true }, opts);
}

/**
 * The next ownership version (migration 0156): microseconds of the database clock, and never below the last one plus
 * one, taken in its own statement (committed before the owners are read). Throws when the database cannot be asked:
 * the caller then sends nothing.
 */
async function nextOwnershipVersion() {
    const db = require('../db/database');
    const row = await db.get(`UPDATE views_ownership_clock
        SET version = GREATEST(version + 1, (EXTRACT(EPOCH FROM clock_timestamp()) * 1000000)::bigint)
        WHERE id = 1 RETURNING version`);
    const v = Number(row && row.version);
    if (!Number.isSafeInteger(v) || v <= 0) throw new Error('no ownership version');
    return v;
}

/** Media's answer accepts a send only when it is a 2xx that says Media keeps the newest version of each ref. */
async function acceptedVersioned(res) {
    if (!res || !res.ok) return false;
    const body = typeof res.json === 'function' ? await res.json().catch(() => null) : null;
    return !!(body && body.versioned === true);
}

// The page path (bindOwnershipSoon): a render never waits for Media. A ref already on its way is not queued again
// (hot pages would pile up on the lock), and after Media failed the page path rests for a while; the boot backfill and
// the lifecycle changes (publish, withdraw, archive, erase) still send their own updates in order.
const OWNER_REST_MS = 30_000;
const _ownersPending = new Set();
let _ownersRestUntil = 0;

/**
 * Bind the refs a page shows, in the background: returns at once (a promise for tests, never awaited by a render;
 * null when nothing was started). `current` re-reads the owners right before the send (see syncOwnership).
 */
function bindOwnershipSoon(refs, current, opts = {}) {
    const list = ownerRefs(refs);
    if (!list.length) return null;
    const now = Date.now();
    if (now < _ownersRestUntil) return null;
    const keys = list.map((r) => `${r.kind}:${r.id}`);
    const due = list.filter((r, i) => {
        const state = _ownersSynced.get(keys[i]);
        return !(state && state.owner === (r.owner || '') && now - state.at < OWNER_TTL_MS);
    });
    if (!due.length) return null;
    const dueKeys = due.map((r) => `${r.kind}:${r.id}`);
    if (dueKeys.some((k) => _ownersPending.has(k))) return null;
    for (const k of dueKeys) _ownersPending.add(k);
    return syncOwnership(due, { ...opts, current })
        .catch(() => false)
        .then((ok) => {
            if (!ok) _ownersRestUntil = Date.now() + OWNER_REST_MS;
            return ok;
        })
        .finally(() => { for (const k of dueKeys) _ownersPending.delete(k); });
}

/**
 * The owner a public server's page binds, read now: null once the server is private, archived or gone. The owners come
 * from currentOwners, as the queue's and the backfill's do: a channel ref is owned as its active row says, so a late
 * render of a channel archived since never clears the binding of a new channel that took its slug.
 */
async function currentServerRefs(serverId, roomId) {
    const db = require('../db/database');
    const s = await db.get('SELECT slug FROM chat_servers WHERE id = ?', [serverId]);
    if (!s) return [];
    const r = await db.get('SELECT id, channel_slug FROM rooms WHERE id = ? AND server_id = ?', [roomId, serverId]);
    const refs = [{ kind: 'server', id: String(s.slug), owner: null }];
    if (r) {
        refs.push({ kind: 'room', id: String(r.id), owner: null });
        if (r.channel_slug) refs.push({ kind: 'channel', id: `${s.slug}/${r.channel_slug}`, owner: null });
    }
    return await currentOwners(refs);
}

/** The owner a public standalone room's page binds, read now: null once it is private, archived or gone. */
async function currentRoomRefs(roomId) {
    const db = require('../db/database');
    const r = await db.get('SELECT id, visibility, archived_at, assistant, owner_subject, server_id FROM rooms WHERE id = ?', [roomId]);
    if (!r || r.server_id) return [];
    const counted = r.visibility === 'public' && !r.archived_at && Number(r.assistant) !== 1;
    return [{ kind: 'room', id: String(r.id), owner: counted ? (r.owner_subject || null) : null }];
}

function resetOwnershipCache() {
    _ownersSynced.clear();
    _ownersPending.clear();
    _ownersRestUntil = 0;
}

/**
 * Activate Media's staged Chat ownership reader switch after a complete trusted backfill, never while the outbox holds a
 * row, and only on a Media that has just said it keeps the newest version of each ref: today's Media turns the switch
 * on as soon as the request arrives, whatever Chat makes of its answer, so it is asked first with a send that names no
 * ref and is never sent the activation. Best effort: returns true when Media accepted it and said it keeps the newest
 * version of each ref. Never throws.
 */
async function activateOwnership(opts = {}) {
    try {
        // A change committed since the last pass (its own flush still on its way) holds the switch too: readers must not
        // see a binding Chat has withdrawn. A failed read is not "nothing queued".
        if (await require('../db/database').get('SELECT id FROM views_ownership_outbox LIMIT 1')) return false;
        let version;
        try { version = await nextOwnershipVersion(); } catch { return false; }
        if (await versionedMedia(version, opts) !== 'versioned') return false;
        return await postOwnership({ refs: [], activate: true, version }, opts) === 'versioned';
    } catch { return false; }
}

/** Refs for one server and its rooms (owner or null per ref) for ownership binding/clearing on lifecycle changes. */
function ownershipRefsForServer(server, rooms = [], owner = server && server.owner_subject ? String(server.owner_subject) : null) {
    const refs = [];
    const slug = server && server.slug ? String(server.slug) : '';
    if (!slug) return refs;
    refs.push({ kind: 'server', id: slug, owner });
    for (const r of Array.isArray(rooms) ? rooms : []) {
        if (!r || r.id == null) continue;
        refs.push({ kind: 'room', id: String(r.id), owner });
        if (r.channel_slug) refs.push({ kind: 'channel', id: `${slug}/${r.channel_slug}`, owner });
    }
    return refs;
}

/**
 * The owner Media should hold for each of these refs, read from the database now: the server's owner while the item is
 * public and not archived (a channel or room of a server: while its server and it both are), the room's own owner for a
 * public standalone room that is not a Vibe chat, and null for everything else, a ref that is gone included. One entry
 * per ref, in the order given. A failed read throws (never "no owner"), so a caller that sends nothing on a throw never
 * clears a binding because the database could not be asked.
 */
async function currentOwners(refs) {
    const db = require('../db/database');
    const list = ownerRefs(refs);
    const owners = new Map();
    const ownerOf = (v) => (v && OWNER_RE.test(String(v)) ? String(v) : null);
    const serverOk = (visibility, archivedAt) => visibility === 'public' && !archivedAt;
    const slugs = [...new Set(list.filter((r) => r.kind === 'server').map((r) => r.id))];
    for (let i = 0; i < slugs.length; i += 200) {
        const part = slugs.slice(i, i + 200);
        for (const s of await db.all(`SELECT slug, visibility, archived_at, owner_subject FROM chat_servers WHERE slug IN (${part.map(() => '?').join(',')})`, part)) {
            owners.set(`server:${s.slug}`, serverOk(s.visibility, s.archived_at) ? ownerOf(s.owner_subject) : null);
        }
    }
    const roomOwner = (r) => {
        if (r.server_id != null) return serverOk(r.sv, r.sa) && r.visibility === 'public' && !r.archived_at ? ownerOf(r.so) : null;
        return r.visibility === 'public' && !r.archived_at && Number(r.assistant) !== 1 ? ownerOf(r.owner_subject) : null;
    };
    const roomSql = 'SELECT r.id, r.channel_slug, r.visibility, r.archived_at, r.assistant, r.owner_subject, r.server_id, s.slug AS slug, s.visibility AS sv, s.archived_at AS sa, s.owner_subject AS so FROM rooms r LEFT JOIN chat_servers s ON s.id = r.server_id';
    const roomIds = [...new Set(list.filter((r) => r.kind === 'room' && /^\d+$/.test(r.id)).map((r) => Number(r.id)))];
    for (let i = 0; i < roomIds.length; i += 200) {
        const part = roomIds.slice(i, i + 200);
        for (const r of await db.all(`${roomSql} WHERE r.id IN (${part.map(() => '?').join(',')})`, part)) owners.set(`room:${r.id}`, roomOwner(r));
    }
    const channels = [...new Set(list.filter((r) => r.kind === 'channel' && r.id.includes('/')).map((r) => r.id))];
    for (let i = 0; i < channels.length; i += 100) {
        const part = channels.slice(i, i + 100).map((id) => [id.slice(0, id.indexOf('/')), id.slice(id.indexOf('/') + 1)]);
        // An archived channel keeps its slug, and a new channel may take it (one active row per slug): the active row
        // names the owner whatever order the rows come in, so an archived twin never clears the replacement's binding.
        for (const r of await db.all(`${roomSql} WHERE ${part.map(() => '(s.slug = ? AND r.channel_slug = ?)').join(' OR ')}`, part.flat())) {
            const key = `channel:${r.slug}/${r.channel_slug}`;
            if (!r.archived_at || !owners.has(key)) owners.set(key, roomOwner(r));
        }
    }
    return list.map((r) => ({ kind: r.kind, id: r.id, owner: owners.get(`${r.kind}:${r.id}`) || null }));
}

// The outbox (migration 0156): a change that can end or move a binding writes the refs it touches in its own
// transaction; the refs are re-sent, with the owner read from the database under the lock, until Media accepts them.
// A failed send (Media down, a 503, a restart) leaves the rows, so the revocation is never dropped with the request.
const OUTBOX_BATCH = 200;
const OUTBOX_RETRY_MS = 60_000;
let _outboxTimer = null;
let _flushing = null;
let _flushAgain = false;

/**
 * Queue refs for sending. Call it inside the transaction of the change (`run` is the transaction's handle; the shared
 * database handle joins an open transaction by itself).
 */
async function queueOwnership(refs, run = null) {
    const list = ownerRefs(refs);
    const seen = new Set();
    const exec = run || ((sql, params) => require('../db/database').run(sql, params));
    for (const r of list) {
        const key = `${r.kind}:${r.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        await exec('INSERT INTO views_ownership_outbox (kind, ref_id) VALUES (?, ?)', [r.kind, r.id]);
    }
}

/** The refs of rooms (by id), with the legacy channel ref of a server's room: for queueOwnership. */
async function refsOfRooms(roomIds) {
    const db = require('../db/database');
    const ids = [...new Set((roomIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    if (!ids.length) return [];
    const refs = [];
    for (const r of await db.all(`SELECT r.id, r.channel_slug, s.slug FROM rooms r LEFT JOIN chat_servers s ON s.id = r.server_id WHERE r.id IN (${ids.map(() => '?').join(',')})`, ids)) {
        refs.push({ kind: 'room', id: String(r.id), owner: null });
        if (r.slug && r.channel_slug) refs.push({ kind: 'channel', id: `${r.slug}/${r.channel_slug}`, owner: null });
    }
    return refs;
}

async function drainOutbox(opts) {
    const db = require('../db/database');
    // Keyset pages: a page never starts at the first row again. A page Media took without acknowledging it (today's
    // Media: clears only, see sendOwnership) keeps its rows, and the pass goes on to the next page: every queued
    // revocation reaches Media on every pass, not only the first page's.
    let after = 0;
    let complete = true;
    for (;;) {
        const rows = await db.all('SELECT id, kind, ref_id FROM views_ownership_outbox WHERE id > ? ORDER BY id LIMIT ?', [after, OUTBOX_BATCH]);
        if (!rows.length) return complete;
        after = Number(rows[rows.length - 1].id);
        const valid = new Set(ownerRefs(rows.map((r) => ({ kind: r.kind, id: r.ref_id, owner: null }))).map((r) => `${r.kind}:${r.id}`));
        const byKey = new Map();
        const dead = [];
        for (const r of rows) {
            const key = `${r.kind}:${r.ref_id}`;
            if (!valid.has(key)) { dead.push(r.id); continue; }   // a ref Media would never take: nothing to send
            if (!byKey.has(key)) byKey.set(key, { ref: { kind: r.kind, id: r.ref_id, owner: null }, ids: [] });
            byKey.get(key).ids.push(r.id);
        }
        const sent = [...byKey.values()];
        let done = dead;
        if (sent.length) {
            const refs = sent.map((x) => x.ref);
            const answer = await sendOwnership(refs, { ...opts, force: true, clearWhenUnversioned: true, current: () => currentOwners(refs) });
            if (answer === 'failed') return false;
            if (answer === 'accepted') done = done.concat(sent.flatMap((x) => x.ids));
            else complete = false;
        }
        // Only the rows this pass read go: a change committed meanwhile keeps its own row for the next pass.
        if (done.length) await db.run(`DELETE FROM views_ownership_outbox WHERE id IN (${done.map(() => '?').join(',')})`, done);
        if (rows.length < OUTBOX_BATCH) return complete;
    }
}

/**
 * Send the queued refs to Media (the owner each holds now, read under the lock). Resolves true when every row was sent
 * and acknowledged, false when Media (or the database) did not accept it: the rows stay and the timer, the next change and the
 * next startup send them again. Never throws. Calls without options share one pass in flight (a change committed while
 * it runs gets a second pass right after).
 */
function flushOwnershipOutbox(opts = {}) {
    const shared = !opts || Object.keys(opts).length === 0;
    if (shared && _flushing) { _flushAgain = true; return _flushing; }
    const run = (async () => {
        let ok = false;
        try {
            do { _flushAgain = false; ok = await drainOutbox(opts); } while (_flushAgain && ok);
        } catch { ok = false; }
        return ok;
    })();
    if (!shared) return run;
    _flushing = run.finally(() => { _flushing = null; });
    return _flushing;
}

/** Startup and every minute after: a revocation Media refused or never saw is sent again. Off in tests. */
function startOwnershipOutbox({ intervalMs = OUTBOX_RETRY_MS } = {}) {
    if (_outboxTimer || config.nodeEnv === 'test') return;
    _outboxTimer = setInterval(() => { void flushOwnershipOutbox(); }, Math.max(5_000, intervalMs));
    if (_outboxTimer.unref) _outboxTimer.unref();
}
function stopOwnershipOutbox() { if (_outboxTimer) clearInterval(_outboxTimer); _outboxTimer = null; }

// Startup backfill bounds: a large deployment could have tens of thousands of chat refs; page the keyset reads
// (servers, rooms and standalone rooms) and flush to Media in 200-ref batches so memory stays bounded, with an
// explicit overall ceiling on one startup pass. The position after the last successfully flushed batch is persisted
// in chat_meta (cursor), so the next startup resumes at the tail instead of repeating the first maxRefs forever; a
// complete pass resets the cursor to the start for the next cycle.
const BACKFILL_PAGE_SIZE = 200;
const BACKFILL_MAX_REFS = 20000;
const BACKFILL_CURSOR_KEY = 'views.chat_ownership.backfill_cursor';

function freshBackfillCursor() {
    return { phase: 'servers', nextServerId: 0, currentServerId: null, currentRoomId: -1, pendingChannel: false, standaloneAfterId: -1 };
}

function normalizeBackfillCursor(raw) {
    const fresh = freshBackfillCursor();
    if (!raw || typeof raw !== 'object') return fresh;
    const n = (v, fallback) => {
        const x = Number(v);
        return Number.isSafeInteger(x) && x >= -1 ? x : fallback;
    };
    const phase = raw.phase === 'standalone' ? 'standalone' : 'servers';
    const currentServerId = raw.currentServerId != null && Number.isSafeInteger(Number(raw.currentServerId)) && Number(raw.currentServerId) > 0
        ? Number(raw.currentServerId) : null;
    return {
        phase: currentServerId != null ? 'servers' : phase,
        nextServerId: n(raw.nextServerId, 0),
        currentServerId,
        currentRoomId: n(raw.currentRoomId, -1),
        pendingChannel: raw.pendingChannel === true,
        standaloneAfterId: n(raw.standaloneAfterId, -1),
    };
}

async function loadBackfillCursor(db) {
    try {
        if (typeof db.getMeta !== 'function') return freshBackfillCursor();
        const raw = await db.getMeta(BACKFILL_CURSOR_KEY);
        return raw ? normalizeBackfillCursor(JSON.parse(raw)) : freshBackfillCursor();
    } catch { return freshBackfillCursor(); }
}

async function saveBackfillCursor(db, cursor) {
    try {
        if (typeof db.setMeta === 'function') await db.setMeta(BACKFILL_CURSOR_KEY, JSON.stringify(cursor));
    } catch { /* best effort: the in-memory pass still completes bounded */ }
}

/**
 * Async generator over public server/room/channel refs then standalone public rooms, keyset-paged with cursor state
 * after each ref so the caller can persist progress after each confirmed Media batch and resume at the exact tail.
 */
async function* backfillItems(db, startCursor, pageSize) {
    const start = normalizeBackfillCursor(startCursor);
    let phase = start.phase;
    let nextServerId = start.nextServerId;
    let standaloneAfterId = phase === 'standalone' ? start.standaloneAfterId : -1;
    let currentServer = null;
    let currentRoomId = start.currentRoomId;
    let pendingChannel = start.pendingChannel;
    let serverQueue = [];
    let roomQueue = [];
    let standaloneQueue = [];
    if (phase === 'servers' && start.currentServerId != null) {
        const row = await db.get("SELECT id, slug, owner_subject FROM chat_servers WHERE id = ? AND visibility = 'public' AND archived_at IS NULL", [start.currentServerId]);
        if (row) currentServer = row;
        else { nextServerId = start.currentServerId; currentRoomId = -1; pendingChannel = false; }
    }
    for (;;) {
        if (phase === 'servers') {
            if (!currentServer) {
                if (!serverQueue.length) {
                    serverQueue = await db.all("SELECT id, slug, owner_subject FROM chat_servers WHERE visibility = 'public' AND archived_at IS NULL AND id > ? ORDER BY id LIMIT ?", [nextServerId, pageSize]);
                    if (!serverQueue.length) {
                        phase = 'standalone';
                        standaloneAfterId = -1;
                        continue;
                    }
                }
                currentServer = serverQueue.shift();
                currentRoomId = -1;
                pendingChannel = false;
                roomQueue = [];
                nextServerId = currentServer.id;
                yield {
                    ref: { kind: 'server', id: String(currentServer.slug), owner: currentServer.owner_subject || null },
                    cursor: { phase: 'servers', nextServerId: currentServer.id, currentServerId: currentServer.id, currentRoomId: -1, pendingChannel: false, standaloneAfterId: -1 },
                };
                continue;
            }
            if (pendingChannel) {
                const room = await db.get('SELECT id, channel_slug FROM rooms WHERE id = ? AND server_id = ? AND archived_at IS NULL', [currentRoomId, currentServer.id]);
                pendingChannel = false;
                if (room && room.channel_slug) {
                    yield {
                        ref: { kind: 'channel', id: `${currentServer.slug}/${room.channel_slug}`, owner: currentServer.owner_subject || null },
                        cursor: { phase: 'servers', nextServerId: currentServer.id, currentServerId: currentServer.id, currentRoomId, pendingChannel: false, standaloneAfterId: -1 },
                    };
                }
                continue;
            }
            if (!roomQueue.length) {
                roomQueue = await db.all('SELECT id, channel_slug FROM rooms WHERE server_id = ? AND archived_at IS NULL AND id > ? ORDER BY id LIMIT ?', [currentServer.id, currentRoomId, pageSize]);
                if (!roomQueue.length) {
                    nextServerId = currentServer.id;
                    currentServer = null;
                    currentRoomId = -1;
                    pendingChannel = false;
                    continue;
                }
            }
            const room = roomQueue.shift();
            currentRoomId = room.id;
            pendingChannel = Boolean(room.channel_slug);
            yield {
                ref: { kind: 'room', id: String(room.id), owner: currentServer.owner_subject || null },
                cursor: { phase: 'servers', nextServerId: currentServer.id, currentServerId: currentServer.id, currentRoomId, pendingChannel, standaloneAfterId: -1 },
            };
            continue;
        }
        if (!standaloneQueue.length) {
            standaloneQueue = await db.all("SELECT id, owner_subject FROM rooms WHERE server_id IS NULL AND visibility = 'public' AND archived_at IS NULL AND assistant = 0 AND id > ? ORDER BY id LIMIT ?", [standaloneAfterId, pageSize]);
            if (!standaloneQueue.length) return;
        }
        const room = standaloneQueue.shift();
        standaloneAfterId = room.id;
        yield {
            ref: { kind: 'room', id: String(room.id), owner: room.owner_subject || null },
            cursor: { phase: 'standalone', nextServerId: 0, currentServerId: null, currentRoomId: -1, pendingChannel: false, standaloneAfterId: room.id },
        };
    }
}

/**
 * Backfill trusted ownership in Media for existing public Chat servers, their channel rooms, and standalone
 * public rooms. Best effort, keyset-paged and batched at Media's 200-ref limit; stops after maxRefs refs
 * (default BACKFILL_MAX_REFS), persists the cursor after each confirmed batch so the next startup resumes at the
 * tail, and resets the cursor when a full pass completes. Returns { refs, batches, ok, capped }.
 */
async function backfillOwnership(opts = {}) {
    const db = require('../db/database');
    const pageSizeRaw = parseInt(opts.pageSize, 10);
    const pageSize = Number.isFinite(pageSizeRaw) && pageSizeRaw > 0 ? Math.min(1000, pageSizeRaw) : BACKFILL_PAGE_SIZE;
    const maxRaw = parseInt(opts.maxRefs, 10);
    const maxRefs = Number.isFinite(maxRaw) && maxRaw > 0 ? Math.min(100000, maxRaw) : BACKFILL_MAX_REFS;
    let refs = 0, batches = 0, ok = true, capped = false, activated = false;
    const pending = [];
    const startCursor = opts.resetCursor ? freshBackfillCursor() : await loadBackfillCursor(db);
    let committedCursor = startCursor;
    const flush = async (all = false) => {
        while (pending.length >= 200 || (all && pending.length)) {
            const chunk = pending.splice(0, 200);
            batches++;
            // The owners were read pages ago: a server withdrawn since must not be bound again, so each batch reads
            // its owners from the database once the locks are held (as the page path does), right before the send.
            const batchRefs = chunk.map((x) => x.ref);
            const good = await syncOwnership(batchRefs, { ...opts, current: () => currentOwners(batchRefs) });
            if (!good) { ok = false; return false; }
            committedCursor = chunk[chunk.length - 1].cursor;
            await saveBackfillCursor(db, committedCursor);
        }
        return true;
    };
    for await (const item of backfillItems(db, startCursor, pageSize)) {
        if (refs >= maxRefs) { capped = true; break; }
        pending.push(item);
        refs++;
        if (pending.length >= 200 && !await flush()) break;
    }
    if (ok) await flush(true);
    // Media's reader switch goes on only when every revocation queued is sent too: a binding Chat has withdrawn must not
    // turn readable because the pass over the public refs was complete.
    if (ok && !capped && await flushOwnershipOutbox(opts)) activated = await activateOwnership(opts);
    if (ok && !capped) await saveBackfillCursor(db, freshBackfillCursor());
    return { refs, batches, ok, capped, activated };
}

module.exports = {
    countsForServer, countsForRooms, syncOwnership, bindOwnershipSoon, currentServerRefs, currentRoomRefs, currentOwners, activateOwnership,
    ownershipRefsForServer, backfillOwnership, resetOwnershipCache, queueOwnership, refsOfRooms, flushOwnershipOutbox, startOwnershipOutbox, stopOwnershipOutbox,
};
