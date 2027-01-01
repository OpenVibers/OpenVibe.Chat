'use strict';
/**
 * Public archive removal requests (plan-public-chat-1218 piece 6). Guests and relayed viewers have no account to
 * opt out, so every archived message carries a "Request removal" form. A request names the message ref, one of four
 * reasons and an optional note; a moderator reviews it through the internal moderation queue and approves or declines.
 * Approval hides the message from every archive surface at once with archive_removed_at on its chat_messages,
 * room_messages or relay_log row (kept for audit, filtered by every archive query); native chat history and a separate
 * moderator delete/is_deleted are unchanged.
 */
const forgetWords = require('../ai/forget-words');

const VALID_REASONS = ['mine', 'about_me', 'private', 'illegal'];
const STATUSES = ['open', 'removed', 'declined'];
const REF = /^([crl])([0-9]{1,16})$/i;
const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const SOURCE = { c: 'chat', r: 'room', l: 'relay' };

/** Canonical message ref: lower-case source prefix, no leading zeros on the numeric id (c0009001 -> c9001). */
function canonicalRef(value) {
    const m = REF.exec(String(value == null ? '' : value).trim());
    if (!m) return null;
    const prefix = m[1].toLowerCase();
    const digits = m[2].replace(/^0+(?=\d)/, '');
    if (digits === '0') return null;
    return { ref: prefix + digits, prefix, digits, source: SOURCE[prefix] };
}

