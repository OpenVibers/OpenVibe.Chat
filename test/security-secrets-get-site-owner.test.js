'use strict';
/**
 * Chat's secrets crawl (test/security-secrets.test.js), its GET part as the site owner (who may see the stored provider keys, and no environment secret): every GET
 * route, page and probe answers with no environment secret, and no stored provider key unless it is the site owner.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/security-secrets-get-site-owner.test.js
 */
require('./helpers/security-secrets').run({ get: 'site owner' });
