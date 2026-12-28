'use strict';
// Actual public Chat layout with an invented body, anonymous presentation only and no app boot.
const path = require('node:path');
const { renderPage } = require('../../server/web/layout');
const SHARED = path.dirname(require.resolve('openvibe-shared/package.json'));
const OWN_LINKS = ['/', '/vibe', '/rooms', '/messages', '/inbox', '/servers', '/settings'];
const ACTIVE = { '/': 'global', '/inbox': 'inbox', '/rooms': 'rooms', '/embed/app': 'global' };
function publicPage(url, embedded = false) {
    return renderPage({
        config: { web: { baseUrl: 'https://openvibe.chat' } },
        path: url, active: ACTIVE[url], title: 'Public fixture', actor: { kind: 'anonymous' },
        robots: 'noindex, nofollow', embedded, footer: url === '/' ? 'full' : 'none',
        body: '<p id="fixture-main"><i data-ov-icon="chat"></i> Public fixture</p>',
    });
}
module.exports = { SHARED, OWN_LINKS, publicPage };
