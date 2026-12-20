'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const { assertCoverage, coverage, crawl, fastHttp, leaks } = require('./security-crawl');

(async () => {
    const actors = { anonymous: null, member: { token: 'fixture-browser-session' } };
    const paths = ['/complete', '/lost', '/zero', '/partial'];
    const seen = [];
    const r = await crawl({ http() { assert.fail('the injected transport must be used'); } }, paths, actors, () => ({}), {
        request: async (method, path, opts) => {
            seen.push([method, path, opts.token]);
            if (path === '/lost') throw new Error('no response');
            if (path === '/zero') return { status: 0, text: '', headers: {} };
            if (path === '/partial') return { status: 200, headers: {} };
            return { status: 404, text: '', headers: {} };
        },
    });
    const pairs = Object.values(actors).flatMap(a => paths.map(p => ['GET', p, a && a.token]));
    assert.deepEqual(seen.sort(), pairs.sort(), 'all requested paths and identities reach the injected transport');
    assert.equal(r.asked, 8);
    assert.equal(r.answered, 2, 'complete refusals count; thrown, status-zero and incomplete replies do not');
    assert.deepEqual(r.statuses, { '4xx': 2, none: 6 });
    assert.deepEqual(r.missed.slice().sort(), Object.keys(actors).flatMap(who => ['/lost', '/partial', '/zero'].map(p => `${who}: GET ${p}`)).sort());
    assert.throws(() => assertCoverage(r, pairs.length, 'read fixture'), /answered 2\/8.*anonymous: GET \/lost/);

    // The write and internal fixture loops use the same accounting, including empty 204 bodies.
    const { counts, observe } = coverage();
    for (const verb of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        const reply = await observe(`member: ${verb} /fixture`, () => ({ status: 204, text: '', headers: {} }));
        assert.equal(reply.status, 204);
    }
    assertCoverage(counts, 4, 'write fixture');
    assert.deepEqual(counts.statuses, { '2xx': 4 });
    assert.throws(() => assertCoverage(counts, 5, 'write fixture'), /asked 4\/5/);

    // Local transport: exercise a real truncated body and repeated headers, without booting Chat or reaching a service.
    const server = http.createServer((req, res) => {
        if (req.url === '/partial') {
            res.writeHead(200, { 'content-length': '8' });
            res.write('part', () => res.socket?.destroy());
            return;
        }
        res.setHeader('Content-Type', ['text/plain', 'fictional-header-value']);
        res.end('fixture');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const local = fastHttp({ base: `http://127.0.0.1:${server.address().port}` });
    try {
        const reply = await local('GET', '/complete');
        assert.equal(reply.status, 200);
        assert.deepEqual(leaks(reply, { repeated: 'fictional-header-value' }), [{ label: 'repeated', where: 'headers' }]);
        const dropped = await local('GET', '/partial');
        assert.equal(dropped.status, 0);
        assert.equal(await observe('member: GET /partial', () => dropped), null);
        assert.deepEqual(counts.missed, ['member: GET /partial']);
    } finally {
        local.close();
        await new Promise(resolve => server.close(resolve));
    }
    console.log('security crawl coverage: complete replies counted, missing/truncated replies rejected, repeated headers inspected');
})().catch(err => { console.error(err); process.exitCode = 1; });
