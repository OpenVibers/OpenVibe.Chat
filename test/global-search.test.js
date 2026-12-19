'use strict';
/**
 * Search Global (12-16, the owner on Global: "the interface and style/layout for this menu needs many improvements,
 * timeline features, search, etc."): GET /api/chat/global/search?q=
 *   - anyone (signed out too) finds the chat lines that say the words, newest first, case aside;
 *   - % and _ are letters, not patterns; 2 to 80 characters, else 400; before= pages back;
 *   - announcements and deleted lines are not results;
 *   - the page: a search button in Global's header (signed in and in a frame, and on Chat's own front page) that opens the
 *     panel; a line in the feed is a tap away, an older one opens with the lines around it.
 *   node test/global-search.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, suite } = require('./helpers');

const t = suite('global search');
let h;
const add = (id, message, extra = {}) => h.db.run(
    `INSERT INTO chat_messages (id, stream_id, user_id, username, message, message_type, is_global, is_deleted, timestamp)
     OVERRIDING SYSTEM VALUE VALUES (?, NULL, NULL, ?, ?, ?, 1, ?, ?)`,
    [id, extra.username || 'someone', message, extra.type || 'chat', extra.deleted ? 1 : 0, `2026-12-16 0${id % 9}:00:00`]);

t('boot', async () => {
    h = await boot();
    await add(9101, 'who wants to play Robots tonight');
    await add(9102, 'robots are cool');
    await add(9103, 'nothing to see here');
    await add(9104, '50% off everything');
    await add(9105, '500 off nothing');
    await add(9106, 'robots robots', { deleted: true });
    await add(9107, '🔴 Robots is live', { type: 'system' });
});

t('the lines that say it, newest first, case aside, for anyone', async () => {
    const r = await h.http('GET', '/api/chat/global/search?q=ROBOTS');
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.body.messages.map((m) => m.id), [9102, 9101], 'not the deleted line, not the announcement');
    assert.ok(!('q' in r.body), 'the words are not echoed back');
});

t('% and _ are letters', async () => {
    const r = await h.http('GET', `/api/chat/global/search?q=${encodeURIComponent('50%')}`);
    assert.deepStrictEqual(r.body.messages.map((m) => m.id), [9104], '"50%" is not "50 anything"');
});

t('before= pages back; 2 to 80 characters', async () => {
    const r = await h.http('GET', '/api/chat/global/search?q=robots&before=9102');
    assert.deepStrictEqual(r.body.messages.map((m) => m.id), [9101]);
    assert.strictEqual((await h.http('GET', '/api/chat/global/search?q=r')).status, 400);
    assert.strictEqual((await h.http('GET', `/api/chat/global/search?q=${'x'.repeat(81)}`)).status, 400);
    assert.strictEqual((await h.http('GET', '/api/chat/global/search?q=robots&before=abc')).status, 400);
});

t('the page: a search button that opens the panel', async () => {
    const pages = fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'pages.js'), 'utf8');
    const root = await h.http('GET', '/', { headers: { cookie: 'ov_embed=https%3A%2F%2Fopenvibe.live' } });
    assert.match(root.text, /class="oc-icon-btn oc-find-btn" id="oc-find"/, 'the embedded Global app exposes search');
    assert.match(pages, /<button type="button" class="oc-icon-btn oc-find-btn" id="oc-find"/, 'standalone public Global still exposes search');
    const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.js'), 'utf8');
    const find = js.slice(js.indexOf('function findPanel()'), js.indexOf('function startGlobal()'));
    assert.ok(/fetch\('\/api\/chat\/global\/search\?q=' \+ encodeURIComponent\(q\)/.test(find), 'it asks the server');
    assert.ok(/box\.appendChild\(el\('mark', null/.test(find), 'the words marked');
    assert.ok(/feed\.querySelector\('\[data-id="' \+ Number\(m\.id\) \+ '"\]'\)/.test(find) && /\/api\/chat\/global\/history\?before=' \+ \(Number\(m\.id\) \+ 12\)/.test(find), 'in the feed, go there; older, the lines around it');
    assert.ok(/reads = globalReads\(\);\s*findPanel\(\);/.test(js));
});

t.run();
