'use strict';
/**
 * A removed day drops out of /logs/sitemap.xml at once, not after the hour-long cache
 * (plan-relay-log launch blocker). Fails without invalidateSitemap: the second read
 * still lists the day.   ov test test/archive-sitemap-removal.test.js
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('archive-sitemap-removal');
const SITE = 'https://openvibe.chat';
const SA = 'usr_' + 'A'.repeat(26);
const TODAY = new Date().toISOString().slice(0, 10);
let h;
const get = async (path) => {
    const r = await fetch(`${h.base}${path}`);
    return { status: r.status, text: await r.text() };
};

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1' } });
    const db = require('../server/db/database');
    await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (?, ?, ?, ?)', [9101, 'zedalpha', 'Zed Alpha', SA]);
    await db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [9001, null, 9101, null, 'zedalpha', 'sitemapdrop token', 'chat', 1, 0, 0, null, SA, null, `${TODAY}T09:00:00.000Z`, null]);
});

t('sitemap lists today, then drops it the moment the only message is removed', async () => {
    const before = await get('/logs/sitemap.xml');
    assert.equal(before.status, 200);
    assert.ok(before.text.includes(`/logs/global/${TODAY}`), 'today listed before removal');
    const db = require('../server/db/database');
    const removals = require('../server/archive/removal').createRemovalRequests({ database: db });
    const asked = await removals.request({ ref: 'c9001', reason: 'mine', subject: SA });
    assert.equal(asked.ok, true, JSON.stringify(asked));
    const decided = await removals.decide(asked.id, 'remove', { by: 'mod' });
    assert.equal(decided.ok, true, JSON.stringify(decided));
    const after = await get('/logs/sitemap.xml');
    assert.equal(after.status, 200);
    assert.ok(!after.text.includes(`/logs/global/${TODAY}`), 'today dropped at once after removal');
});
