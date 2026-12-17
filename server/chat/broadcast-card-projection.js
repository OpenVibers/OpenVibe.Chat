'use strict';

// Internal reducer for facts from a properly authorized Media revision. No route, subscriptions,
// WebSocket output or follower delivery. Receipts store digests, never superseded card content.
const { createHash } = require('node:crypto');

const OBJECT = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const EVENT = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/;
const STATES = { live: ['live', 'interrupted', 'ended', 'hidden'], saved: ['ready', 'hidden'] };
const LIFECYCLE = new Set(['live', 'interrupted', 'ended']);
const LIVE = new Set(['live', 'interrupted']);
const KEY = 'object_id = ? AND phase = ? AND destination_kind = ? AND destination_subject = ?';
const HEAD = 'id, revision, privacy_revision, state, terminal, body, body_hash';
const digest = (body) => createHash('sha256').update(body).digest('hex');
const HIDDEN = '{"state":"hidden","display":null}';

function fields(v, allowed) {
    if (!v || typeof v !== 'object' || Array.isArray(v) ||
        Object.keys(v).some((k) => !allowed.includes(k))) throw new TypeError('Invalid broadcast card fields');
}
function match(re, v) { return typeof v === 'string' && re.test(v); }
function positive(v) { return Number.isSafeInteger(v) && v > 0; }
function label(v, max) {
    if (typeof v !== 'string' || v.length > max || !v.trim() || /[\u0000-\u001f\u007f]/.test(v)) {
        throw new TypeError('Invalid broadcast card label');
    }
    return v.trim();
}

function keyOf(v) {
    if (!match(OBJECT, v.objectId) || typeof v.phase !== 'string' || !Object.hasOwn(STATES, v.phase)) throw new TypeError('Invalid broadcast card key');
    const d = v.destination;
    fields(d, ['kind', 'subject']);
    if (d.kind === 'global' && !Object.hasOwn(d, 'subject')) return [v.objectId, v.phase, 'global', ''];
    if (d.kind === 'channel' && match(SUBJECT, d.subject)) return [v.objectId, v.phase, 'channel', d.subject];
    throw new TypeError('Invalid broadcast card destination');
}

function wanted(v) {
    fields(v, ['objectId', 'phase', 'destination', 'eventId', 'revision', 'privacyRevision', 'lifecycle', 'state', 'display']);
    const key = keyOf(v);
    const visibleState = v.phase === 'saved' ? (v.lifecycle === 'ended' ? 'ready' : null) : v.lifecycle;
    if (!match(EVENT, v.eventId) || !positive(v.revision) || !positive(v.privacyRevision) ||
        !LIFECYCLE.has(v.lifecycle) || !STATES[v.phase].includes(v.state) ||
        (v.state !== 'hidden' && v.state !== visibleState)) {
        throw new TypeError('Invalid broadcast card revision');
    }
    let display = null;
    if (v.state === 'hidden') {
        if (v.display !== undefined && v.display !== null) throw new TypeError('Hidden cards have no display data');
    } else {
        const d = v.display;
        fields(d, ['title', 'displayName', 'thumbnailObjectId', 'durationMs']);
        display = { title: label(d.title, 160), displayName: label(d.displayName, 80) };
        if (d.thumbnailObjectId != null) {
            if (!match(OBJECT, d.thumbnailObjectId)) throw new TypeError('Invalid thumbnail object');
            display.thumbnailObjectId = d.thumbnailObjectId;
        }
        if (d.durationMs != null) {
            if (!Number.isSafeInteger(d.durationMs) || d.durationMs < 0) throw new TypeError('Invalid broadcast duration');
            display.durationMs = d.durationMs;
        }
    }
    const body = JSON.stringify({ state: v.state, display });
    return { key, eventId: v.eventId, revision: v.revision, privacyRevision: v.privacyRevision, state: v.state,
        terminal: v.lifecycle === 'ended', body, hash: digest(body),
        inputHash: digest(JSON.stringify([v.revision, v.privacyRevision, v.lifecycle, body])) };
}

