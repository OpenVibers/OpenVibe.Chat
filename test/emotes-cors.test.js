'use strict';
// OpenVibe's emotes on every site (Shared 4.382.0 ov-emotes.js reads GET /api/emotes/global without cookies): Codex's
// check of 12-09 found openvibe.community refused with 403 'Origin not allowed', so every site outside Chat's
// credentialed list had no emotes. The public emote reads answer any site with the non-credentialed grant; the writes
// and your own list keep the credentialed list.
//   node test/emotes-cors.test.js
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('emotes cors');
let h;

t('boot', async () => {
    h = await boot();
});

t('the global emote list answers a site outside the credentialed list, without credentials', async () => {
    // openvibe.actor is outside the test's credentialed list (as openvibe.community is in production); any site may read it.
    for (const origin of ['https://openvibe.actor', 'https://a-fan-site.example']) {
        const r = await h.http('GET', '/api/emotes/global', { headers: { origin, accept: 'application/json' } });
        assert.strictEqual(r.status, 200, `${origin}: ${r.status} ${r.text}`);
        assert.ok(Array.isArray(r.body.emotes) && r.body.emotes.some((e) => e.code === 'ovVibe'), 'the drawn set is in it');
        assert.strictEqual(r.headers.get('access-control-allow-origin'), origin);
        assert.strictEqual(r.headers.get('access-control-allow-credentials'), null, 'no credentials: the list is public');
    }
    const svg = await h.http('GET', '/api/emotes/ov/ovVibe.svg', { headers: { origin: 'https://openvibe.actor' } });
    assert.strictEqual(svg.status, 200, 'the pictures too');
});

t('writes and your own list keep the credentialed list', async () => {
    const write = await h.http('POST', '/api/emotes', { headers: { origin: 'https://openvibe.actor' }, body: { code: 'nope' } });
    assert.strictEqual(write.status, 403, `a write from outside the list is refused: ${write.status}`);
    const mine = await h.http('GET', '/api/emotes/mine', { headers: { origin: 'https://openvibe.actor' } });
    assert.strictEqual(mine.status, 403, `your own emotes are not a public read: ${mine.status}`);
});

t.run(async () => { await h.shutdown(); });
