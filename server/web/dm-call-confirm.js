'use strict';

const { esc } = require('./layout');
const { initials } = require('./ui');
const { isSubject } = require('../chat/references');

const COOKIE = 'oc_dm_call_prompt';
const TTL_MS = 60_000;

// This cookie carries only a one-time UI selection across the redirect to a clean
// conversation URL. It is not call authority: an authenticated Chat-origin POST is still required.
function remember(res, options, viewer, recipient, path, username) {
    res.cookie(COOKIE, JSON.stringify({ viewer, recipient, path, username, until: Date.now() + TTL_MS }), { ...options, maxAge: TTL_MS });
}

function take(req, res, options, viewer, recipient, path) {
    if (!isSubject(viewer) || !isSubject(recipient)) return false;
    let hint;
    try { hint = JSON.parse(req.cookies?.[COOKIE]); } catch { return false; }
    if (!hint || hint.viewer !== viewer || hint.recipient !== recipient || hint.path !== path) return false;
    res.clearCookie(COOKIE, options);
    return Number.isSafeInteger(hint.until) && hint.until > Date.now() && typeof hint.username === 'string' &&
        /^[A-Za-z0-9_]{3,24}$/.test(hint.username) ? hint.username : null;
}

function render(person, { conversationId, dismiss }) {
    const name = person.display_name || person.username;
    const avatar = initials(name, null, { avatarUrl: person.avatar_url });
    const isDraft = !conversationId;
    const action = isDraft ? '/messages/new' : `/messages/${Number(conversationId)}/call`;
    const controls = isDraft
        ? `<input type="hidden" name="intent" value="call"><input type="hidden" name="subject_id" value="${esc(person.subject_id)}">`
        : `<input type="hidden" name="confirm_subject" value="${esc(person.subject_id)}">`;
    return `<section class="oc-dm-call-confirm" id="oc-dm-call-confirm" aria-label="Call confirmation">
<form method="post" action="${action}">${controls}<button class="oc-button oc-dm-confirm-start" type="submit" autofocus>${avatar}<span>Call ${esc(name)}</span></button></form>
<a class="oc-dm-confirm-not-now" href="${esc(dismiss)}">Not now</a>
</section>`;
}

module.exports = { remember, take, render };
