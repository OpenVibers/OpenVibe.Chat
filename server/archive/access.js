'use strict';
/**
 * Who can open the /logs pages (server/archive/pages.js), as one rule for the router and for any page that links there.
 *
 *   CHAT_ARCHIVE_PAGES on (default)   everybody: the router is mounted for all readers
 *   CHAT_ARCHIVE_PAGES=staff          a signed-in, unbanned account with staff.moderation.logs; everybody else gets 404
 *   CHAT_ARCHIVE_PAGES=0              nobody: the router is not mounted (server/app.js)
 *
 * A link to a /logs page shows only when this says yes, so no reader is offered a page that answers 404.
 */
const { can } = require('../auth/permissions');

/** The signed-in viewer a staff-only archive lets in, or null. actor is viewerOf()'s { kind, user }. */
function staffArchiveReader(actor) {
    const user = actor && actor.kind === 'user' ? actor.user : null;
    if (!user || user.is_banned || !can(user, 'staff.moderation.logs')) return null;
    return user;
}

/** True when /logs answers this viewer with a page rather than the site's not-found page. */
function canOpenArchive(config, actor) {
    const pages = config && config.archivePages;
    if (!pages) return false;
    if (pages.enabled) return true;
    if (pages.staffOnly) return !!staffArchiveReader(actor);
    return false;
}

module.exports = { canOpenArchive, staffArchiveReader };
