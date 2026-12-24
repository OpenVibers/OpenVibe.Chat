'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const { assertCoverage, coverage, crawl, fastHttp, leaks, unavailable } = require('./security-crawl');

/** What fastHttp answers for a complete reply: the raw header lines and the redirects it went through. */
const reply = (status, extra = {}) => ({ status, text: '', headers: {}, rawHeaders: [], redirects: [], ...extra });

(async () => {
    const actors = { anonymous: null, member: { token: 'fixture-browser-session' } };
    const paths = ['/complete', '/lost', '/zero', '/partial', '/hidden-hops'];
    const seen = [];
    const r = await crawl({ http() { assert.fail('the injected transport must be used'); } }, paths, actors, () => ({}), {
        request: async (method, path, opts) => {
            seen.push([method, path, opts.token]);
            if (path === '/lost') throw new Error('no response');
            if (path === '/zero') return reply(0);
            if (path === '/partial') return { status: 200, headers: {} };
            // A transport that followed redirects without showing them (fetch) cannot stand in for the scan.
            if (path === '/hidden-hops') return { status: 200, text: '', headers: {} };
            return reply(404);
        },
    });
    const pairs = Object.values(actors).flatMap(a => paths.map(p => ['GET', p, a && a.token]));
    assert.deepEqual(seen.sort(), pairs.sort(), 'all requested paths and identities reach the injected transport');
    assert.equal(r.asked, 10);
    assert.equal(r.answered, 2, 'complete refusals count; thrown, status-zero, incomplete and hop-hiding replies do not');
    assert.deepEqual(r.statuses, { '4xx': 2, none: 8 });
    assert.deepEqual(r.missed.slice().sort(), Object.keys(actors).flatMap(who => ['/hidden-hops', '/lost', '/partial', '/zero'].map(p => `${who}: GET ${p}`)).sort());
    assert.throws(() => assertCoverage(r, pairs.length, 'read fixture'), /missed anonymous: GET \/hidden-hops/);

    // The write and internal fixture loops use the same accounting, including empty 204 bodies.
    const { counts, observe } = coverage();
    for (const verb of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        const got = await observe(`member: ${verb} /fixture`, () => reply(204));
        assert.equal(got.status, 204);
    }
    assertCoverage(counts, 4, 'write fixture');
    assert.deepEqual(counts.statuses, { '2xx': 4 });
    assert.throws(() => assertCoverage(counts, 5, 'write fixture'), /asked 4\/5/);

    // (1) A complete 500 or 503 is a server failure, not coverage: nothing shows the path ran. It is still returned,
    // so the caller scans it for leaks.
    {
        const failing = await crawl({}, ['/ok', '/crash', '/down'], { member: actors.member }, () => ({ secret: 'sentinel-crash' }), {
            request: async (method, path) => (path === '/crash' ? reply(500, { text: 'sentinel-crash' }) : path === '/down' ? reply(503, { body: { error: 'later' } }) : reply(200)),
        });
        assert.equal(failing.answered, 1, 'only the 200 is coverage');
        assert.deepEqual(failing.failed.slice().sort(), ['member: GET /crash → 500 (server failure 500)', 'member: GET /down → 503 (server failure 503)']);
        assert.deepEqual(failing.statuses, { '2xx': 1, '5xx': 2 });
        assert.deepEqual(failing.found, ['member: GET /crash → 500 carries secret in its body'], 'a failed reply is still scanned');
        assert.throws(() => assertCoverage(failing, 3, 'crash fixture'), /2 replies were not the expected ones: member: GET \/crash → 500/);

        // A route whose dependency is down may answer its own named reply, and only that one.
        const rules = [{ path: /^\/dep(\?|$)/, status: 503, body: { error: 'Dependency is down' } }];
        const named = await crawl({}, ['/dep', '/dep?x=1', '/other'], { member: actors.member }, () => ({}), {
            expect: unavailable(rules),
            request: async (method, path) => (path === '/dep' ? reply(503, { body: { error: 'Dependency is down' } })
                : path === '/dep?x=1' ? reply(503, { body: { error: 'TypeError: x is undefined' } }) : reply(503, { body: { error: 'Dependency is down' } })),
        });
        assert.equal(named.answered, 1, 'the named reply on its own route only');
        assert.deepEqual(named.failed.map(f => f.split(' → ')[0]).sort(), ['member: GET /dep?x=1', 'member: GET /other']);
    }

    // (3) An expectation can require the refusal: an unexpected 2xx, or another refusal, is not coverage.
    {
        const { counts: c, observe: o } = coverage();
        const refused401 = (res) => (res.status === 401) || `expected 401, got ${res.status}`;
        await o('invalid: POST /internal/x', () => reply(401), refused401);
        assert.ok(await o('wrong audience: POST /internal/x', () => reply(200), refused401), 'returned for the leak scan');
        await o('missing: DELETE /internal/x/1', () => reply(400), refused401);
        assert.equal(c.answered, 1);
        assert.deepEqual(c.failed, ['wrong audience: POST /internal/x → 200 (expected 401, got 200)', 'missing: DELETE /internal/x/1 → 400 (expected 401, got 400)']);
        assert.throws(() => assertCoverage(c, 3, 'internal fixture'), /2 replies were not the expected ones/);
    }

    // Local transport: a real truncated body, repeated headers, redirect hops and a DELETE body, without booting Chat
    // or reaching a service.
    const server = http.createServer((req, res) => {
        if (req.url === '/partial') {
            res.writeHead(200, { 'content-length': '8' });
            res.write('part', () => res.socket?.destroy());
            return;
        }
        // (2) A redirect whose own body and raw header lines carry a value; the final reply is clean.
        if (req.url === '/hop') {
            res.setHeader('X-Hop', ['plain', 'sentinel-hop-header']);
            res.writeHead(302, { location: '/clean' });
            res.end('moved: sentinel-hop-body');
            return;
        }
        // A redirect that keeps the asker's own query is not a leak; the same value anywhere else in it is.
        if (req.url.startsWith('/echo?')) {
            res.writeHead(301, { location: `/clean${req.url.slice('/echo'.length)}` });
            res.end(`Redirecting to /clean${req.url.slice('/echo'.length).replace(/&/g, '&amp;')}`);
            return;
        }
        if (req.url.startsWith('/echo-plus?')) {
            res.writeHead(301, { location: `/clean${req.url.slice('/echo-plus'.length)}`, 'x-note': 'sentinel-asked' });
            res.end('');
            return;
        }
        if (req.url === '/loop') { res.writeHead(302, { location: '/loop' }); res.end(); return; }
        // (3) A guard that answers after an await, as the service-token guard does: a DELETE body sent without its
        // length used to reach the server as a second, malformed request, and its 400 replaced the guard's 401.
        if (req.method === 'DELETE') {
            const chunks = [];
            req.on('data', c => chunks.push(c));
            req.on('end', () => setImmediate(() => { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ got: Buffer.concat(chunks).toString() })); }));
            return;
        }
        res.setHeader('Content-Type', ['text/plain', 'fictional-header-value']);
        res.end('fixture');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const local = fastHttp({ base: `http://127.0.0.1:${server.address().port}` });
    try {
        const complete = await local('GET', '/complete');
        assert.equal(complete.status, 200);
        assert.deepEqual(complete.redirects, []);
        assert.deepEqual(leaks(complete, { repeated: 'fictional-header-value' }), [{ label: 'repeated', where: 'headers' }]);

        const hopped = await local('GET', '/hop');
        assert.equal(hopped.status, 200);
        assert.equal(hopped.redirects.length, 1);
        assert.deepEqual(leaks(hopped, { body: 'sentinel-hop-body', header: 'sentinel-hop-header' }), [
            { label: 'body', where: 'redirect 1 (302) body' },
            { label: 'header', where: 'redirect 1 (302) headers' },
        ], 'the redirect\'s body and its repeated raw header are scanned, not only the final reply');
        const viaHop = await observe('member: GET /hop', () => hopped);
        assert.equal(viaHop.status, 200);
        // A fixture's scrub (its own reflected words, main's #1042) applies to each hop too, and only to what it names;
        // crawl() hands it to every scan.
        const scrub = (text) => text.split('moved: sentinel-hop-body').join('moved:');
        assert.deepEqual(leaks(hopped, { body: 'sentinel-hop-body', header: 'sentinel-hop-header' }, scrub), [
            { label: 'header', where: 'redirect 1 (302) headers' },
        ], 'the scrub removes the reflected body text from the hop, not the header');
        const crawled = await crawl({}, ['/hop'], { member: null }, () => ({ body: 'sentinel-hop-body', header: 'sentinel-hop-header' }), { request: local, scrub });
        assert.deepEqual(crawled.found, ['member: GET /hop → 200 carries header in its redirect 1 (302) headers']);
        assert.equal(crawled.answered, 1);

        const echoed = await local('GET', '/echo?q=sentinel-asked&x=1');
        assert.equal(echoed.redirects.length, 1);
        assert.deepEqual(leaks(echoed, { words: 'sentinel-asked' }), [], 'the asker\'s own query, kept by the redirect');
        const plus = await local('GET', '/echo-plus?q=sentinel-asked');
        assert.deepEqual(leaks(plus, { words: 'sentinel-asked' }), [{ label: 'words', where: 'redirect 1 (301) headers' }]);

        const looping = await local('GET', '/loop');
        assert.equal(looping.status, 0, 'a redirect loop is no reply');

        const deleted = await local('DELETE', '/guarded/1', { headers: { authorization: 'Bearer not-a-token', 'content-type': 'application/json' }, raw: '{"event_id":"evt_x"}' });
        assert.equal(deleted.status, 401, 'the guard\'s own refusal, not the parser\'s 400');
        assert.deepEqual(JSON.parse(deleted.text), { got: '{"event_id":"evt_x"}' });

        const dropped = await local('GET', '/partial');
        assert.equal(dropped.status, 0);
        assert.equal(await observe('member: GET /partial', () => dropped), null);
        assert.deepEqual(counts.missed, ['member: GET /partial']);
    } finally {
        local.close();
        await new Promise(resolve => server.close(resolve));
    }
    // An empty crawl is complete by count (0 of 0), so the exact totals alone prove nothing. The partitioned fixtures
    // keep main's guards (#944, #951) that their crawl answered at all, in every worker and in the secrets merge.
    {
        const empty = await crawl({}, [], { member: null }, () => ({}), { request: async () => reply(200) });
        assertCoverage(empty, 0, 'empty fixture');
        assert.equal(empty.answered, 0, 'the count alone accepts a crawl that asked nothing');
        const fs = require('node:fs');
        const path = require('node:path');
        const source = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
        assert.match(source('security-secrets.test.js'), /\n {4}assert\.ok\(r\.answered > 0\);\n {4}assertCoverage\(r, expected, `secret GET matrix/, 'secrets: each worker\'s crawl answered');
        assert.match(source('security-secrets.test.js'), /assert\.ok\(answered > 0, 'the merged crawl answered'\);/, 'secrets: the merged crawl answered');
        assert.match(source('security-private.test.js'), /\n {4}assert\.ok\(r\.answered > 0, `\$\{r\.answered\} answers`\);\n {4}assertCoverage\(r, expected, `private GET matrix/, 'private: each worker\'s crawl answered');
    }
    console.log('security crawl coverage: complete replies counted, 5xx and unexpected replies failed, redirect hops scanned, DELETE bodies framed');
})().catch(err => { console.error(err); process.exitCode = 1; });
