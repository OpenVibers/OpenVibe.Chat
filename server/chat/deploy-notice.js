'use strict';
// ═══════════════════════════════════════════════════════════════
// Deploy notices in chat — one tidy, rolling message instead of a line per restart.
// (Moved from OpenVibe.Live server/chat/deploy-notice.js, W6.)
//
// Live still decides WHAT shipped — its git HEAD and the `deploy_last_announced` site setting — and
// tells Chat through the durable OpenVibe.Events event live.release.deployed (Live
// server/events/release-events.js), subject { type: 'release', id: <head> } → applyReleaseEvent(),
// from ../events/consumer.js. The release is claimed by its head commit in deploy_releases, in the
// SAME transaction that stores or folds the card, so a repeat (an Events redelivery, Live
// re-announcing after a crash) is one card. The bridge op deployNotice that carried the same notice
// during compatibility register C-84 is retired (T3 step 1); deploy_releases.first_via/bridge_at
// keep what it recorded.
//
// Chat keeps the part that is chat:
//   • Consecutive deploys fold into ONE stored message: while no person has spoken in ANY room since
//     the card and its first deploy is under 3 hours old, that row is updated in place. System rows
//     (go-live announcements, rundown lines, goal notices) may land between the deploys and do not
//     break the fold; only a line an actual person wrote does. The card stays at its row id.
//   • The row stores data, not prose: metadata { kind: 'deploy', commits[], deploys, first_at,
//     updated_at }. Clients render times from ISO timestamps, so they are always right.
//   • The live broadcast carries the row id; clients replace the card with that id instead of
//     appending, so reconnects and repeats can never duplicate it.
//   • Late joiners of this announcement get it once (replayTo, from the join handler).
// ═══════════════════════════════════════════════════════════════

// A card covers at most 3 hours of deploys, so its time range stays readable.
const FOLD_WINDOW_MS = 3 * 60 * 60 * 1000;
const MAX_COMMITS = 40;
const ATTEMPTS_MS = [5000, 20000, 45000];        // clients reconnect with backoff after a restart
// A live.release.deployed older than this announces nothing (an operator replay, or Events catching
// up after a long outage): the card would sit under hours of chat with an old time.
const RELEASE_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const HASH_RE = /^[0-9a-f]{40}$/;
const { sanitizePublicMetadata } = require('./public-rows');

// The notice for the announcing boot, kept for a while so clients that reconnect late still get it exactly once.
const REPLAY_MS = 15 * 60 * 1000;
let _live = null;   // { payload, until, sent: WeakSet }

const parseLog = (raw) => raw.trim().split('\n').filter(Boolean).map((line) => {
    const [hash, short, date, ...rest] = line.split('\x1f');
    return { hash, short, date, subject: rest.join(' ').trim().slice(0, 200) };
}).filter(c => HASH_RE.test(c.hash || ''));

/** Live's commit list as stored on the card: full hashes only, fields capped (both paths). */
const cleanCommits = (commits) => (Array.isArray(commits) ? commits : []).filter((c) => c && HASH_RE.test(c.hash || '')).map((c) => ({
    hash: c.hash, short: String(c.short || c.hash.slice(0, 7)).slice(0, 12), date: String(c.date || ''), subject: String(c.subject || '').slice(0, 200),
}));

/**
 * The card as people get it: public-rows.js's one rule, so the live push, the replay and the row's text list what the
 * history API and the first page list (switched-off work left out, "(still off)", "behind CHAT_X"). The stored
 * metadata keeps every commit.
 */
const publicCard = (meta) => sanitizePublicMetadata({ ...meta, kind: 'deploy' }) || { kind: 'deploy', commits: [] };

/** The row's text (search and text-only surfaces), from the commits people can use now; none: the short form. */
const plainText = (meta) => {
    const on = publicCard(meta).commits || [];
    if (!on.length) return '🚀 Updates shipped';
    return `🚀 ${on.length} update${on.length === 1 ? '' : 's'} shipped: ${on.slice(0, 3).map(c => c.subject).join(' · ')}${on.length > 3 ? ` · and ${on.length - 3} more` : ''}`;
};

