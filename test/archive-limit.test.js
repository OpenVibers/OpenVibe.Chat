'use strict';
/* Archive page limit is capped (plan-relay-log piece 4): ?limit=500 is refused, never
   honoured. Fails on main (any positive limit accepted). ov test test/archive-limit.test.js */
const assert = require('assert');
const { boot, suite } = require('./helpers');
const t = suite('archive-limit');
let h;
t('boot', async () => { h = await boot({ env: { CHAT_ARCHIVE_PAGES: '1' } }); });
t('limit=500 refused, limit=100 answers', async () => {
    const big = await fetch(`${h.base}/api/v1/archive/messages?limit=500`);
    assert.equal(big.status, 400, `expected 400, got ${big.status}`);
    const body = await big.json();
    assert.match(body.error || '', /at most 100/);
    const ok = await fetch(`${h.base}/api/v1/archive/messages?limit=100`);
    assert.equal(ok.status, 200);
});
