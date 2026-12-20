'use strict';
/**
 * The site descriptor the shared legal kit renders (openvibe-shared/legal). It carries one fact
 * about this site's own state: whether the public chat archive pages are mounted. The privacy
 * page then says what is true - the archive is running, or it is preparing - instead of
 * promising an archive that is not there (plan-public-chat-1218 piece 5).
 */
function legalSite(config, name) {
    const live = !!(config && config.archivePages && config.archivePages.enabled);
    return { id: 'chat', service: 'chat', host: 'openvibe.chat', name, profile: 'ugc', archive: live ? 'live' : 'preparing' };
}

module.exports = { legalSite };