function createRemovalRequests({ database = require('../db/database'), archive = null } = {}) {
    const sourceArchive = () => archive || require('./archive').createChatArchive(database);
    const cleanNote = (note) => {
        if (note == null || note === '') return { ok: true, value: null };
        if (typeof note !== 'string') return { ok: false };
        const text = note.replace(/\u0000/g, '').trim();
        if (text.length > 500) return { ok: false };
        return { ok: true, value: text || null };
    };
    const cleanBy = (by) => {
        if (by == null || by === '') return null;
        return String(by).replace(/\u0000/g, '').trim().slice(0, 120) || null;
    };

    async function request({ ref, reason, note = null, subject = null } = {}) {
        const canonical = canonicalRef(ref);
        if (!canonical) return { ok: false, error: 'ref' };
        if (!VALID_REASONS.includes(reason)) return { ok: false, error: 'reason' };
        const cleaned = cleanNote(note);
        if (!cleaned.ok) return { ok: false, error: 'note' };
        const requester = SUBJECT.test(String(subject || '')) ? String(subject) : null;
        const found = await sourceArchive().message(canonical.ref, { context: 0 });
        if (!found) return { ok: false, notFound: true };
        // Requests are immutable: a repeat never updates or replaces one, so the first reporter's evidence stays. A
        // declined message may be asked again with a reason not declined for it yet (migration 0131): one open request
        // per message and one row per reason are unique indexes, so concurrent submissions store at most one. The
        // insert names no conflict target, so it holds both with and without 0102's one-row-per-message index (kept for
        // the release before this one until its contract migration). Never a new row once the message was removed.
        const inserted = await database.run(`INSERT INTO archive_removal_requests (ref, source, reason, note, requester_subject)
            SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM archive_removal_requests WHERE ref = ? AND status = 'removed')
            ON CONFLICT DO NOTHING RETURNING id`,
        [canonical.ref, canonical.source, reason, cleaned.value, requester, canonical.ref]);
        if (inserted && inserted.lastInsertRowid != null && Number(inserted.lastInsertRowid) > 0) {
            return { ok: true, id: Number(inserted.lastInsertRowid), ref: canonical.ref };
        }
        // Not stored: answer with the request that stopped it. An open one is still waiting for a moderator; else a
        // removal; else this reason's own decline; else (0102's index still there) the first decision.
        const existing = await database.get(`SELECT id, status FROM archive_removal_requests WHERE ref = ?
            ORDER BY CASE WHEN status = 'open' THEN 0 WHEN status = 'removed' THEN 1 WHEN reason = ? THEN 2 ELSE 3 END, id LIMIT 1`,
        [canonical.ref, reason]);
        if (!existing) return { ok: false, error: 'ref' };
        return { ok: true, id: Number(existing.id), ref: canonical.ref, duplicate: true, status: existing.status };
    }

    async function list({ status = 'open', limit = 50, cursor = null } = {}) {
        if (!STATUSES.includes(status)) return { ok: false, error: 'status' };
        const n = Number(limit);
        if (!Number.isSafeInteger(n) || n < 1 || n > 100) return { ok: false, error: 'limit' };
        let after = null;
        if (cursor != null && cursor !== '') {
            if (typeof cursor !== 'string' || !/^\d{1,16}$/.test(cursor) || !Number.isSafeInteger(Number(cursor)) || Number(cursor) < 1) {
                return { ok: false, error: 'cursor' };
            }
            after = Number(cursor);
        }
        const rows = after == null
            ? await database.all(`SELECT id, ref, source, reason, note, requester_subject, status, created_at,
                    decided_at, decided_by, decision_note
                FROM archive_removal_requests WHERE status = ? ORDER BY id ASC LIMIT ?`, [status, n + 1])
            : await database.all(`SELECT id, ref, source, reason, note, requester_subject, status, created_at,
                    decided_at, decided_by, decision_note
                FROM archive_removal_requests WHERE status = ? AND id > ? ORDER BY id ASC LIMIT ?`, [status, after, n + 1]);
        const more = rows.length > n;
        const page = rows.slice(0, n).map((r) => ({ ...r, id: Number(r.id) }));
        return { ok: true, requests: page, next_cursor: more && page.length ? String(page[page.length - 1].id) : null };
    }

    // A sitemap build is fenced against every write that can change which days are public: moderator
    // removal approvals, a proven name taking its own lines out or putting them back (/logs/mine), the opt-out list, room/server visibility or archive flags (and channel slugs),
    // and the hidden-relay rules. Config tables are small; the hashes make inserts, removals and field
    // updates all change the revision, including from another Chat worker.
    async function sitemapRevision() {
        const sep = "chr(31)";
        const row = await database.get(`SELECT
            (SELECT COUNT(*)::text FROM archive_removal_requests WHERE status = 'removed') AS removed,
            (SELECT COUNT(*)::text || '/' || COUNT(undone_at)::text FROM archive_self_removals) AS self_removed,
            (SELECT COUNT(*)::text || '/' || COUNT(on_at)::text FROM archive_name_offs) AS name_offs,
            (SELECT COUNT(*)::text || '/' || COUNT(on_at)::text FROM archive_room_offs) AS room_offs,
            COALESCE((SELECT md5(string_agg(subject_id, ${sep} ORDER BY subject_id)) FROM archive_opt_outs), '') AS optouts,
            COALESCE((SELECT md5(string_agg(
                id::text || ${sep} || visibility || ${sep} || COALESCE(archived_at, '') || ${sep} || kind || ${sep}
                || COALESCE(assistant::text, '') || ${sep} || COALESCE(workspace::text, '') || ${sep}
                || slug || ${sep} || COALESCE(server_id::text, '') || ${sep} || COALESCE(channel_slug, ''), ${sep} ORDER BY id)) FROM rooms), '') AS rooms,
            COALESCE((SELECT md5(string_agg(
                id::text || ${sep} || visibility || ${sep} || COALESCE(archived_at, '') || ${sep} || slug, ${sep} ORDER BY id)) FROM chat_servers), '') AS servers,
            COALESCE((SELECT md5(string_agg(
                id::text || ${sep} || COALESCE(channel_id::text, '') || ${sep} || COALESCE(platform, '') || ${sep}
                || lower(COALESCE(external_username, '')), ${sep} ORDER BY id)) FROM hidden_relay_users), '') AS hidden_relay`);
        return [row.removed, row.self_removed, row.name_offs, row.room_offs, row.optouts, row.rooms, row.servers, row.hidden_relay].join(':');
    }

    async function decide(id, decision, { by = null, note = null } = {}) {
        const requestId = Number(id);
        if (!Number.isSafeInteger(requestId) || requestId < 1) return { ok: false, error: 'id' };
        if (!['remove', 'decline'].includes(decision)) return { ok: false, error: 'decision' };
        const cleaned = cleanNote(note);
        if (!cleaned.ok) return { ok: false, error: 'note' };
        const decidedBy = cleanBy(by);
        const handle = database.getDb ? database.getDb() : database;
        const runTx = typeof handle.tx === 'function' ? (fn) => handle.tx(fn) : (fn) => fn();
        const invalidate = () => require('./pages').invalidateSitemap();
        const outcome = await runTx(async () => {
            const row = await database.get('SELECT id, ref, source, status FROM archive_removal_requests WHERE id = ? FOR UPDATE', [requestId]);
            if (!row) return { ok: false, notFound: true };
            if (row.status !== 'open') return { ok: false, state: row.status };
            if (decision === 'decline') {
                await database.run("UPDATE archive_removal_requests SET status = 'declined', decided_at = ov_now(), decided_by = ?, decision_note = ? WHERE id = ?",
                    [decidedBy, cleaned.value, requestId]);
                return { ok: true, id: requestId, status: 'declined', ref: row.ref };
            }
            const canonical = canonicalRef(row.ref);
            if (!canonical) return { ok: false, error: 'ref' };
            const numeric = Number(canonical.digits);
            if (!Number.isSafeInteger(numeric) || numeric < 1) return { ok: false, error: 'ref' };
            let removed = null;
            if (canonical.prefix === 'c') {
                // Archive-only suppression: keep native chat history and a moderator's is_deleted untouched.
                const msg = await database.get('SELECT id, stream_id, channel_user_id, user_id, source_platform, username FROM chat_messages WHERE id = ?', [numeric]);
                if (msg) {
                    await database.run('UPDATE chat_messages SET archive_removed_at = ov_now() WHERE id = ?', [Number(msg.id)]);
                    // A relayed line: the AI notes about its name were made from it and leave with it. A chat copy's name
                    // carries Live's one "[Label] " for its platform: only that is taken off (the name may start with one too).
                    if (msg.user_id == null && msg.source_platform) {
                        await database.forgetRelayNotes(msg.source_platform, String(msg.username || '').replace(/^\s*\[[A-Za-z]+\]\s*/, ''));
                    }
                    // Its historical relay copy (migration 0100) leaves with it: never resurrected.
                    await database.run("DELETE FROM relay_log WHERE source_ref = ?", ['c' + Number(msg.id)]);
                    // Its words leave the AI summaries that quote it, in this transaction (server/ai/forget-words.js).
                    await forgetWords.lines(database, { chat: [Number(msg.id)] });
                    // A line from someone with an account: that account's AI notes (scope 'user', and its day records) go too,
                    // in this transaction. If that fails, the removal fails with it and the line stays.
                    if (msg.user_id != null) await require('../ai/person-memory').forgetRemovedLine(Number(msg.user_id));
                    removed = { source: 'chat', id: Number(msg.id), stream_id: msg.stream_id == null ? null : Number(msg.stream_id), channel_user_id: msg.channel_user_id == null ? null : Number(msg.channel_user_id) };
                }
            } else if (canonical.prefix === 'r') {
                await database.run('UPDATE room_messages SET archive_removed_at = ov_now() WHERE id = ?', [numeric]);
                await forgetWords.lines(database, { room: [numeric] });
                removed = { source: 'room', id: numeric };
            } else {
                // relay_log is the archive-only outside-platform copy; archive_removed_at hides it from every archive read.
                await database.run('UPDATE relay_log SET archive_removed_at = ov_now() WHERE id = ?', [numeric]);
                const line = await database.get('SELECT platform, username_key FROM relay_log WHERE id = ?', [numeric]);
                // username_key is the name as the log keys it (migration 0100 took the chat copy's label off already).
                if (line) await database.forgetRelayNotes(line.platform, line.username_key);
                await forgetWords.lines(database, { relay: [numeric] });
                removed = { source: 'relay', id: numeric };
            }
            await database.run("UPDATE archive_removal_requests SET status = 'removed', decided_at = ov_now(), decided_by = ?, decision_note = ? WHERE id = ?",
                [decidedBy, cleaned.value, requestId]);
            // Moderator ingress calls us inside its idempotency transaction. A savepoint is
            // not a commit; the SDK discards this hook if the outer write rolls back.
            if (removed && typeof handle.afterCommit === 'function') handle.afterCommit(invalidate);
            return { ok: true, id: requestId, status: 'removed', ref: row.ref, removed };
        });
        if (outcome.removed && typeof handle.afterCommit !== 'function') invalidate();
        return outcome;
    }

    return { request, list, decide, sitemapRevision };
}

module.exports = { createRemovalRequests, canonicalRef, VALID_REASONS, STATUSES };
