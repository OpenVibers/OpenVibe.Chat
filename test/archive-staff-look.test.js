'use strict';
/**
 * The log pages before they open (CHAT_ARCHIVE_PAGES=staff): signed-in staff read them, everybody else gets the site's
 * own not-found page, and nothing public names them (no sitemap, robots line, catalogue entry or JSON API). And what a
 * linked line looks like: the line itself first, then the chat around it, one heading per day and channel.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('archive-staff-look');
let h, ref, plain, staff;
const get = async (path, who = null) => {
    const r = await fetch(`${h.base}${path}`, { redirect: 'manual', headers: { accept: 'text/html', ...(who ? { cookie: `ov_token=${who.token}`, authorization: `Bearer ${who.token}` } : {}) } });
    return { status: r.status, headers: r.headers, text: await r.text() };
};

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat', CHAT_ARCHIVE_PAGES: 'staff' } });
    const db = require('../server/db/database');
    plain = h.addUser('plainperson', { role: 'user' });
    staff = h.addUser('staffperson', { role: 'admin' });
    const say = (message, sentAt, channelName = 'Desk Stream') => db.logRelayMessage({ platform: 'kick', channel: '9747', channelName, username: '[Kick] LoudFan', message, sentAt });
    await say('the line before', '2026-12-20T23:58:00Z');
    await say('orchid <b>quoted</b> line', '2026-12-21T00:02:00Z');
    await say('the line after', '2026-12-21T00:03:00Z', 'Another Title');
    ref = `l${(await db.get("SELECT id FROM relay_log WHERE message LIKE 'orchid%'")).id}`;
});

t('staff read the pages; a visitor and an ordinary account find nothing there', async () => {
    for (const path of ['/logs', '/logs/relay/kick/2026-12-21', `/logs/m/${ref}`, '/logs/u/LoudFan?platform=kick', '/logs/search?q=orchid', '/logs/sitemap.xml']) {
        assert.strictEqual((await get(path, staff)).status, 200, `staff open ${path}`);
        for (const [who, person] of [['a visitor', null], ['an ordinary account', plain]]) {
            const r = await get(path, person);
            assert.strictEqual(r.status, 404, `${who}: ${path}`);
            assert.ok(!r.text.includes('orchid') && !r.text.includes('ov-logs'), `${who}: ${path} says nothing about it`);
        }
    }
    const index = await get('/logs', staff);
    assert.match(index.headers.get('x-robots-tag') || '', /noindex/);
    assert.match(index.headers.get('cache-control') || '', /no-store/);
});

t('nothing public names the pages while only staff can open them', async () => {
    for (const path of ['/robots.txt', '/sitemap.xml', '/llms.txt']) assert.ok(!(await get(path)).text.includes('/logs'), path);
    for (const who of [null, staff]) assert.notStrictEqual((await get('/api/v1/archive/status', who)).status, 200, 'the JSON API stays closed');
});

t('a linked line: the line first, its place and time, the chat around it, and the way to ask for its removal', async () => {
    const page = (await get(`/logs/m/${ref}?tz=America/New_York`, staff)).text;
    assert.ok(page.includes('<title>LoudFan: “orchid &lt;b&gt;quoted&lt;/b&gt; line”'), 'the title quotes the line, escaped');
    assert.ok(page.indexOf('<blockquote>orchid &lt;b&gt;quoted&lt;/b&gt; line</blockquote>') < page.indexOf('the line before'), 'the line comes before its neighbours');
    assert.ok(page.includes('December 20, 2026 at 7:02'), 'its time, in the zone asked for');
    assert.ok(page.includes('ov-logs-target" id="target"'), 'and it is marked in the list');
    assert.strictEqual((page.match(/<li class="ov-logs-day">/g) || []).length, 1, 'one day in New York, so one day heading');
    const utc = (await get(`/logs/m/${ref}`, staff)).text;
    assert.strictEqual((utc.match(/<li class="ov-logs-day">/g) || []).length, 2, 'two days in UTC, so two');
    assert.strictEqual((utc.match(/<li class="ov-logs-in">/g) || []).length, 1, "the channel's name is repeated only where it changes");
    assert.ok(utc.includes('Another Title') && utc.includes('id="request-removal"'));
});

