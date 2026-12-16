'use strict';
/**
 * Names wear their items (12-16, the owner: "users are still missing their hats/equips/name effects … that needs to
 * applies to user's names everywhere across all sites"): shared 4.457.0's navbar dresses every element that carries
 * data-ov-subject="usr_…" (or data-ov-user="<username>" when only the username is known) with what its person wears.
 * The attribute goes on the element that holds the name text itself, never on a wrapper around an avatar or other
 * text. Never invent a subject: what the row carries is used, else the username.
 */
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const USERNAME_RE = /^[A-Za-z0-9_.-]{1,40}$/;
const SUBJECT_KEYS = ['subject', 'subject_id', 'sender_subject_id', 'user_subject', 'actor_subject'];

/** The attribute a name element wears: ` data-ov-subject="usr_…"`, ` data-ov-user="name"`, or ''. */
function nameAttr(row, username) {
    if (row) {
        for (const key of SUBJECT_KEYS) {
            const v = row[key];
            if (typeof v === 'string' && SUBJECT_RE.test(v)) return ` data-ov-subject="${v}"`;
        }
    }
    if (username && USERNAME_RE.test(String(username))) return ` data-ov-user="${String(username)}"`;
    return '';
}

module.exports = { nameAttr, SUBJECT_RE, USERNAME_RE };
