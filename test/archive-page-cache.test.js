'use strict';
/**
 * Plan 142: the public archive pages (/logs…) revalidate like the site's other public pages. A 200 page drawn for
 * nobody says `private, no-cache`, so this browser keeps it and asks again each time: unchanged is a 304, and a removed message
 * changes the page and its ETag at once. Not-found pages, the administrators' covered words, a person's own pages
 * (/logs/mine), a signed-in reader's page and the sitemap stay no-store. (Before the archive opens, CHAT_ARCHIVE_PAGES=staff, it all stays no-store: archive-staff-look.test.js.)
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const { boot, suite } = require('./helpers');

const t = suite('archive-page-cache');
const SITE = 'https://openvibe.chat';
const DAY = '2026-10-26';
const BROWSER = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8';
const SA = 'usr_' + 'A'.repeat(26);
let h, admin, person;

// Fetch adds Cache-Control: no-cache to a request carrying a validator; a browser revalidating sends the validator alone.
function get(path, { etag = null, who = null } = {}) {
    const headers = { accept: BROWSER, ...(etag ? { 'if-none-match': etag } : {}), ...(who ? { cookie: `ov_token=${who.token}`, authorization: `Bearer ${who.token}` } : {}) };
    return new Promise((resolve, reject) => {
        http.get(h.base + path, { headers, signal: AbortSignal.timeout(10000) }, (res) => {
            let text = '';
            res.setEncoding('utf8').on('data', (chunk) => { text += chunk; });
            res.on('error', reject).on('end', () => resolve({ status: res.statusCode, cache: res.headers['cache-control'] || '', etag: res.headers.etag || '', text }));
        }).on('error', reject);
    });
}

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1' } });
    const db = require('../server/db/database');
    admin = h.addUser('cacheboss', { role: 'admin' });
    person = h.addUser('cachereader', { role: 'user' });
    await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (9101, ?, ?, ?)', ['cacheuser', 'Cache User', SA]);
    const cm = (id, text, min) => db.run(`INSERT INTO chat_messages (id, user_id, username, message, message_type, is_global, is_deleted, is_filtered, subject_id, timestamp)
        VALUES (?, 9101, 'cacheuser', ?, 'chat', 1, 0, 0, ?, ?)`, [id, text, SA, `${DAY}T10:0${min}:00.000Z`]);
    await cm(9001, 'lilac stays public', 0);
    await cm(9002, 'lilac comes down', 1);
});

t('every public page revalidates: private, no-cache with a validator, and unchanged is a 304', async () => {
    for (const path of ['/logs', `/logs/global/${DAY}`, '/logs/m/c9001', '/logs/u/cacheuser', '/logs/search?q=lilac', `/logs/global/${DAY}?tz=Europe/Berlin`]) {
        const first = await get(path);
        assert.equal(first.status, 200, path);
        assert.equal(first.cache, 'private, no-cache', `${path} is kept by this browser only and asked again each time`);
        assert.ok(first.etag, `${path} carries a validator for a browser's ordinary Accept`);
        const again = await get(path, { etag: first.etag });
        assert.deepEqual([again.status, again.text], [304, ''], `${path} unchanged answers 304`);
    }
});

t('a signed-in reader\'s page carries their account, so it is never kept, not even in their own browser', async () => {
    const guest = await get(`/logs/global/${DAY}`);
    assert.equal(guest.cache, 'private, no-cache', 'control: the guest copy revalidates');
    for (const who of [person, admin]) {
        const mine = await get(`/logs/global/${DAY}`, { who });
        assert.equal(mine.status, 200);
        assert.ok(mine.text.includes(`"username":"${who.username}"`), `${who.username}: the page holds their account`);
        assert.equal(mine.cache, 'no-store', `${who.username}: a page drawn for them is never kept`);
        assert.equal((await get(`/logs/global/${DAY}`, { who, etag: guest.etag })).status, 200, 'the guest copy is not theirs');
    }
    // A cookie the session check cannot resolve still makes the page someone's (server/web/pages.js pageCache).
    const stale = await get(`/logs/global/${DAY}`, { who: { token: 'not-a-session' } });
    assert.deepEqual([stale.status, stale.cache], [200, 'no-store']);
});

t('a removed message disappears at once: the kept copy no longer matches', async () => {
    const before = await get(`/logs/global/${DAY}`);
    const link = await get('/logs/m/c9002');
    assert.ok(before.text.includes('lilac comes down') && link.status === 200);
    await require('../server/db/database').run('UPDATE chat_messages SET is_deleted = 1 WHERE id = 9002');
    const after = await get(`/logs/global/${DAY}`, { etag: before.etag });
    assert.equal(after.status, 200, 'the old copy is not confirmed');
    assert.ok(!after.text.includes('lilac comes down') && after.text.includes('lilac stays public'));
    assert.notEqual(after.etag, before.etag);
    const gone = await get('/logs/m/c9002', { etag: link.etag });
    assert.deepEqual([gone.status, gone.cache], [404, 'no-store'], 'its permalink is a not-found page nobody keeps');
});

t('not-found pages, the covered words and the sitemap stay no-store', async () => {
    assert.deepEqual([(await get('/logs/global/2026-02-31')).status, (await get('/logs/global/2026-02-31')).cache], [404, 'no-store']);
    const words = await get('/logs/blackouts', { who: admin });
    assert.deepEqual([words.status, words.cache], [200, 'no-store'], 'the list of covered words is never kept');
    assert.equal((await get('/logs/sitemap.xml')).cache, 'no-store');
});

t('a person\'s own pages (/logs/mine) are not public pages: no-store, for a guest and when signed in', async () => {
    for (const who of [null, person]) {
        const own = await get('/logs/mine', { who });
        assert.deepEqual([own.status, own.cache], [200, 'no-store'], `${who ? 'signed in' : 'guest'}: /logs/mine is never kept`);
        const name = await get('/logs/mine/kick/somebody', { who });
        assert.deepEqual([name.status, name.cache], [200, 'no-store'], `${who ? 'signed in' : 'guest'}: a name's own page is never kept`);
    }
});