function createBroadcastCardProjection(db) {
    if (['tx', 'get', 'run'].some((k) => typeof db?.[k] !== 'function')) {
        throw new TypeError('Chat projection database required');
    }
    const result = (head, kind, extra) => ({
        kind, id: String(head.id), revision: Number(head.revision), privacyRevision: Number(head.privacy_revision),
        state: head.state, ...extra,
    });

    async function apply(value) {
        const v = wanted(value);
        return db.tx(async () => {
            // ON CONFLICT arbitrates first insert; subsequent updates and receipts share the existing row lock.
            const first = await db.get(
                `INSERT INTO broadcast_card_projections
                    (object_id, phase, destination_kind, destination_subject, revision, privacy_revision,
                     state, terminal, body, body_hash)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (object_id, phase, destination_kind, destination_subject)
                  DO NOTHING RETURNING ${HEAD}`,
                [...v.key, v.revision, v.privacyRevision, v.state, v.terminal, v.body, v.hash]
            );
            const head = first || await db.get(`SELECT ${HEAD} FROM broadcast_card_projections WHERE ${KEY} FOR UPDATE`, v.key);
            if (!head) throw new Error('Broadcast projection row disappeared');
            const receipt = await db.get(
                'SELECT input_hash, conflict_reason FROM broadcast_card_receipts WHERE projection_id = ? AND event_id = ?',
                [head.id, v.eventId]
            );
            if (receipt) {
                if (receipt.input_hash !== v.inputHash) return result(head, 'conflict', { reason: 'event' });
                return receipt.conflict_reason
                    ? result(head, 'conflict', { reason: receipt.conflict_reason })
                    : result(head, 'replayed');
            }

            const at = Number(head.revision);
            const privacy = Number(head.privacy_revision);
            let revision = at, privacyRevision = privacy, state = head.state, body = head.body;
            const terminal = head.terminal || v.terminal; // trusted End never depends on projection/visibility ordering
            let reason = null, kind = 'created';
            if (!first) {
                kind = 'stale';
                if (v.privacyRevision >= privacy) {
                    privacyRevision = v.privacyRevision;
                    if (v.state === 'hidden') {
                        // A current ACL can redact even at an unchanged or older Media revision. A tie never unhides.
                        state = 'hidden';
                        body = HIDDEN;
                        revision = Math.max(at, v.revision);
                        kind = revision > at || privacyRevision > privacy || head.state !== 'hidden' ? 'advanced' : 'unchanged';
                    } else if (v.revision >= at) {
                        if (terminal && LIVE.has(v.state)) reason = 'terminal';
                        else if (head.state === 'hidden' && v.privacyRevision === privacy) reason = 'privacy';
                        else if (v.revision === at && head.state !== 'hidden' && v.hash !== head.body_hash) reason = 'revision';
                        else {
                            state = v.state;
                            body = v.body;
                            revision = v.revision;
                            kind = revision > at || privacyRevision > privacy || state !== head.state ? 'advanced' : 'unchanged';
                        }
                    }
                }
                // Older authoritative End can arrive after newer display facts. Never leave a LIVE picture up or revive a hidden body.
                if (terminal && LIVE.has(state)) {
                    state = 'hidden';
                    body = HIDDEN;
                }
            }

            const changed = first || state !== head.state || body !== head.body;
            const update = !first && (changed || terminal !== head.terminal || revision !== at || privacyRevision !== privacy);
            const next = update ? await db.get(
                `UPDATE broadcast_card_projections
                    SET revision = ?, privacy_revision = ?, state = ?, terminal = ?, body = ?, body_hash = ?
                  WHERE id = ? RETURNING ${HEAD}`,
                [revision, privacyRevision, state, terminal, body, digest(body), head.id]
            ) : head;
            // Reserve the immutable facts even for early conflicts. A later retry may not revise the same receipt.
            await db.run(
                'INSERT INTO broadcast_card_receipts (projection_id, event_id, revision, input_hash, conflict_reason) VALUES (?, ?, ?, ?, ?)',
                [head.id, v.eventId, v.revision, v.inputHash, reason]
            );
            const effects = { changed: !!changed, terminalLearned: !!(!head.terminal && terminal) };
            return reason ? result(next, 'conflict', { reason, ...effects }) : result(next, kind, effects);
        });
    }

    // Internal lookup only; callers must reauthorize the current object and destination before presentation.
    async function get(v) {
        fields(v, ['objectId', 'phase', 'destination']);
        const row = await db.get(`SELECT id, revision, privacy_revision, body FROM broadcast_card_projections WHERE ${KEY}`, keyOf(v));
        return row ? { id: String(row.id), revision: Number(row.revision), privacyRevision: Number(row.privacy_revision), ...JSON.parse(row.body) } : null;
    }
    return { apply, get };
}

module.exports = { createBroadcastCardProjection };
