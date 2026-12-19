'use strict';
/**
 * Public archive removal requests (plan-public-chat-1218 piece 6). Guests and relayed viewers have no account to
 * opt out, so every archived message carries a "Request removal" form. A request names the message ref, one of four
 * reasons and an optional note; a moderator reviews it through the internal moderation queue and approves or declines.
 * Approval hides the message from every archive surface at once: chat_messages and room_messages use is_deleted,
 * relay_log rows get archive_removed_at (kept for audit, filtered by the archive queries).
 */
const VALID_REASONS = ['mine', 'about_me', 'private', 'illegal'];
const STATUSES = ['open', 'removed', 'declined'];
const REF = /^([crl])([0-9]{1,16})$/;
const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const SOURCE = { c: 'chat', r: 'room', l: 'relay' };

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
        const m = REF.exec(String(ref || '').trim());
        const normalized = m ? m[1] + m[2] : null;
        if (!normalized) return { ok: false, error: 'ref' };
        if (!VALID_REASONS.includes(reason)) return { ok: false, error: 'reason' };
        const cleaned = cleanNote(note);
        if (!cleaned.ok) return { ok: false, error: 'note' };
        const requester = SUBJECT.test(String(subject || '')) ? String(subject) : null;
        const found = await sourceArchive().message(normalized, { context: 0 });
        if (!found) return { ok: false, notFound: true };
        const source = SOURCE[m[1]];
        const existing = await database.get("SELECT id FROM archive_removal_requests WHERE ref = ? AND status = 'open'", [normalized]);
        if (existing) {
            await database.run('UPDATE archive_removal_requests SET reason = ?, note = ?, requester_subject = COALESCE(?, requester_subject) WHERE id = ?',
                [reason, cleaned.value, requester, existing.id]);
            return { ok: true, id: Number(existing.id), duplicate: true };
        }
        const res = await database.run('INSERT INTO archive_removal_requests (ref, source, reason, note, requester_subject) VALUES (?, ?, ?, ?, ?)',
            [normalized, source, reason, cleaned.value, requester]);
        return { ok: true, id: Number(res.lastInsertRowid) };
    }

    async function list({ status = 'open', limit = 50 } = {}) {
        if (!STATUSES.includes(status)) return { ok: false, error: 'status' };
        const n = Number(limit);
        if (!Number.isSafeInteger(n) || n < 1 || n > 100) return { ok: false, error: 'limit' };
        const rows = await database.all(`SELECT id, ref, source, reason, note, requester_subject, status, created_at,
                decided_at, decided_by, decision_note
            FROM archive_removal_requests WHERE status = ? ORDER BY id ASC LIMIT ?`, [status, n]);
        return { ok: true, requests: rows.map((r) => ({ ...r, id: Number(r.id) })) };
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
        return await runTx(async () => {
            const row = await database.get('SELECT id, ref, source, status FROM archive_removal_requests WHERE id = ? FOR UPDATE', [requestId]);
            if (!row) return { ok: false, notFound: true };
            if (row.status !== 'open') return { ok: false, state: row.status };
            if (decision === 'decline') {
                await database.run("UPDATE archive_removal_requests SET status = 'declined', decided_at = ov_now(), decided_by = ?, decision_note = ? WHERE id = ?",
                    [decidedBy, cleaned.value, requestId]);
                return { ok: true, id: requestId, status: 'declined', ref: row.ref };
            }
            const m = REF.exec(row.ref);
            if (!m) return { ok: false, error: 'ref' };
            const numeric = Number(m[2]);
            let removed = null;
            if (m[1] === 'c') {
                const msg = await database.get('SELECT id, stream_id, channel_user_id FROM chat_messages WHERE id = ?', [numeric]);
                if (msg) {
                    await database.run("UPDATE chat_messages SET is_deleted = 1, deleted_by = 'archive-removal', deleted_at = ov_now() WHERE id = ?", [Number(msg.id)]);
                    removed = { source: 'chat', id: Number(msg.id), stream_id: msg.stream_id == null ? null : Number(msg.stream_id), channel_user_id: msg.channel_user_id == null ? null : Number(msg.channel_user_id) };
                }
            } else if (m[1] === 'r') {
                await database.run('UPDATE room_messages SET is_deleted = 1, deleted_by = 0 WHERE id = ?', [numeric]);
                removed = { source: 'room', id: numeric };
            } else {
                await database.run('UPDATE relay_log SET archive_removed_at = ov_now() WHERE id = ?', [numeric]);
                removed = { source: 'relay', id: numeric };
            }
            await database.run("UPDATE archive_removal_requests SET status = 'removed', decided_at = ov_now(), decided_by = ?, decision_note = ? WHERE id = ?",
                [decidedBy, cleaned.value, requestId]);
            return { ok: true, id: requestId, status: 'removed', ref: row.ref, removed };
        });
    }

    return { request, list, decide };
}

module.exports = { createRemovalRequests, VALID_REASONS, STATUSES };
