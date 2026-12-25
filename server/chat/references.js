'use strict';
// Names are an input hint on a new write, never an account link on history reads.
// The ctx_users projection narrows the candidates; Network must still attest to the
// current name AND subject in one bounded batch. Never send it message text.
const db = require('../db/database');
const friends = require('./network-friends');
const blocks = require('./network-blocks');
const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const NAME = /^[A-Za-z0-9_]{3,24}$/;
const MAX_MENTIONS = 10;
const MENTION = /https?:\/\/[^\s<>"']+|(?<![\p{L}\p{N}\p{M}_@/])@([A-Za-z0-9_]{3,24})(?![\p{L}\p{N}\p{M}_])/giu;
const isSubject = s => typeof s === 'string' && SUBJECT.test(s);
const handleSet = text => {
    const out = new Set();
    for (const m of String(text || '').matchAll(MENTION)) {
        if (!m[1] || !NAME.test(m[1])) continue;
        out.add(m[1].toLowerCase());
        if (out.size === MAX_MENTIONS) break;
    }
    return out;
};

// An account never silently changes its subject. Refuse ambiguous legacy links
// rather than choosing a plausible-looking row. idx_ctx_users_subject backs this read.
async function forSubjects(subjects) {
    if (!Array.isArray(subjects) || !subjects.length || subjects.length > 20 || !subjects.every(isSubject)) return null;
    const wanted = [...new Set(subjects)];
    const rows = await db.all('SELECT id, subject_id FROM ctx_users WHERE subject_id = ANY(?) LIMIT ?', [wanted, wanted.length + 1]);
    const bySubject = new Map(rows.map(row => [row.subject_id, row]));
    if (rows.length !== wanted.length || bySubject.size !== wanted.length) return null;
    return wanted.map(s => bySubject.get(s));
}

async function verified(candidates, wanted) {
    const ids = [...new Set(candidates.map(row => row.subject_id).filter(isSubject))];
    if (!ids.length) return [];
    const named = await friends.readNames(ids, { timeoutMs: 1200 });
    const out = new Map();
    const ambiguous = new Set();
    for (const row of candidates) {
        const subject_id = row.subject_id;
        if (!isSubject(subject_id)) continue;
        const person = named[subject_id];
        if (!person || person.banned || person.subject?.id !== subject_id || person.subject?.type !== 'user'
            || typeof person.username !== 'string' || !NAME.test(person.username)) continue;
        const username = person.username.toLowerCase();
        if (!wanted.has(username) || ambiguous.has(username)) continue;
        if (out.has(username) && out.get(username).id !== row.id) {
            ambiguous.add(username);
            out.delete(username);
        } else out.set(username, { id: row.id, username, subject_id });
    }
    return [...out.values()];
}

// Legacy DM compose may name someone. Validate EVERY recipient; a partial group
// or a fallback from a supplied subject to a handle is never a success.
async function forNames(names, senderSubject) {
    if (!Array.isArray(names) || !names.length || names.length > MAX_MENTIONS) return null;
    const wanted = new Set();
    for (const value of names) {
        if (typeof value !== 'string' || !NAME.test(value.replace(/^@/, ''))) return null;
        wanted.add(value.replace(/^@/, '').toLowerCase());
    }
    const ctx = require('../live-context');
    const candidates = [];
    for (const name of wanted) {
        const local = await ctx.ensureUserByUsername(name).catch(() => null);
        const row = local || (senderSubject && await friends.friendByName(senderSubject, name).catch(() => null));
        if (!row?.id || !isSubject(row.subject_id)) return null;
        candidates.push(row);
    }
    const linked = await forSubjects(candidates.map(c => c.subject_id));
    if (!linked) return null;
    const result = await verified(linked, wanted);
    return result.length === wanted.size ? result : null;
}

// Preserve the existing scope and blocking rules. In particular, writing a name
// in a private DM never identifies anyone outside the conversation, and a person
// blocked from a room (their row kept with role 'blocked') is not one of its members.
async function bind(text, actorId, { roomId, conversationId } = {}) {
    const wanted = handleSet(text);
    if (!actorId || !wanted.size) return [];
    try {
        const membership = roomId
            ? 'AND EXISTS (SELECT 1 FROM room_members m WHERE m.room_id = ? AND m.user_id = u.id AND m.role != \'blocked\')'
            : conversationId
                ? 'AND EXISTS (SELECT 1 FROM dm_participants p WHERE p.conversation_id = ? AND p.user_id = u.id AND (p.subject_id IS NULL OR p.subject_id = u.subject_id))'
                : '';
        const rows = await db.all(`SELECT u.id, u.subject_id FROM ctx_users u
            WHERE lower(u.username) = ANY(?) AND u.id != ? AND u.subject_id IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM ctx_users other WHERE other.subject_id = u.subject_id AND other.id != u.id)
              ${membership} LIMIT ?`, [[...wanted], actorId, ...(membership ? [roomId || conversationId] : []), MAX_MENTIONS + 1]);
        if (rows.length > MAX_MENTIONS) return [];
        const verifiedRows = await verified(rows, wanted);
        const eligible = [];
        for (const p of verifiedRows) if (!(await blocks.eitherBlockedUsers(actorId, p.id))) eligible.push(p);
        return eligible;
    } catch {
        // The text is still a message; a failed lookup is NEVER evidence of ownership.
        return [];
    }
}

const publicRefs = rows => rows.map(({ username, subject_id }) => ({ username, subject_id }));
const keep = (mentions, text) => {
    const handles = handleSet(text);
    return Array.isArray(mentions) ? mentions.filter(m => m && isSubject(m.subject_id) && handles.has(m.username)) : [];
};
// For actions with an optional immutable selector, its presence is decisive:
// a malformed or unknown subject must not fall through to an old name.
async function one(name, subject) {
    if (subject != null && name) return null;
    const matches = subject != null ? await forSubjects([subject]) : await forNames([name]);
    if (!matches?.length) return null;
    const actual = await require('../live-context').getUserById(matches[0].id);
    return actual?.subject_id === matches[0].subject_id ? actual : null;
}
module.exports = { one, bind, publicRefs, keep, forSubjects, forNames, handleSet, isSubject };
