'use strict';

const media = require('../media/attachments');
const db = require('../db/database');
const helper = require('../rooms/attachments');
const files = helper.tableHelpers('global_message_attachments');
const isSubject = require('./references').isSubject;

const enabled = () => process.env.CHAT_GLOBAL_ATTACHMENTS === '1' && media.enabled();
const MAX_UPLOAD = 10 * 1024 * 1024;
const accepted = /^(image\/(png|jpeg|gif|webp|avif)|application\/pdf|text\/plain)$/;
let uploadFetch = null;
const issue = (status, message) => Object.assign(new Error(message), { status });

async function upload(file, token) {
    if (!enabled()) throw issue(503, 'Attachments are not available in Global Chat.');
    if (!file || !accepted.test(file.mimetype) || !file.size || file.size > MAX_UPLOAD) {
        throw issue(415, 'Choose a supported picture, PDF, or text file up to 10 MB.');
    }
    const config = require('../config');
    const body = new FormData();
    body.append('file', new Blob([file.buffer], { type: file.mimetype }), file.originalname);
    let response;
    try {
        response = await (uploadFetch || fetch)(config.media.baseUrl + '/api/v1/attachments', {
            method: 'POST', headers: { Authorization: 'Bearer ' + token }, body, redirect: 'error', signal: AbortSignal.timeout(15000),
        });
    } catch { throw issue(502, 'The file could not be uploaded.'); }
    const result = await response.json().catch(() => null);
    if (!response.ok || !helper.ATTACHMENT_ID.test(result?.id || '')) {
        throw issue([413, 415, 429].includes(response.status) ? response.status : 502, 'The file could not be uploaded.');
    }
    return { id: result.id };
}

async function resolve(raw, subject) {
    if (raw == null || raw === '' || (Array.isArray(raw) && !raw.length)) return [];
    if (!enabled()) throw issue(503, 'Attachments are not available in Global Chat.');
    if (!isSubject(subject)) throw issue(403, 'A verified account is required to attach files.');
    const inputs = Array.isArray(raw) ? raw : [raw];
    if (inputs.length > helper.MAX_ATTACHMENTS) throw issue(400, 'Attach at most four files.');
    const ids = new Set();
    for (const input of inputs) {
        const id = typeof input === 'string' ? input : input?.media_attachment_id;
        if (!helper.ATTACHMENT_ID.test(id || '') || ids.has(id)) throw issue(400, 'Each file needs a distinct Media attachment ID.');
        ids.add(id);
    }
    return await Promise.all([...ids].map(async (id) => {
        let att;
        try { att = await media.attachment(id, subject); }
        catch (err) {
            if (err.status === 404) throw issue(404, 'One of the attachments was not found for this account.');
            throw issue(502, 'One of the attachments could not be verified.');
        }
        const mime = String(att?.mime || '').split(';')[0].trim().toLowerCase();
        const image = att?.kind === 'image' && /^image\/(png|jpeg|gif|webp|avif)$/.test(mime);
        const file = att?.kind === 'file' && /^(text\/plain|application\/pdf)$/.test(mime);
        if (att?.id !== id || !helper.mediaUrl(att.url) || !(image || file)) throw issue(415, 'Global Chat accepts supported pictures, PDFs, and plain text files.');
        return { id, mime, kind: att.kind, url: att.url, name: att.name, size: att.size, width: att.width, height: att.height, owner_subject: subject };
    }));
}

async function persist(id, attachments, subject) {
    if (!isSubject(subject) || attachments.some((a) => a.owner_subject !== subject)) throw issue(403, 'The message account changed before the attachments were sent.');
    let rows;
    try { rows = await files.createRows(id, attachments); }
    catch (err) { if (err.code === '23505') throw issue(409, 'That file is already attached to a Global message.'); throw err; }
    const kept = await Promise.allSettled(attachments.map((a) => media.keepAttachment(a.id, subject, 'global:' + id)));
    if (kept.some((r) => r.status !== 'fulfilled' || !r.value)) {
        // The line is taken back with its transaction; its files are owed to Media once that is done (saveChatMessage).
        throw Object.assign(issue(502, 'One of the files could not be kept with your message.'), { oweFiles: attachments.map((a) => ({ attachment_id: a.id, owner_subject: subject })) });
    }
    return rows.map(helper.publicReference).filter(Boolean);
}

async function hydrate(messages) {
    if (!enabled()) return;
    const ids = messages.filter((m) => Number(m.is_global) === 1 && !m.is_deleted).map((m) => Number(m.id)).filter(Boolean);
    if (!ids.length) return;
    // The history page can be memoized. Join non-deleted, unexpired rows again before exposing file URLs.
    const rows = await db.all(
        'SELECT f.* FROM global_message_attachments f JOIN chat_messages m ON m.id = f.message_id '
        + 'WHERE f.message_id = ANY(?) AND m.is_global = 1 AND m.is_deleted = 0 '
        + "AND (m.auto_delete_at IS NULL OR datetime(m.auto_delete_at) > datetime('now')) ORDER BY f.message_id, f.position", [ids]);
    const map = new Map();
    for (const row of rows) {
        const key = Number(row.message_id);
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(row);
    }
    for (const m of messages) if (Number(m.is_global) === 1 && !m.is_deleted && map.has(Number(m.id))) {
        m.media_attachments = map.get(Number(m.id)).map(helper.publicReference).filter(Boolean);
    }
}

module.exports = { enabled, upload, resolve, persist, hydrate, MAX_UPLOAD, _setUploadFetch(fn) { uploadFetch = fn; } };
