'use strict';
/**
 * "What happened" on openvibe.chat/activity: the person's activity feed (server/chat/activity.js) in the same plain
 * list markup the page's other sections use — who, what, where and when, each row opening the place. The page is
 * designed elsewhere; this only supplies the one section, and its look is the shared list's.
 *
 * Opening the page counts as reading it: the rows are taken first (so the newest ones still read as unread on this
 * visit), then the rows shown are marked read and the bottom bar's dot goes away on the next page.
 *
 * The same list is on the Network: every activity row is one OpenVibe notification (server/chat/activity-notify.js),
 * and the menu's Alerts show them. So for someone signed in this section becomes the Network's own list, mounted
 * with the shared notification UI (public/web/activity-notifications.js): the same rows, the same look, the same
 * unread count. Without JavaScript, or without a token, Chat's own rows stay exactly as they are.
 */
const { esc } = require('./layout');
const ui = require('./ui');
const { nameAttr } = require('./names');
const activity = require('../chat/activity');

const LIMIT = 15;
const REACTION = { thumbsup: '👍', thumbsdown: '👎', heart: '❤️', laugh: '😄', surprised: '😮', sad: '😢' };
const ROLE = { owner: 'owner', admin: 'admin', mod: 'moderator', speaker: 'speaker', participant: 'participant', member: 'member', viewer: 'viewer' };

function excerpt(text) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    if (!s) return '';
    const cut = s.length > 90 ? `${s.slice(0, 89)}…` : s;
    return ` <span class="oc-muted">“${esc(cut)}”</span>`;
}

/** One row's "what happened", without the actor and place (both are drawn by the row). */
function what(row, place) {
    const where = `<span class="oc-muted">${esc(place.label)}</span>`;
    switch (row.kind) {
        case 'mention': return `mentioned you in ${where}${excerpt(row.what.excerpt)}`;
        case 'reply': return `replied to your message in ${where}${excerpt(row.what.excerpt)}`;
        case 'reaction': return `reacted ${REACTION[row.what.reaction] || esc(row.what.reaction || '')} to your message in ${where}`;
        case 'server_invite': return `invited you to ${where}`;
        case 'friend_accept': return 'accepted your friend request';
        case 'role': return `gave you the ${esc(ROLE[row.what.role] || row.what.role || '')} role in ${where}`;
        default: return `did something in ${where}`;
    }
}

/**
 * The section, or '' when there is nothing to show. `user` is the signed-in person.
 * `network: true` adds the place the Network's own list is mounted in (the shared notification UI); the rows stay
 * in the page until that list is really there (without JavaScript, or without a token, they are what is read).
 * → HTML for one <section> in the page's plain list markup.
 */
// Nothing waits: said once, with where to go next.
const CAUGHT_UP = '<p class="oc-act-none"><span aria-hidden="true">✓</span> You are all caught up. New messages, friend requests and mentions show up here. <a href="/messages">Open your messages</a></p>';

async function whatHappened(user, { network = false, nothingWaiting = false } = {}) {
    if (!user || !user.id) return '';
    const { items } = await activity.list(user, { limit: LIMIT });
    // With the Network's list in this section, the section is there even when Chat has no rows of its own: the
    // person may still have notifications from everywhere else on OpenVibe.
    // Without the Network's list and with nothing here, the page still says once that nothing waits (it said nothing at all).
    if (!items.length && !network) return nothingWaiting ? CAUGHT_UP : '';
    // Seen now: the rows above keep their unread mark for this visit. Only what this page showed is read; a
    // longer feed keeps the rest unread for the next visit.
    await activity.markRead(user, { ids: items.map((row) => row.id) }).catch(() => {});
    const rows = items.map((row) => {
        const who = row.actor.display_name || row.actor.username || 'Someone';
        const at = ui.when(row.at);
        return `<li class="oc-row oc-act-row${row.read ? '' : ' oc-unread'}"><a href="${esc(row.where.href)}">
${ui.initials(who, null, { avatarUrl: row.actor.avatar_url })}
<span class="oc-row-main"><span class="oc-row-top"><strong${nameAttr(row.actor, row.actor.username)}>${esc(who)}</strong>${at.text ? `<time datetime="${esc(at.iso)}">${esc(at.text)}</time>` : ''}</span>
<span class="oc-row-sub">${what(row, row.where)}</span></span></a></li>`;
    }).join('\n');
    // The Network's list takes this section's place when it is mounted (the shared notification UI).
    const mount = network
        ? '<div id="oc-notif-list" class="oc-notif-list" data-oc-network-list hidden></div>'
        : '';
    // Nothing of Chat's own and nothing waiting: the page says so once (the Network's list, when it mounts, takes
    // this place and says it in its own words).
    const empty = items.length ? ''
        : nothingWaiting ? CAUGHT_UP
            : '<p class="oc-muted">Nothing has happened yet.</p>';
    return `<section class="oc-act-sec oc-act-what" aria-labelledby="oc-act-what">
<h2 class="oc-list-head" id="oc-act-what">What happened</h2>
<div id="oc-act-what-rows">${items.length ? `<ul class="oc-list">${rows}</ul>` : empty}</div>
${mount}
</section>`;
}

module.exports = { whatHappened };
