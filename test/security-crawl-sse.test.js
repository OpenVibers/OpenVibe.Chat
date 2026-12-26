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
const http = require('http');
const { crawl, fastHttp, getPaths, coverage, assertCoverage } = require('./security-crawl');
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

t('an SSE reply counts like any other: raw headers and redirects carried, a GET stream that stops before its first event is no reply', async () => {
    // The crawl's coverage() (main's #966) counts a reply only with its raw header lines and
    // redirects; a truncated one is missed, and so is a GET stream that ends cleanly with no
    // event (its 200 says nothing about the body). Three streams on a bare server, no Chat boot.
    const server = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Fixture': 'sse-raw' });
        if (req.url === '/open') res.write('event: messages\ndata: {"seed":"first"}\n\n');   // then held open
        else if (req.url === '/cut') { res.write('event: messages\ndata: {"half'); setImmediate(() => res.socket.destroy()); }
        else res.end();   // a clean, complete end: HEAD's answer, or a GET whose first read failed
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const bare = fastHttp({ base: `http://127.0.0.1:${server.address().port}` });
    try {
        const open = await bare('GET', '/open');
        assert.strictEqual(open.status, 200);
        assert.strictEqual(open.text, 'event: messages\ndata: {"seed":"first"}\n\n', 'the first complete event');
        assert.ok(Array.isArray(open.rawHeaders) && open.rawHeaders.includes('sse-raw'), 'raw header lines carried for the leak scan');
        assert.deepStrictEqual(open.redirects, [], 'the redirects followed (none) are carried');
        const ended = await bare('HEAD', '/ended');
        assert.deepStrictEqual([ended.status, ended.text, Array.isArray(ended.rawHeaders), Array.isArray(ended.redirects)], [200, '', true, true]);
        const emptyGet = await bare('GET', '/ended');
        assert.strictEqual(emptyGet.status, 0, `a GET stream that ends before any event is no reply (got ${emptyGet.status} ${JSON.stringify(emptyGet.text)})`);
        const cut = await bare('GET', '/cut');
        assert.strictEqual(cut.status, 0, `a stream cut mid-event is no reply (got ${cut.status} ${JSON.stringify(cut.text)})`);
        const { counts, observe } = coverage();
        for (const [m, p] of [['GET', '/open'], ['HEAD', '/ended'], ['GET', '/ended'], ['GET', '/cut']]) await observe(`anonymous: ${m} ${p}`, () => bare(m, p));
        assert.deepStrictEqual([counts.answered, counts.missed], [2, ['anonymous: GET /ended', 'anonymous: GET /cut']]);
        assert.throws(() => assertCoverage(counts, 4, 'sse fixture'), /missed .*anonymous: GET \/ended/);
    } finally {
        bare.close();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
});

t('a stream whose seed read fails is cut, not ended, and the crawl does not count it as covered', async () => {
    const db = require('../server/db/database');
    const original = db.all;
    // Only the stream's listing read fails (the archive's keyset page query).
    db.all = async (sql, args) => {
        if (/ORDER BY ov_ts\(_u\.ts\)/.test(sql)) throw new Error('archive read failed');
        return original.call(db, sql, args);
    };
    try {
        const path = '/api/v1/archive/messages/stream?scope=global';
        const raw = await new Promise((resolve, reject) => {
            const rq = http.get(`${h.base}${path}`, { headers: { 'x-forwarded-for': 'sse-readfail-raw' } }, (res) => {
                let body = '';
                res.on('data', (c) => { body += c; });
                res.on('error', () => {});
                res.on('close', () => resolve({ status: res.statusCode, complete: res.complete, body }));
            });
            rq.on('error', (e) => { if (!rq.res) reject(e); });
        });
        assert.deepStrictEqual(raw, { status: 200, complete: false, body: '' }, 'the 200 is already out; the failed read cuts the response instead of ending it');
        const { counts, observe } = coverage();
        await observe(`anonymous: GET ${path}`, () => request('GET', path, { headers: { 'x-forwarded-for': 'sse-readfail-crawl' } }));
        assert.deepStrictEqual([counts.answered, counts.missed], [0, [`anonymous: GET ${path}`]], 'a failed seed read is a miss, not coverage');
    } finally {
        db.all = original;
    }
});

t.run(async () => { if (request) request.close(); if (h) await h.close(); });
