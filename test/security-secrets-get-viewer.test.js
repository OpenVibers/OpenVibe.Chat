'use strict';
/**
 * Chat's secrets crawl (test/security-secrets.test.js), its GET part as a viewer: every GET
 * route, page and probe answers with no environment secret, and no stored provider key unless it is the site owner.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/security-secrets-get-viewer.test.js
 */
require('./helpers/security-secrets').run({ get: 'viewer' });
