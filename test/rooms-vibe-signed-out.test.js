'use strict';
/**
 * The rooms and Vibe pages open without a fault signed out (OpenVibe.Host's browser check after every release):
 *   jsonld  on /rooms: the WebPage's name is one the page shows (its title), judged by Shared's own harness rule;
 *   errors  on /vibe: the model picker's own ask, GET /api/vibe/choices, answers an anon with Auto and no saved
 *           choice instead of a 401 in every signed-out visitor's console. A signed-in person still gets their own
 *           saved choice, and a token that does not sign in is still refused.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const harness = require('openvibe-shared/browser-harness');
const { boot, suite } = require('./helpers');

const t = suite('rooms and vibe signed out');
let h, ann, aiClient, asPerson;
const page = async (path, headers = {}) => {
    const r = await fetch(`${h.base}${path}`, { headers, redirect: 'manual' });
    return { status: r.status, text: await r.text() };
};
const visibleText = (html) => html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<template[\s\S]*?<\/template>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    aiClient = require('../server/ai/client');
    asPerson = aiClient.asPerson;
    ann = h.addUser('ann', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(ann.id));
    aiClient._setCatalog(async () => ({ models: [
        { slug: 'maker/one', name: 'One', family: 'Maker', kind: 'chat' },
        { slug: 'maker/two', name: 'Two', family: 'Maker', kind: 'chat' },
    ] }));
});

t('/rooms: every JSON-LD entity is named by what the page shows (Host jsonld check)', async () => {
    const r = await page('/rooms');
    assert.strictEqual(r.status, 200);
    const blocks = [...r.text.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
    const title = (r.text.match(/<title>([^<]*)<\/title>/i) || [])[1] || '';
    const { parseErrors, entities } = harness.jsonLdEntities(blocks);
    assert.deepStrictEqual(parseErrors, []);
    const pages = entities.filter((e) => /WebPage/.test(e.type));
    assert.strictEqual(pages.length, 1, 'one WebPage');
    const nojs = { text: visibleText(r.text), title };
    const missing = entities.filter((e) => harness.visibleIn(e, nojs, '') !== 'html').map((e) => `${e.type}: ${e.value}`);
    assert.deepStrictEqual(missing, [], 'nothing the page does not show');
});

t('/vibe signed out: the picker still asks, and its ask answers an anon honestly', async () => {
    const r = await page('/vibe');
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('data-endpoint="/api/vibe/choices"'), 'the guest keeps the picker (their picks come through sign-in)');
    let asked = 0;
    aiClient.asPerson = (...a) => { asked++; return asPerson(...a); };
    const anon = await h.http('GET', '/api/vibe/choices?task=chat.reply');
    assert.strictEqual(anon.status, 200, anon.text);
    assert.deepStrictEqual(anon.body.choice, { model: 'openvibe/auto', source: 'openvibe' }, 'an anon: Auto');
    assert.strictEqual(anon.body.adult, false);
    assert.deepStrictEqual(anon.body.options.openvibe.map((o) => o.model), ['openvibe/auto', 'maker/one', 'maker/two']);
    assert.strictEqual(asked, 0, 'nobody is asked as a person for an anon');
    aiClient.asPerson = asPerson;
});

t('signed in, the saved choice stays; a token that does not sign in is still refused', async () => {
    aiClient.asPerson = (token) => ({ choices: { get: async () => (token === ann.token ? { picked: { model: 'maker/two' }, adult: true } : null) } });
    try {
        const mine = await h.http('GET', '/api/vibe/choices?task=chat.reply', { headers: { cookie: `ov_token=${ann.token}` } });
        assert.strictEqual(mine.status, 200, mine.text);
        assert.deepStrictEqual(mine.body.choice, { model: 'maker/two', source: 'openvibe' }, 'what they saved');
        assert.strictEqual(mine.body.adult, true);
        const bad = await h.http('GET', '/api/vibe/choices?task=chat.reply', { token: 'not-a-token' });
        assert.strictEqual(bad.status, 401, 'a bad token is not an anon');
        assert.strictEqual((await h.http('PUT', '/api/vibe/choices/chat.reply', { body: { model: 'maker/one', source: 'openvibe' } })).status, 401, 'saving still needs sign-in');
        assert.strictEqual((await h.http('GET', '/api/vibe/chat')).status, 401, 'the rest of /api/vibe still needs sign-in');
    } finally { aiClient.asPerson = asPerson; }
});

t('done', async () => { aiClient._setCatalog(null); await h.close(); });

t.run();
