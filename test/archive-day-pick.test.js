'use strict';
/**
 * A place's day page in the logs has one day control (server/archive/pages.js dayPick): the day as a button that opens
 * openvibe-shared's picker on the days with lines, and arrows to the nearest day before and after that has lines. The days
 * come from archive.days(), through the same public rules as the page: a day whose every line is removed, deleted, held or
 * by a person who left the log is not offered, by the arrows or by the picker's list (/logs/days/<place>).
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('archive-day-pick');
const SITE = 'https://openvibe.chat';
const ago = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const monthStart = (day, delta) => new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1 + delta, 1)).toISOString().slice(0, 10);
const dayBefore = (day) => new Date(Date.parse(`${day}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
const { daySections } = require('../server/archive/look');
const rowsOf = (sections) => sections.flatMap((x) => x.rows);
const TODAY = ago(0), A = ago(5), B = ago(4), C = ago(3);
const SA = 'usr_' + 'P'.repeat(26), SC = 'usr_' + 'Q'.repeat(26);
let h, db;
const get = async (path) => {
    const r = await fetch(`${h.base}${path}`, { redirect: 'manual' });
    return { status: r.status, text: await r.text(), type: r.headers.get('content-type') || '', cache: r.headers.get('cache-control') };
};
const json = async (path) => { const r = await get(path); assert.strictEqual(r.status, 200, `${path}: ${r.text.slice(0, 200)}`); return JSON.parse(r.text); };
const pick = (text) => (/<nav class="ov-logs-daypick"[\s\S]*?<\/nav>/.exec(text) || [''])[0];
const hrefOf = (nav, rel) => { const m = new RegExp(`href="([^"]+)" rel="${rel}"`).exec(nav); return m ? m[1] : null; };

t('boot and seed a room and Global chat, with a day that has only lines that are not public', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1' } });
    db = require('../server/db/database');
    await db.run("INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (9701, 'alicepick', 'Alice Pick', ?), (9702, 'carolpick', 'Carol Pick', ?)", [SA, SC]);
    await db.run('INSERT INTO archive_opt_outs (subject_id) VALUES (?)', [SC]);
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id) VALUES (9721, 'pick-room', 'Pick Room', 'community', 'public', 9701, NULL), (9722, 'other-room', 'Other Room', 'community', 'public', 9701, NULL)");
    const rm = (id, room, at, { user = 9701, subject = SA, deleted = 0, removed = null } = {}) => db.run(
        'INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted, archive_removed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [id, room, user, subject, `pickline ${id}`, at, deleted, removed]);
    await rm(9731, 9721, `${A}T09:00:00.000Z`);
    await rm(9732, 9721, `${B}T09:00:00.000Z`, { removed: `${B}T10:00:00.000Z` });
    await rm(9733, 9721, `${B}T09:05:00.000Z`, { deleted: 1 });
    await rm(9734, 9721, `${B}T09:10:00.000Z`, { user: 9702, subject: SC });
    await rm(9735, 9722, `${B}T09:15:00.000Z`);            // another room's public line that day
    await rm(9736, 9721, `${C}T23:59:59.000Z`);            // the last second of a UTC day is that day
    const cm = (id, at, { deleted = 0, held = null } = {}) => db.run(
        `INSERT INTO chat_messages (id, user_id, username, message, message_type, is_global, is_deleted, is_filtered, subject_id, timestamp, held)
         VALUES (?, 9701, 'alicepick', ?, 'chat', 1, ?, 0, ?, ?, ?)`, [id, `globalpick ${id}`, deleted, SA, at, held]);
    await cm(9741, `${A}T08:00:00.000Z`);
    await cm(9742, `${B}T08:00:00.000Z`, { deleted: 1, held: 'automod' });
    await cm(9743, `${C} 08:00:00`);                       // the old SQLite form of a time
});

t('the days list offers only days with public lines, newest first, and the first day', async () => {
    const room = await json('/logs/days/rooms/pick-room');
    assert.deepStrictEqual(room, { today: TODAY, first: A, last: C, from: monthStart(TODAY, -1), to: TODAY, days: [C, A] },
        'the day with only removed, deleted and opted-out lines is not offered');
    const global = await json('/logs/days/global');
    assert.deepStrictEqual(global.days, [C, A], 'Global: a day with only a held, deleted line is not offered');
    assert.deepStrictEqual((await json('/logs/days/rooms/other-room')).days, [B], 'each room has its own days');
    const r = await get('/logs/days/rooms/pick-room');
    assert.ok(r.type.includes('json') && r.cache === 'no-store', 'never kept');
    assert.strictEqual((await get('/logs/days/relay/nowhere')).status, 404, 'an unknown platform names no place');
});

t('the arrows are links to the nearest days with lines, and skip the day that has none in public', async () => {
    const c = await get(`/logs/rooms/pick-room/${C}`);
    assert.strictEqual(c.status, 200);
    const nav = pick(c.text);
    assert.ok(nav, 'one day control');
    assert.strictEqual(hrefOf(nav, 'prev'), `/logs/rooms/pick-room/${A}`, 'the day before with lines, past the day without');
    assert.strictEqual(hrefOf(nav, 'next'), null, 'no later day with lines');
    assert.ok(/<span class="ov-logs-chip ov-logs-step" aria-disabled="true"/.test(nav), 'the arrow with nowhere to go is shown greyed');
    assert.ok(nav.includes(`data-ov-days="/logs/days/rooms/pick-room"`) && nav.includes(`data-day="${C}"`), 'the button knows its place and day');
    assert.ok(/<button type="button" class="ov-logs-chip" disabled/.test(nav), 'the button waits for the picker script');
    assert.ok(c.text.includes('ov-picker.js'), "openvibe-shared's picker is on the page");
    assert.ok(!/type="date"/.test(c.text), 'no native date control');
    assert.ok(!/ov-logs-nav[^>]*>[\s\S]*?arrow-left/.test(c.text.slice(c.text.indexOf('ov-logs-nav'))), 'no previous/next day chips any more');
    assert.ok(c.text.includes(`<link rel="canonical" href="${SITE}/logs/rooms/pick-room/${C}"`), 'canonical stays');
    assert.ok(/<title>Room pick-room — /.test(c.text), 'title stays');

    const b = pick((await get(`/logs/rooms/pick-room/${B}`)).text);
    assert.deepStrictEqual([hrefOf(b, 'prev'), hrefOf(b, 'next')], [`/logs/rooms/pick-room/${A}`, `/logs/rooms/pick-room/${C}`], 'from the empty day, both sides');
    const a = pick((await get(`/logs/rooms/pick-room/${A}?tz=Europe/Berlin`)).text);
    assert.deepStrictEqual([hrefOf(a, 'prev'), hrefOf(a, 'next')], [null, `/logs/rooms/pick-room/${C}?tz=Europe%2FBerlin`], 'the zone goes along');
    const g = pick((await get(`/logs/global/${C}`)).text);
    assert.strictEqual(hrefOf(g, 'prev'), `/logs/global/${A}`, 'Global skips its deleted-only day too');
});

t('a line taken out leaves its day at once', async () => {
    await db.run('UPDATE room_messages SET archive_removed_at = ? WHERE id = 9736', [new Date().toISOString()]);
    assert.deepStrictEqual((await json('/logs/days/rooms/pick-room')).days, [A]);
    assert.strictEqual(hrefOf(pick((await get(`/logs/rooms/pick-room/${A}`)).text), 'next'), null);
});

t('a room with 1,500 days of lines: the first day, a day far back and every month can be picked', async () => {
    const OLD = 1499, FIRST = ago(OLD), GONE = ago(OLD - 9), FAR = ago(1200);
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id) VALUES (9723, 'old-room', 'Old Room', 'community', 'public', 9701, NULL)");
    await db.run(`INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted, archive_removed_at)
        SELECT 20000 + g, 9723, 9701, ?, 'oldline ' || g, to_char(?::date - g, 'YYYY-MM-DD') || 'T12:00:00.000Z', 0, NULL FROM generate_series(0, ${OLD}) AS g`, [SA, TODAY]);
    await db.run(`UPDATE room_messages SET archive_removed_at = ? WHERE id = ${20000 + OLD - 9}`, [new Date().toISOString()]);   // GONE: its one line taken out

    const now = await json('/logs/days/rooms/old-room');
    assert.deepStrictEqual([now.first, now.last, now.from, now.to], [FIRST, TODAY, monthStart(TODAY, -1), TODAY], 'the first and latest day, and the window around today');
    assert.ok(now.days.length <= 62 && now.days[0] === TODAY && !now.days.includes(FIRST), 'only the window is walked, not 1,500 days');
    const rows = rowsOf(daySections(now));
    const first = rows.find((r) => r.name === 'First day');
    assert.ok(first && first.id === FIRST && !first.disabled, 'First day can be picked though it is far outside the window');
    const month = rows.find((r) => r.id === `month:${FIRST.slice(0, 7)}`);
    assert.ok(month && !month.disabled && month.keywords.includes(FIRST), "a day typed far back finds its month, which opens the picker on it");
    assert.ok(rows.some((r) => r.id === `month:${FAR.slice(0, 7)}`), 'every month back to the first is there');

    const back = await json(`/logs/days/rooms/old-room?around=${FIRST}`);
    assert.deepStrictEqual([back.from, back.to], [monthStart(FIRST, -1), dayBefore(monthStart(FIRST, 2))], 'its month and one on each side');
    assert.strictEqual(back.days[back.days.length - 1], FIRST, 'the first day is in the window around it');
    assert.ok(back.days.includes(ago(OLD - 8)) && !back.days.includes(GONE), 'the public rules hold per day far back');
    const near = rowsOf(daySections(back));
    assert.deepStrictEqual([near.find((r) => r.id === FIRST && r.name !== 'First day').disabled, near.find((r) => r.id === GONE).disabled], [false, true]);
    assert.ok(!near.some((r) => r.id === `month:${FIRST.slice(0, 7)}`) && near.some((r) => r.id === `month:${TODAY.slice(0, 7)}`), 'the shown months are listed by day, the others by month');

    const far = await json(`/logs/days/rooms/old-room?around=${FAR}`);
    assert.ok(far.days.includes(FAR) && far.from <= FAR && FAR <= far.to, 'a day reached by the arrows or typed in the address has its window');
    assert.strictEqual((await json('/logs/days/rooms/old-room?around=2000-01-01')).from, monthStart(FIRST, -1), 'a day before the first is the first');
    assert.strictEqual((await json('/logs/days/rooms/old-room?around=nonsense')).to, TODAY, 'not a day: today');

    const a = pick((await get(`/logs/rooms/old-room/${FIRST}`)).text);
    assert.deepStrictEqual([hrefOf(a, 'prev'), hrefOf(a, 'next')], [null, `/logs/rooms/old-room/${ago(OLD - 1)}`], 'the first day page');
    const g = pick((await get(`/logs/rooms/old-room/${ago(OLD - 8)}`)).text);
    assert.deepStrictEqual([hrefOf(g, 'prev'), hrefOf(g, 'next')], [`/logs/rooms/old-room/${ago(OLD - 7)}`, `/logs/rooms/old-room/${ago(OLD - 10)}`], 'the arrow skips the day taken out');
});

t.run(async () => { if (h) await h.close(); });
