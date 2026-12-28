'use strict';
// Actual Chat layout with an invented body and no app boot: a public (anonymous) page, or the same page drawn for a
// signed-in person, as server/web/pages.js viewerOf hands it over (the user and the session token beside it).
const path = require('node:path');
const { renderPage } = require('../../server/web/layout');
const SHARED = path.dirname(require.resolve('openvibe-shared/package.json'));
const OWN_LINKS = ['/', '/vibe', '/rooms', '/messages', '/inbox', '/servers', '/settings'];
const ACTIVE = { '/': 'global', '/inbox': 'inbox', '/rooms': 'rooms', '/embed/app': 'global' };
// The fields Network's session answer carries, the staff ones included: the page is the person's own.
const SIGNED_IN_USER = Object.freeze({
    id: 4242, username: 'paintreader', display_name: 'Paint Reader', avatar_url: null, profile_color: '#8b5cf6',
    role: 'user', is_banned: 0, ban_reason: null, staff_caps: [], subject_id: 'usr_' + 'P'.repeat(26),
});
function publicPage(url, embedded = false, actor = { kind: 'anonymous' }) {
    return renderPage({
        config: { web: { baseUrl: 'https://openvibe.chat' } },
        path: url, active: ACTIVE[url], title: 'Public fixture', actor,
        robots: 'noindex, nofollow', embedded, footer: url === '/' ? 'full' : 'none',
        body: '<p id="fixture-main"><i data-ov-icon="chat"></i> Public fixture</p>',
    });
}
function signedInPage(url, token) {
    return publicPage(url, false, { kind: 'user', user: { ...SIGNED_IN_USER }, token });
}
module.exports = { SHARED, OWN_LINKS, SIGNED_IN_USER, publicPage, signedInPage };