/**
 * The recent deploy card to fold into, or null when a person has spoken since it. The card is the
 * newest row with metadata kind 'deploy' above the newest row a person wrote (user_id, anon_id or
 * a relayed source_platform). System notices — go-live announcements, the rundown, goal lines —
 * carry no author and the deploy cards themselves are system rows, so they do not hide it.
 * Live's AI bots post with source_platform 'ai' and are not people either.
 */
async function foldTarget(db, nowMs) {
    const person = await db.get(`SELECT id FROM chat_messages
        WHERE is_deleted = 0 AND message_type <> 'system'
          AND (user_id IS NOT NULL OR anon_id IS NOT NULL
               OR (message_type = 'chat' AND COALESCE(source_platform, '') <> 'ai')
               OR (source_platform IS NOT NULL AND source_platform <> 'ai'))
        ORDER BY id DESC LIMIT 1`);
    const floor = person ? Number(person.id) : 0;
    const row = await db.get(`SELECT id, metadata FROM chat_messages
        WHERE is_deleted = 0 AND message_type = 'system' AND id > ? AND metadata LIKE ?
        ORDER BY id DESC LIMIT 1`, [floor, '%"kind":"deploy"%']);
    if (!row || !row.metadata) return null;
    try {
        const meta = JSON.parse(row.metadata);
        if (meta && meta.kind === 'deploy' && nowMs - Date.parse(meta.first_at) < FOLD_WINDOW_MS) return { id: row.id, meta };
    } catch { /* not ours */ }
    return null;
}

/**
 * Insert a notice, or fold into the newest recent deploy card when no person has spoken since it.
 * The card is chosen across EVERY room: the global feed shows stream and channel messages too, so a
 * card that kept folding while people chatted in a stream ended up with a time range running past
 * the messages under it. A person speaking anywhere since the card starts a new one; system notices
 * do not.
 */
async function persist(db, commits) {
    const nowIso = new Date().toISOString();
    const target = await foldTarget(db, Date.now());
    if (target) {
        const seen = new Set(commits.map(c => c.hash));
        const merged = commits.concat((target.meta.commits || []).filter(c => !seen.has(c.hash))).slice(0, MAX_COMMITS);
        const meta = { kind: 'deploy', commits: merged, deploys: (target.meta.deploys || 1) + 1, first_at: target.meta.first_at, updated_at: nowIso };
        await db.run('UPDATE chat_messages SET message = ?, metadata = ? WHERE id = ?', [plainText(meta), JSON.stringify(meta), target.id]);
        return { id: target.id, meta, folded: true };
    }
    const meta = { kind: 'deploy', commits: commits.slice(0, MAX_COMMITS), deploys: 1, first_at: nowIso, updated_at: nowIso };
    const res = await db.saveChatMessage({ stream_id: null, user_id: null, anon_id: null, username: 'OpenVibe.Live', message: plainText(meta), message_type: 'system', is_global: true, metadata: meta });
    return { id: Number(res && (res.lastInsertRowid || res.lastID || res.id)) || null, meta, folded: false };
}

/**
 * Claim the release (its head commit) and store or fold its card, in ONE transaction. The first
 * delivery makes the card; a repeat finds the head claimed, notes when it saw it, and changes
 * nothing else. Returns { duplicate: true, id } or { duplicate: false, saved }.
 */
