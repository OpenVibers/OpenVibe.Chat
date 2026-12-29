'use strict';
/**
 * Chat's secrets never leave in a response, an event or a log line (roadmap WS-R task 5, the
 * internal-secret class). Chat boots with a sentinel in every secret it holds: its Network OAuth
 * client secret, its OpenVibe.Events subscription secret, and the provider keys it reads from Live's
 * site settings (GIF, TTS, soundboard). Then every GET route the booted app has (listed from
 * Express's router stack, test/security-crawl.js) is requested as anonymous, a viewer, a streamer, a global
 * mod, an admin and the site owner, along with the probes (/health, /ready), unknown paths, every
 * seeded parameter value per route, every write route with a broken body (anonymous and admin),
 * the internal routes with a wrong, missing or other-audience service token, and the
 * events webhook with a forged signature. No body or header may contain an environment secret;
 * the stored provider keys are shown to the site owner only (the TTS settings page, where they are
 * edited). The events outbox and the log lines written meanwhile may not contain them either.
 *
 * This file: the control, the write routes and the internal routes. The GET crawl is in
 * test/security-secrets-get-<person>.test.js, one file for each person (test/helpers/security-secrets.js).
 *
 *   node --import ./test/helpers/pg-preload.mjs test/security-secrets.test.js
 */
require('./helpers/security-secrets').run({ rest: true });
