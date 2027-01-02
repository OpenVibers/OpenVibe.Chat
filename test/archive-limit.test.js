'use strict';
/* Archive page cap (plan-relay-log piece 4): public API pages are trimmed to at most 100
   rows rather than refused, because the released v1 request contracts allow limit 1–200 and
   say the server clamps. Covers /messages, /search and /people/:name, keeps /logs day pages
   on their own 200-row internal cap, and fails on main (main honours 101–200 and returns the
   whole seeded page) and on the first refused-over-100 head (which answers 400). */
const assert = require('assert');
const { boot, suite } = require('./helpers');
const t = suite('archive-limit');
const SUBJECT = 'usr_' + 'Q'.repeat(26);
const DAY = '2026-10-26';
const FIRST = 8100;
const COUNT = 105;
let h;
t('boot and seed 105 public messages for one person', async () => {
    h = await boot({ env: { CHAT_ARCHIVE_PAGES: '1' } });
    const db = require('../server/db/database');
    await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (?, ?, ?, ?)', [8401, 'capuser', 'Cap User', SUBJECT]);
    const at = (i) => new Date(Date.UTC(2026, 9, 26, 10, 0, i)).toISOString();
    for (let i = 0; i < COUNT; i++) {
        await db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [FIRST + i, null, 8401, null, 'capuser', `capword archive cap row ${i}`, 'chat', 1, 0, 0, null, SUBJECT, null, at(i), null]);
    }
});
t('messages, search and people trim 101/200/500 to 100 rows; 100 and 99 keep their size', async () => {
    const paths = (limit) => [
        `/api/v1/archive/messages?limit=${limit}`,
        `/api/v1/archive/search?q=capword&limit=${limit}`,
        `/api/v1/archive/people/capuser?limit=${limit}`,
    ];
    for (const limit of [100, 101, 200, 500]) {
        for (const path of paths(limit)) {
            const res = await fetch(`${h.base}${path}`);
            assert.equal(res.status, 200, `${path}: expected 200, got ${res.status}`);
            const body = await res.json();
            assert.equal(body.ok, true, path);
            assert.equal(body.messages.length, 100, `${path}: trimmed to 100 rows`);
            assert.ok(body.nextCursor, `${path}: the rest is reachable by cursor`);
        }
    }
    const ninetyNine = await fetch(`${h.base}${paths(99)[0]}`);
    assert.equal(ninetyNine.status, 200);
    assert.equal((await ninetyNine.json()).messages.length, 99, '99 is under the cap');
});
t('invalid limits still refuse, and /logs day pages keep their internal 200-row page', async () => {
    for (const route of ['/api/v1/archive/messages', '/api/v1/archive/search?q=capword', '/api/v1/archive/people/capuser']) {
        for (const bad of ['abc', '0', '-1', '1.5']) {
            const sep = route.includes('?') ? '&' : '?';
            const res = await fetch(`${h.base}${route}${sep}limit=${bad}`);
            assert.equal(res.status, 400, `${route} limit=${bad}`);
            const body = await res.json();
            assert.deepEqual([body.ok, body.error], [false, 'limit must be a positive integer']);
        }
    }
    const page = await fetch(`${h.base}/logs/global/${DAY}`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes(`c${FIRST + COUNT - 1}`), 'the day page renders all 105 rows under its own 200 cap');
    assert.ok(!html.includes('Later messages that day'), 'no cursor is needed for 105 rows on the day page');
});
t('"take out all" on /logs/mine keeps its own 200-row internal page under the 100 default', async () => {
    const db = require('../server/db/database');
    const LINES = 150;
    for (let i = 0; i < LINES; i++) {
        await db.logRelayMessage({ platform: 'kick', channel: '9747', username: 'CapFan', message: `capfan line ${i}`, sentAt: new Date(Date.UTC(2026, 9, 27, 10, 0, i)).toISOString() });
    }
    await db.run("INSERT INTO relay_name_claims (platform, name_key, subject_id, code_hash, expires_at, verified_at) VALUES ('kick', 'capfan', 'key:capfan', 'x', ?, ?)",
        [new Date(Date.now() + 60e3).toISOString(), new Date().toISOString()]);
    const archive = require('../server/archive/archive').createChatArchive(db);
    const sizes = [];
    const counting = { ...archive, messages: async (o) => { const page = await archive.messages(o); sizes.push(page.messages.length); return page; } };
    const out = await require('../server/archive/mine').createMine({ archive: counting }).remove('key:capfan', 'kick', 'capfan', { all: true });
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.count, LINES, 'every line of the name is taken out');
    assert.deepStrictEqual(sizes, [LINES], 'one 200-row page reads all 150 lines, not a 100-row page and a second read');
    const direct = await archive.messages({ person: 'capfan', platform: 'kick', limit: 200 });
    assert.ok(direct.messages.length <= 100, 'without its own cap a caller still gets at most 100 rows');
});
