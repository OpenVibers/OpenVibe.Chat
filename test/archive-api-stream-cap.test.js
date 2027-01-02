'use strict';
/**
 * The archive SSE tail's connection cap (server/archive/api.js): one connection more is refused with
 * 503 and Retry-After, and slots free only once each connection's in-flight read settles. The cap is
 * 64; here it is 6 (CHAT_ARCHIVE_STREAM_CAP), because 64 tails polling one PGlite took this file two
 * minutes and every run on a slower machine past the runner's 60 s.
 */
const CAP = 6;
process.env.CHAT_ARCHIVE_STREAM_CAP = String(CAP);
const assert = require('assert');
const { suite } = require('./helpers');
const { bootArchiveApi } = require('./archive-api-fixture');

const t = suite('archive-api-stream-cap');
let h;

t('boot', async () => {
    ({ h } = await bootArchiveApi());
});

t('the cap is 64 unless the environment names a smaller one', async () => {
    const { streamCap } = require('../server/archive/api');
    assert.deepStrictEqual([undefined, '', '0', '-1', '65', 'x', '6.5', '6'].map(streamCap), [64, 64, 64, 64, 64, 64, 64, 6]);
});

t('messages/stream: the connection after the cap is refused, and slots free only after reads settle', async () => {
    const held = [];
    // A person filter matching nobody keeps each held connection's polls cheap (empty branches).
    const qs = 'person=definitely-no-such-user-xyz';
    const connectHeld = async (i) => {
        for (let attempt = 0; attempt < 4; attempt++) {
            const ac = new AbortController();
            try {
                const r = await fetch(`${h.base}/api/v1/archive/messages/stream?${qs}`, { signal: ac.signal, headers: { 'x-forwarded-for': `streamcap-${i}` } });
                assert.strictEqual(r.status, 200, `connection ${i}`);
                held.push({ ac, reader: r.body.getReader() });
                return;
            } catch (e) {
                ac.abort();
                if (attempt === 3) throw e;
                await new Promise((resolve) => setTimeout(resolve, 300)); // transient connect failure under load: retry the same slot
            }
        }
    };
    try {
        await Promise.all(Array.from({ length: CAP }, (_, i) => connectHeld(i)));
        let refused = null;
        for (let attempt = 0; attempt < 6 && !refused; attempt++) {
            try { refused = await fetch(`${h.base}/api/v1/archive/messages/stream?${qs}`, { headers: { 'x-forwarded-for': 'streamcap-over' } }); }
            catch { await new Promise((resolve) => setTimeout(resolve, 400)); }
        }
        assert.ok(refused, 'the connection after the cap gets an answer');
        assert.strictEqual(refused.status, 503);
        assert.strictEqual(refused.headers.get('retry-after'), '15');
        assert.strictEqual((await refused.json()).error, 'Archive stream is full right now');
        for (const c of held) c.ac.abort();
        const deadline = Date.now() + 30000;
        let reopened = false;
        while (Date.now() < deadline && !reopened) {
            const r = await fetch(`${h.base}/api/v1/archive/messages/stream?${qs}`, { headers: { 'x-forwarded-for': 'streamcap-reopen' } }).catch(() => null);
            if (r && r.status === 200) { reopened = true; r.body.cancel().catch(() => {}); }
            else await new Promise((resolve) => setTimeout(resolve, 500));
        }
        assert.ok(reopened, 'slots free up after disconnects settle');
    } finally {
        for (const c of held) { c.ac.abort(); c.reader?.cancel().catch(() => {}); }
    }
});
t.run();
