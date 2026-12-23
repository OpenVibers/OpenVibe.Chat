'use strict';
/**
 * The security crawl (test/security-crawl.js) against a route that never ends: the archive's SSE
 * tail, GET /api/v1/archive/messages/stream. security-private and security-secrets GET every route
 * of the booted app; a crawl that waited for that stream's end hung each worker until it timed out.
 * Here the crawl must answer every request with the stream's first event (checked for leaks like
 * any body, so the seed frame's words are found), and close each socket so the server frees the
 * slot: more requests than the stream's 64-connection cap all answer 200, none 503.
 */
const assert = require('assert');
const { suite } = require('./helpers');
const { crawl, fastHttp, getPaths } = require('./security-crawl');
const { bootArchiveApi } = require('./archive-api-fixture');

const t = suite('security crawl: SSE routes');
let h, request;

t('boot', async () => {
    ({ h } = await bootArchiveApi());
    request = fastHttp(h); h.http = request;
});

t('the crawl lists the archive stream, reads its first event and frees every slot (80 requests > the 64 cap)', async () => {
    const path = '/api/v1/archive/messages/stream';
    assert.ok(getPaths(h.server, () => ['x']).includes(path), 'the crawl lists the stream route');
    const paths = Array.from({ length: 40 }, () => path);
    let guard;
    const timedOut = new Promise((_, reject) => { guard = setTimeout(() => reject(new Error('the crawl is still waiting for an SSE stream to end')), 30000); });
    // Two signed-out people, each on its own address (crawl() assigns them), stay under the
    // archive's 60-a-minute anonymous budget while their 80 requests pass the stream cap.
    const r = await Promise.race([crawl(h, paths, { anonymous: null, anonymous2: null }, () => ({ seed: 'orchid visible global' })), timedOut]);
    clearTimeout(guard);
    assert.deepStrictEqual(r.statuses, { '2xx': 80 }, 'every stream request answers 200 (a 503 means a slot was never freed)');
    assert.strictEqual(r.answered, 80);
    assert.strictEqual(r.found.length, 80, `each answer carries the seed frame (found ${r.found.length})`);
    assert.ok(r.found.every((f) => f.includes(`GET ${path} → 200 carries seed in its body`)), r.found[0]);
});

t.run(async () => { if (request) request.close(); if (h) await h.close(); });