async function claimRelease(db, { head, commits, via, eventId = null, now = Date.now() }) {
    const seenCol = via === 'events' ? 'event_at' : 'bridge_at';
    return await db.tx(async () => {
        const claimed = await db.get('SELECT message_id FROM deploy_releases WHERE head = ?', [head]);
        if (claimed) {
            await db.run(`UPDATE deploy_releases SET ${seenCol} = COALESCE(${seenCol}, ?), event_id = COALESCE(event_id, ?) WHERE head = ?`, [now, eventId, head]);
            return { duplicate: true, id: claimed.message_id };
        }
        const saved = await persist(db, commits);
        await db.run(`INSERT INTO deploy_releases (head, message_id, first_via, ${seenCol}, event_id, commit_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [head, saved.id, via, now, eventId, commits.length, now]);
        return { duplicate: false, saved };
    });
}

/** Push the card to every connected client (three passes: clients reconnect with backoff) and keep it for late joiners. */
function broadcast({ chatServer, saved, list, log = console }) {
    // The frame carries the public card, not the stored row. `fresh` stays the release's own hashes: Live's client
    // leaves a card where it is when none of them is on it, which is right for a release of only switched-off work.
    const payload = JSON.stringify({ type: 'update', kind: 'deploy', id: saved.id, fresh: list.map(c => c.hash), url: '/updates', timestamp: saved.meta.updated_at, ...publicCard(saved.meta) });
    const sent = new WeakSet();
    _live = { payload, until: Date.now() + REPLAY_MS, sent };
    const push = () => {
        let n = 0;
        for (const [ws] of chatServer.clients) {
            if (sent.has(ws) || ws.readyState !== 1 || ws.bufferedAmount > 256 * 1024) continue;
            try { ws.send(payload); sent.add(ws); n++; } catch { /* socket went away */ }
        }
        return n;
    };
    ATTEMPTS_MS.forEach((ms, i) => { const t = setTimeout(() => { const n = push(); if (n) log.log(`[Deploy notice] ${list.length} commit(s) sent to ${n} client(s) (pass ${i + 1})`); }, ms); if (t.unref) t.unref(); });
}

/** The release a live.release.deployed envelope announces ({ head, commits }), or an 'ignored:*' outcome. No I/O. */
function releaseFrom(event, { now = Date.now(), maxAgeMs = RELEASE_MAX_AGE_MS } = {}) {
    if (!event || event.event_type !== 'live.release.deployed') return 'ignored:type';
    if (event.source !== 'live') return 'ignored:source';
    const s = event.subject && typeof event.subject === 'object' ? event.subject : {};
    if (s.type !== 'release' || !HASH_RE.test(String(s.id || ''))) return 'ignored:subject';
    const p = event.payload && typeof event.payload === 'object' ? event.payload : {};
    if (p.redacted === true) return 'ignored:redacted';
    const commits = cleanCommits(p.commits);
    if (!commits.length) return 'ignored:payload';
    const at = Date.parse(p.deployed_at || event.timestamp || '');
    if (Number.isFinite(at) && now - at > maxAgeMs) return 'ignored:stale';
    return { head: s.id, commits };
}

/**
 * The Events path, called inside the consumer's inbox transaction (synchronous). Returns an
 * 'ignored:*' outcome, or { outcome, detail, after } where after() broadcasts once the transaction
 * has committed. outcome: announced (a new card) | folded (into the last card) | duplicate:release
 * (an earlier event with this head made the card already).
 */
async function applyReleaseEvent({ db, chatServer, event, now = Date.now(), maxAgeMs = RELEASE_MAX_AGE_MS, log = console }) {
    const rel = releaseFrom(event, { now, maxAgeMs });
    if (typeof rel === 'string') return rel;
    const r = await claimRelease(db, { head: rel.head, commits: rel.commits, via: 'events', eventId: event.event_id, now });
    const detail = { head: rel.head, message_id: r.duplicate ? r.id : r.saved.id, commits: rel.commits.length };
    if (r.duplicate) return { outcome: 'duplicate:release', detail };
    return { outcome: r.saved.folded ? 'folded' : 'announced', detail, after: () => broadcast({ chatServer, saved: r.saved, list: rel.commits, log }) };
}

/**
 * Called when a chat client finishes joining: if a deploy was just announced and this socket has not
 * had it, send it now. Covers clients whose reconnect backoff outlasted the broadcast passes, a chat
 * server that came up late, and tabs that were asleep. The card is keyed by row id, so a repeat cannot
 * duplicate.
 */
function replayTo(ws) {
    if (!_live || Date.now() > _live.until || _live.sent.has(ws)) return false;
    try { if (ws.readyState === 1) { ws.send(_live.payload); _live.sent.add(ws); return true; } } catch { /* socket went away */ }
    return false;
}

module.exports = { replayTo, applyReleaseEvent, releaseFrom, claimRelease, persist, plainText, parseLog, cleanCommits, RELEASE_MAX_AGE_MS };
