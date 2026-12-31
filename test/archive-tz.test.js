'use strict';
/**
 * Archive pages timezone propagation (server/archive/pages.js, ?tz=): every navigation surface —
 * day prev/next and cursor paging, index day links and forms, the person redirect and older-page
 * nav, search chips/more/form, author and relay-channel links, permalinks and the removal
 * round-trip — keeps the reader's zone, and the permalink subline names the active zone instead
 * of always claiming UTC. Lives beside (not inside) archive-pages.test.js, which #943 owns.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('archive-tz');
const SITE = 'https://openvibe.chat';
const SA = 'usr_' + 'A'.repeat(26);
const DAY = '2026-10-26';
const TZ = 'Asia/Tokyo';
const ENC = encodeURIComponent(TZ);
let h;
const get = async (path, init = {}) => {
    const r = await fetch(`${h.base}${path}`, { redirect: 'manual', ...init });
    return { status: r.status, text: await r.text(), location: r.headers.get('location') || '' };
};

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1' } });
    const db = require('../server/db/database');
    await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (?, ?, ?, ?)', [9101, 'zedalpha', 'Zed Alpha', SA]);
    const cm = (row) => db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, row);
    // 06:00 UTC is 15:00 in Asia/Tokyo — the reviewer’s 06:00 -> 10:00 style check, in this zone.
    await cm([9001, null, 9101, null, 'zedalpha', 'tzfixture morning line', 'chat', 1, 0, 0, null, SA, null, `${DAY}T06:00:00.000Z`, null]);
    await cm([9002, null, 9101, null, 'zedalpha', 'tzfixture second line', 'chat', 1, 0, 0, null, SA, null, `${DAY}T06:05:00.000Z`, null]);
    await cm([9004, null, 9101, null, 'zedalpha', 'tzfixture day before', 'chat', 1, 0, 0, null, SA, null, '2026-10-25T06:00:00.000Z', null]);
    const today = new Date().toISOString().slice(0, 10);
    await cm([9003, null, 9101, null, 'zedalpha', 'tzfixture today line', 'chat', 1, 0, 0, null, SA, null, `${today}T06:00:00.000Z`, null]);
});

t('day page: clocks convert and every nav href keeps ?tz=', async () => {
    const r = await get(`/logs/global/${DAY}?tz=${ENC}`);
    assert.strictEqual(r.status, 200, r.text.slice(0, 200));
    assert.match(r.text, />15:00</, '06:00 UTC renders 15:00 in Asia/Tokyo');
    assert.match(r.text, /Times are Asia\/Tokyo/, 'subline names the active zone');
    assert.ok(r.text.includes(`href="/logs/global/2026-10-25?tz=${ENC}"`), 'prev-day link keeps tz');
    // The arrows go to the nearest days with lines: here the day before, and today.
    assert.ok(r.text.includes(`href="/logs/global/${new Date().toISOString().slice(0, 10)}?tz=${ENC}"`), 'next-day link keeps tz');
    assert.ok(r.text.includes(`/logs/m/c9001?tz=${ENC}`), 'permalink keeps tz');
    assert.ok(r.text.includes(`/logs/m/c9001?tz=${ENC}#request-removal`), 'removal link keeps tz');
    assert.ok(r.text.includes(`/logs/u/${SA}?tz=${ENC}`), 'author link keeps tz');
    const plain = await get(`/logs/global/${DAY}`);
    assert.match(plain.text, />06:00</, 'no tz keeps the UTC clock');
    assert.ok(!plain.text.includes('tz='), 'no tz parameter appears anywhere');
});

t('index: day links and both forms keep ?tz=', async () => {
    const r = await get(`/logs?tz=${ENC}`);
    assert.strictEqual(r.status, 200);
    const today = new Date().toISOString().slice(0, 10);
    assert.ok(r.text.includes(`href="/logs/global/${today}?tz=${ENC}"`), 'global day link keeps tz');
    assert.ok(r.text.includes(`<input type="hidden" name="tz" value="${TZ}">`), 'forms carry tz forward');
});

t('person redirect and page keep ?tz=', async () => {
    const r = await get(`/logs/u?name=Zed%20Alpha&tz=${ENC}`);
    assert.strictEqual(r.status, 302, r.text.slice(0, 120));
    assert.ok(r.location.includes(`tz=${ENC}`), `redirect keeps tz: ${r.location}`);
    const page = await get(`/logs/u/${SA}?tz=${ENC}`);
    assert.strictEqual(page.status, 200);
    assert.match(page.text, />15:00</, 'person page clocks convert');
    assert.ok(page.text.includes(`/logs/m/c9002?tz=${ENC}`), 'person page permalinks keep tz');
});

t('search: chips, more-results and form keep ?tz=', async () => {
    const r = await get(`/logs/search?q=tzfixture&tz=${ENC}`);
    assert.strictEqual(r.status, 200);
    assert.match(r.text, />15:00</, 'search clocks convert');
    assert.ok(r.text.includes(`tz=${ENC}`), 'chips keep tz');
    assert.ok(r.text.includes(`<input type="hidden" name="tz" value="${TZ}">`), 'search form keeps tz');
    assert.ok(r.text.includes(`/logs/m/c9001?tz=${ENC}`), 'result permalinks keep tz');
});

t('permalink: subline labels the active zone; removal round-trip keeps ?tz=', async () => {
    const r = await get(`/logs/m/c9001?tz=${ENC}`);
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('>15:00</time>') && r.text.includes('Times are Asia/Tokyo.'), 'the clocks are converted and the page names the zone');
    assert.match(r.text, /at 3:00.PM<\/time>/, 'the line itself says when in that zone');
    assert.ok(!r.text.includes('Times are UTC.') && !/PM UTC<\/time>/.test(r.text), 'nothing claims UTC while clocks are converted');
    assert.ok(r.text.includes(`<input type="hidden" name="tz" value="${TZ}">`), 'removal form carries tz');
    const posted = await fetch(`${h.base}/logs/m/c9001/request-removal`, {
        redirect: 'manual', method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `reason=mine&note=&tz=${ENC}`,
    });
    assert.strictEqual(posted.status, 303);
    assert.ok((posted.headers.get('location') || '').includes(`tz=${ENC}`), `removal redirect keeps tz: ${posted.headers.get('location')}`);
    const utc = await get('/logs/m/c9001');
    assert.ok(utc.text.includes('Times are UTC.') && /[AP]M UTC<\/time>/.test(utc.text), 'without tz the page says UTC');
});
