'use strict';
/**
 * The archive SSE tail's connection cap (server/archive/api.js): the 65th connection is refused
 * with 503 and Retry-After, and slots free only once each connection's in-flight read settles.
 */
const assert = require('assert');
const { suite } = require('./helpers');
const { bootArchiveApi } = require('./archive-api-fixture');

const t = suite('archive-api-stream-cap');
let h;

t('boot', async () => {
    ({ h } = await bootArchiveApi());
});

t('messages/stream: the 64-connection cap refuses the 65th and frees slots only after reads settle', async () => {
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
        for (let base = 0; base < 64; base += 16) {
            await Promise.all(Array.from({ length: 16 }, (_, j) => connectHeld(base + j)));
        }
        let refused = null;
        for (let attempt = 0; attempt < 6 && !refused; attempt++) {
            try { refused = await fetch(`${h.base}/api/v1/archive/messages/stream?${qs}`, { headers: { 'x-forwarded-for': 'streamcap-65' } }); }
            catch { await new Promise((resolve) => setTimeout(resolve, 400)); }
        }
        assert.ok(refused, 'the 65th connection gets an answer');
        assert.strictEqual(refused.status, 503);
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
