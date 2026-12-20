'use strict';
/**
 * The archive clause in the privacy page (plan-public-chat-1218 piece 5): the words follow this
 * site's own switch. The shared legal kit renders the present tense when the archive pages are
 * mounted and the launch words when they are not, so the page never promises an archive that is
 * not there and never calls a live archive a preparation.
 */
const assert = require('assert');
const { suite } = require('./helpers');
const { legalSite } = require('../server/web/legal-site');

const t = suite('legal-archive-disclosure');

t('the archive gate decides what the privacy page says', () => {
    assert.strictEqual(legalSite({ archivePages: { enabled: true } }, 'OpenVibe.Chat').archive, 'live',
        'the pages are mounted: the page says the archive is there');
    assert.strictEqual(legalSite({ archivePages: { enabled: false } }, 'OpenVibe.Chat').archive, 'preparing',
        'the pages are not mounted: the page says the archive is preparing');
    assert.strictEqual(legalSite({}, 'OpenVibe.Chat').archive, 'preparing',
        'no archive switch at all: the page says the archive is preparing');
    assert.strictEqual(legalSite({ archivePages: {} }, 'OpenVibe.Chat').archive, 'preparing',
        'an archive switch without the flag: the page says the archive is preparing');
});

t('the descriptor keeps the rest of the site identity', () => {
    const s = legalSite({ archivePages: { enabled: true } }, 'OpenVibe.Chat');
    assert.strictEqual(s.id, 'chat');
    assert.strictEqual(s.service, 'chat');
    assert.strictEqual(s.host, 'openvibe.chat');
    assert.strictEqual(s.profile, 'ugc');
    assert.strictEqual(s.name, 'OpenVibe.Chat');
});

t.run();
