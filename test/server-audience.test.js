'use strict';
/**
 * Server owners' audience (views plan step 5, 12-16), three cohorts that each say their own window: OpenVibe.Media's
 * real people with Chat's all-time chatters ("All time: N opened, M chatted"), the signed-in accounts Chat's own
 * room_audience_opens kept for the last 7 days ("Last 7 days, signed in: N opened, M chatted, K only read"), and the
 * guest visitor-days of those days ("Last 7 days, guests: N visitor-days": a guest key rotates daily, so one guest on
 * five days is five visitor-days, never five people). Each metric keeps its own 5-person floor: a sub-five count is
 * suppressed even when another reaches 5, and only-read is not derived from a sub-five or unknown overlap. When
 * nothing can be shown it says "All time: Fewer than 5 people" (Report's floor); when Media's opens are below the
 * chatters (people chatting through a relay never open the page) it says "All time: M chatted" alone, never a negative
 * "only read". Only the server owner sees it; moderators/admins and other roles never ask Media.
 */
const assert = require('assert');
const http = require('http');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('server-audience');
let h, ann, bob, stranger, media, mediaBase;
const asked = [];
const serverPeople = {};
const roomPeople = {};

const getPage = async (urlPath, u) => {
    const r = await fetch(`${h.base}${urlPath}`, { headers: u ? { cookie: `ov_token=${u.token}` } : {}, redirect: 'manual' });
    const text = await r.text();
    let page = null;
    const m = /window\.__OV_PAGE = (\{.*?\});\n/.exec(text);
    if (m) { try { page = JSON.parse(m[1].replace(/\\u003c/g, '<')).chat; } catch { /* not JSON */ } }
    return { status: r.status, text, location: r.headers.get('location'), page };
};

t('boot and seed a server with rooms, chatters and a Media stub', async () => {
    h = await boot();
    ann = h.addUser('saowner', { subject: ids.newId('user') });
    bob = h.addUser('samod', { subject: ids.newId('user') });
    stranger = h.addUser('sastranger', { subject: ids.newId('user') });
    for (const u of [ann, bob, stranger]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
    media = http.createServer((req, res) => {
        asked.push({ url: req.url, auth: req.headers.authorization || '' });
        const url = new URL(req.url, 'http://media.test');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        const kind = url.searchParams.get('kind');
        if (kind === 'room') {
            const counts = {};
            for (const id of String(url.searchParams.get('ids') || '').split(',').filter(Boolean)) {
                counts[`chat:room:${id}`] = { views: 10, real: { people: roomPeople[id] || 0 } };
            }
            res.end(JSON.stringify({ counts }));
            return;
        }
        const slug = url.searchParams.get('id');
        res.end(JSON.stringify({ ref: { service: 'chat', kind: 'server', id: slug }, counts: { views: 100, real: { people: serverPeople[slug] || 0 } } }));
    });
    await new Promise((r) => media.listen(0, '127.0.0.1', r));
    mediaBase = `http://127.0.0.1:${media.address().port}`;
    require('../server/config').media.baseUrl = mediaBase;
});

t('summaries: counts, the 5-person floor, and chatters exceeding opens', async () => {
    const { summarizeAudience, FLOOR } = require('../server/web/server-audience');
    assert.deepStrictEqual(summarizeAudience(12, 5, 5), { opened: 12, chatted: 5, onlyRead: 7, hidden: false, line: 'All time: 12 opened, 5 chatted, 7 only read' });
    assert.deepStrictEqual(summarizeAudience(12, 7, 5), { opened: 12, chatted: 7, onlyRead: 7, hidden: false, line: 'All time: 12 opened, 7 chatted, 7 only read' }, 'only read uses the real overlap, never opened minus chatters');
    assert.deepStrictEqual(summarizeAudience(12, 5, 2), { opened: 12, chatted: 5, onlyRead: null, hidden: false, line: 'All time: 12 opened, 5 chatted' }, 'a sub-five overlap is hidden; only read is not derived from it');
    assert.deepStrictEqual(summarizeAudience(12, 5), { opened: 12, chatted: 5, onlyRead: null, hidden: false, line: 'All time: 12 opened, 5 chatted' }, 'an unknown overlap never invents an only-read count');
    assert.deepStrictEqual(summarizeAudience(12, 5, 0), { opened: 12, chatted: 5, onlyRead: null, hidden: false, line: 'All time: 12 opened, 5 chatted' }, 'a zero overlap is also below the floor');
    assert.deepStrictEqual(summarizeAudience(9, 5, 5), { opened: 9, chatted: 5, onlyRead: null, hidden: false, line: 'All time: 9 opened, 5 chatted' }, 'a sub-five only-read cohort is suppressed even when opened and chatted reach 5');
    assert.deepStrictEqual(summarizeAudience(4, 2), { opened: null, chatted: null, onlyRead: null, hidden: true, line: 'All time: Fewer than 5 people' });
    assert.strictEqual(summarizeAudience(0, 0).line, 'All time: Fewer than 5 people');
    const relay = summarizeAudience(3, 6);
    assert.deepStrictEqual(relay, { opened: null, chatted: 6, onlyRead: null, hidden: false, line: 'All time: 6 chatted' }, 'when Media opens are below chatters, say M chatted alone');
    assert.ok(!/only read/.test(relay.line) && !/-/.test(relay.line), 'never a negative only-read');
    assert.strictEqual(summarizeAudience(6, 6, 6).line, 'All time: 6 opened, 6 chatted', 'a zero only-read cohort is below the floor too');
    assert.strictEqual(summarizeAudience(null, 8).line, 'All time: 8 chatted');
    assert.ok(!JSON.stringify(summarizeAudience(4, 2)).includes('4'), 'raw sub-five counts are never included while the cohort is suppressed');

    // Boundary cases around the 5-person floor: each metric is suppressed independently.
    for (const [o, c, overlap] of [[5, 1, 0], [5, 4, 4], [5, 1, 1]]) {
        const got = summarizeAudience(o, c, overlap);
        assert.deepStrictEqual(got, { opened: 5, chatted: null, onlyRead: null, hidden: false, line: 'All time: 5 opened' }, `opened ${o}, chatted ${c}, overlap ${overlap}: sub-five chatted suppressed`);
    }
    for (const [o, c, overlap] of [[4, 5, 0], [4, 5, 4]]) {
        const got = summarizeAudience(o, c, overlap);
        assert.deepStrictEqual(got, { opened: null, chatted: 5, onlyRead: null, hidden: false, line: 'All time: 5 chatted' }, `opened ${o}, chatted ${c}, overlap ${overlap}: sub-five opened suppressed`);
    }
    assert.deepStrictEqual(summarizeAudience(5, 5, 5), { opened: 5, chatted: 5, onlyRead: null, hidden: false, line: 'All time: 5 opened, 5 chatted' }, 'at the floor both broad cohorts show; zero only-read stays hidden');
    assert.deepStrictEqual(summarizeAudience(5, 5, 4), { opened: 5, chatted: 5, onlyRead: null, hidden: false, line: 'All time: 5 opened, 5 chatted' }, 'sub-five overlap hides only-read at the floor');
    for (const got of [summarizeAudience(5, 1, 0), summarizeAudience(5, 4, 4), summarizeAudience(4, 5, 0), summarizeAudience(5, 5, 5), summarizeAudience(9, 5, 5), summarizeAudience(12, 5, 2)]) {
        for (const v of [got.opened, got.chatted, got.onlyRead]) assert.ok(v == null || v >= FLOOR, `no returned metric is below ${FLOOR}: ${JSON.stringify(got)}`);
        assert.ok(!/\b[0-4]\b/.test(got.line), `the line never shows a sub-five count: ${got.line}`);
    }
});

t('owner sees N opened, M chatted, K only read per room and whole server; distinct and deduped', async () => {
    const make = async (name) => {
        const r = await h.http('POST', '/api/chat/servers', { token: ann.token, body: { name } });
        assert.strictEqual(r.status, 201, r.text);
        const server = r.body.server;
        const rooms = await h.db.all("SELECT r.id, r.slug, r.channel_slug, r.name, r.kind FROM rooms r JOIN chat_servers s ON s.id = r.server_id WHERE s.slug = ? ORDER BY r.id", [server.slug]);
        return { server, rooms, general: rooms.find((x) => x.channel_slug === 'general') };
    };
    const counts = await make('Counts Test');
    const floor = await make('Floor Test');
    const relay = await make('Relay Test');

    // counts-test: 5 distinct people post in #general; person 1 also posts in Lounge; deleted and AI lines do not count.
    const subj = Array.from({ length: 6 }, () => ids.newId('user'));
    const say = (roomId, userId, subject, message, extra = {}) => h.db.run(
        `INSERT INTO room_messages (room_id, user_id, subject_id, message, is_deleted, ai_member_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ov_now())`, [roomId, userId, subject, message, extra.deleted ? 1 : 0, extra.ai || null]);
    for (let i = 0; i < 5; i++) await say(counts.general.id, 3001 + i, subj[i], `line ${i}`);
    await say(counts.general.id, 3001, subj[0], 'another line');
    await say(counts.general.id, 3006, subj[5], 'deleted line', { deleted: true });
    await say(counts.general.id, 0, null, 'AI line', { ai: 42 });
    const lounge = counts.rooms.find((x) => x.channel_slug !== 'general');
    await say(lounge.id, 3001, subj[0], 'voice room line');
    roomPeople[counts.general.id] = 7;
    roomPeople[lounge.id] = 6;
    serverPeople['counts-test'] = 12;
    roomPeople[floor.general.id] = 4;
    serverPeople['floor-test'] = 4;
    for (let i = 0; i < 6; i++) await say(relay.general.id, 4001 + i, ids.newId('user'), `relay line ${i}`);
    roomPeople[relay.general.id] = 2;
    serverPeople['relay-test'] = 2;
    // Chat's own opener rollup: 12 distinct people across counts-test, 5 of whom also chatted (exact overlap).
    const today = new Date().toISOString().slice(0, 10);
    const open = async (roomId, persons) => { for (const person of persons) await h.db.run('INSERT INTO room_audience_opens (room_key, day, person) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [String(roomId), today, person]); };
    const openPersons = [
        ...subj.slice(0, 5).map((x) => `u:${x}`),
        'u:extra-1', 'u:extra-2', 'u:extra-3', 'u:extra-4', 'u:extra-5', 'u:extra-6', 'u:extra-7',
    ];
    await open(counts.general.id, [...openPersons.slice(0, 7)]);
    await open(lounge.id, [`u:${subj[0]}`, ...openPersons.slice(7)]);

    asked.length = 0;
    const page = await getPage('/s/counts-test/settings', ann);
    assert.strictEqual(page.status, 200);
    assert.ok(page.text.includes('id="oc-audience"') && page.text.includes('>Audience</h2>'), 'the owner sees the audience section');
    assert.ok(page.text.includes('All time: 12 opened, 5 chatted; Last 7 days, signed in: 12 opened, 5 chatted, 7 only read'), 'whole server: Media\'s all-time people, then Chat\'s own signed-in openers of the last 7 days with only read');
    assert.ok(page.text.includes('All time: 7 opened, 5 chatted; Last 7 days, signed in: 7 opened, 5 chatted'), 'per room: general, sub-five only-read suppressed');
    assert.ok(page.text.includes('All time: 6 opened; Last 7 days, signed in: 6 opened'), 'per room: the other channel, sub-five chatted and only-read suppressed');
    assert.ok(!page.text.includes('1 chatted') && !page.text.includes('2 only read'), 'sub-five room metrics are not shown');
    assert.deepStrictEqual(page.page.views.audience.server, {
        opened: 12, chatted: 5, onlyRead: null, recent: { days: 7, opened: 12, chatted: 5, onlyRead: 7, guestVisitorDays: null }, hidden: false,
        line: 'All time: 12 opened, 5 chatted; Last 7 days, signed in: 12 opened, 5 chatted, 7 only read',
    });
    const general = page.page.views.audience.rooms.find((r) => r.id === counts.general.id);
    assert.deepStrictEqual(general, {
        id: counts.general.id, slug: counts.general.slug, channel: 'general', name: 'general', kind: 'community', opened: 7, chatted: 5, onlyRead: null,
        recent: { days: 7, opened: 7, chatted: 5, onlyRead: null, guestVisitorDays: null }, hidden: false, line: 'All time: 7 opened, 5 chatted; Last 7 days, signed in: 7 opened, 5 chatted',
    });
    const other = page.page.views.audience.rooms.find((r) => r.id === lounge.id);
    assert.strictEqual(other.opened, 6);
    assert.strictEqual(other.chatted, null);
    assert.strictEqual(other.onlyRead, null);
    assert.strictEqual(other.line, 'All time: 6 opened; Last 7 days, signed in: 6 opened');
    assert.strictEqual(page.page.views.audience.server.chatted, 5, 'the person in two rooms counts once for the server');
    const serverCall = asked.find((x) => x.url.includes('kind=server'));
    const roomCall = asked.find((x) => x.url.includes('kind=room'));
    assert.ok(serverCall && roomCall && asked.length === 2, 'two Media calls, both with the owner token');
    assert.match(serverCall.auth, /^Bearer \S+$/);
    assert.notStrictEqual(serverCall.auth, `Bearer ${ann.token}`, 'ownership is derived server-side; the browser token is not sent to Media');
    assert.match(roomCall.auth, /^Bearer \S+$/);
    assert.notStrictEqual(roomCall.auth, `Bearer ${ann.token}`);
});

t('floor and relay honesty on the owner page', async () => {
    const floor = await getPage('/s/floor-test/settings', ann);
    assert.strictEqual(floor.status, 200);
    assert.ok(floor.text.includes('All time: Fewer than 5 people'), 'below 5 people shows the floor');
    assert.ok(!/\b4 opened\b/.test(floor.text), 'the exact small counts are not shown');
    assert.strictEqual(floor.page.views.audience.server.hidden, true);
    assert.strictEqual(floor.page.views.server, null, 'Media\'s raw server answer is not in the page while the cohort is suppressed');
    assert.ok(!floor.text.includes('"people":4'), 'the raw sub-five people count is nowhere in the page');

    const relay = await getPage('/s/relay-test/settings', ann);
    assert.strictEqual(relay.status, 200);
    assert.ok(relay.text.includes('All time: 6 chatted'), 'chatters exceed Media opens: say M chatted alone');
    assert.ok(!relay.text.includes('only read'), 'no only-read line when opens are below chatters');
    assert.strictEqual(relay.page.views.audience.server.line, 'All time: 6 chatted');
    assert.strictEqual(relay.page.views.audience.server.onlyRead, null);
});

t('Media\'s all-time opens above Chat\'s own: only-read is never Media\'s people minus Chat\'s local overlap', async () => {
    // Media keeps every real person who ever opened (20); Chat's own rollup has the last 8 days with guests (8 people,
    // 5 of whom posted). 20 - 5 would mix the two cohorts into an inflated "15 only read".
    // Its own owner (bob): the server-create limit is per person and ann's earlier servers used it up.
    const r = await h.http('POST', '/api/chat/servers', { token: bob.token, body: { name: 'Cohort Test' } });
    assert.strictEqual(r.status, 201, r.text);
    const general = await h.db.get("SELECT r.id FROM rooms r JOIN chat_servers s ON s.id = r.server_id WHERE s.slug = 'cohort-test' AND r.channel_slug = 'general'");
    const today = new Date().toISOString().slice(0, 10);
    const people = Array.from({ length: 8 }, () => ids.newId('user'));
    for (const [i, subject] of people.entries()) {
        await h.db.run('INSERT INTO room_audience_opens (room_key, day, person) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [String(general.id), today, `u:${subject}`]);
        if (i < 5) await h.db.run('INSERT INTO room_messages (room_id, user_id, subject_id, message, is_deleted, created_at) VALUES (?, ?, ?, ?, 0, ov_now())', [general.id, 5001 + i, subject, `cohort ${i}`]);
    }
    serverPeople['cohort-test'] = 20;
    roomPeople[general.id] = 20;
    const page = await getPage('/s/cohort-test/settings', bob);
    assert.strictEqual(page.status, 200);
    assert.deepStrictEqual(page.page.views.audience.server, {
        opened: 20, chatted: 5, onlyRead: null, recent: { days: 7, opened: 8, chatted: 5, onlyRead: null, guestVisitorDays: null }, hidden: false,
        line: 'All time: 20 opened, 5 chatted; Last 7 days, signed in: 8 opened, 5 chatted',
    }, 'whole server: Media\'s all-time 20 never minus Chat\'s 5 of the last 7 days');
    const room = page.page.views.audience.rooms.find((x) => x.id === general.id);
    assert.strictEqual(room.line, 'All time: 20 opened, 5 chatted; Last 7 days, signed in: 8 opened, 5 chatted', 'per room: the same');
    assert.ok(!page.text.includes('15 only read'), 'the inflated only-read is nowhere in the page');

    // Chat's own signed-in openers of the last 7 days and the posters among them are one cohort, so only-read stays there.
    serverPeople['cohort-test'] = 3;
    roomPeople[general.id] = 3;
    for (let i = 0; i < 6; i++) await h.db.run('INSERT INTO room_audience_opens (room_key, day, person) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [String(general.id), today, `u:cohort-extra-${i}`]);
    const local = await getPage('/s/cohort-test/settings', bob);
    assert.strictEqual(local.page.views.audience.server.line, 'All time: 5 chatted; Last 7 days, signed in: 14 opened, 5 chatted, 9 only read', 'Chat\'s own 14 openers minus its own 5 who posted; Media\'s 3 is below the floor');
});

t('a shown line from Chat\'s own opens never carries Media\'s raw sub-five server answer', async () => {
    // Its own owner (each caller may create 5 servers a minute; ann has made hers).
    const created = await h.http('POST', '/api/chat/servers', { token: stranger.token, body: { name: 'Mixed Floor' } });
    assert.strictEqual(created.status, 201, created.text);
    const slug = created.body.server.slug;
    const general = await h.db.get("SELECT r.id FROM rooms r JOIN chat_servers s ON s.id = r.server_id WHERE s.slug = ? AND r.channel_slug = 'general'", [slug]);
    const today = new Date().toISOString().slice(0, 10);
    for (let i = 0; i < 7; i++) await h.db.run('INSERT INTO room_audience_opens (room_key, day, person) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [String(general.id), today, `u:mixed-${i}`]);
    serverPeople[slug] = 3;   // Media saw 3 of them (below the floor); Chat recorded 7
    const page = await getPage(`/s/${slug}/settings`, stranger);
    assert.strictEqual(page.status, 200);
    assert.strictEqual(page.page.views.audience.server.line, 'Last 7 days, signed in: 7 opened', 'the line shows Chat\'s own 7 openers, with their window');
    assert.strictEqual(page.page.views.server, null, 'Media\'s raw answer with its sub-five people is left out');
    assert.ok(!page.text.includes('"people":3'), 'the raw sub-five people count is nowhere in the page');
    serverPeople[slug] = 8;
    const shown = await getPage(`/s/${slug}/settings`, stranger);
    assert.strictEqual(shown.page.views.server.counts.real.people, 8, 'at or above the floor the owner still gets Media\'s answer');
});

t('large all-time history is counted with bounded SQL aggregate rows', async () => {
    const db = require('../server/db/database');
    const { audienceForServer } = require('../server/web/server-audience');
    const created = await h.http('POST', '/api/chat/servers', { token: ann.token, body: { name: 'Large History' } });
    assert.strictEqual(created.status, 201, created.text);
    const rooms = await h.db.all("SELECT r.id, r.slug, r.channel_slug, r.name, r.kind FROM rooms r JOIN chat_servers s ON s.id = r.server_id WHERE s.slug = ? ORDER BY r.id", [created.body.server.slug]);
    const general = rooms.find((x) => x.channel_slug === 'general');
    const other = rooms.find((x) => x.id !== general.id);
    const today = new Date().toISOString().slice(0, 10);
    await h.db.run(`INSERT INTO room_audience_opens (room_key, day, person)
        SELECT CAST(? AS text), ?, 'u:bulk-' || g FROM generate_series(1, 2000) AS g ON CONFLICT DO NOTHING`, [String(general.id), today]);
    await h.db.run(`INSERT INTO room_audience_opens (room_key, day, person)
        SELECT CAST(? AS text), ?, 'u:bulk-' || g FROM generate_series(1, 300) AS g ON CONFLICT DO NOTHING`, [String(other.id), today]);
    await h.db.run(`INSERT INTO room_messages (room_id, user_id, subject_id, message, is_deleted, ai_member_id)
        SELECT CAST(? AS bigint), 5000 + g, 'bulk-' || g, 'bulk line ' || g, 0, NULL FROM generate_series(1, 1200) AS g`, [general.id]);
    await h.db.run(`INSERT INTO room_messages (room_id, user_id, subject_id, message, is_deleted, ai_member_id)
        SELECT CAST(? AS bigint), 5000 + g, 'bulk-' || g, 'bulk line ' || g, 0, NULL FROM generate_series(1, 100) AS g`, [other.id]);

    const seen = [];
    const originalAll = db.all;
    db.all = async (sql, params) => {
        const rows = await originalAll.call(db, sql, params);
        seen.push({ sql, rows: Array.isArray(rows) ? rows.length : 0 });
        return rows;
    };
    let got;
    try {
        got = await audienceForServer(rooms, {
            serverViews: { counts: { real: { people: 0 } } },
            roomViews: Object.fromEntries(rooms.map((x) => [String(x.id), { counts: { real: { people: 0 } } }])),
        });
    } finally { db.all = originalAll; }
    assert.ok(seen.length >= 1, 'audience queries ran');
    assert.ok(seen.every((x) => x.rows <= rooms.length + 1), `aggregate queries return bounded rows, never the 2000 people: ${seen.map((x) => x.rows).join(',')}`);
    assert.ok(seen.every((x) => /\bCOUNT\s*\(/i.test(x.sql)), 'counts are aggregated in SQL');
    assert.deepStrictEqual(got.server, {
        opened: null, chatted: 1200, onlyRead: null, recent: { days: 7, opened: 2000, chatted: 1200, onlyRead: 800, guestVisitorDays: null }, hidden: false,
        line: 'All time: 1200 chatted; Last 7 days, signed in: 2000 opened, 1200 chatted, 800 only read',
    });
    const g = got.rooms.find((x) => x.id === general.id);
    assert.strictEqual(g.line, 'All time: 1200 chatted; Last 7 days, signed in: 2000 opened, 1200 chatted, 800 only read');
    const o = got.rooms.find((x) => x.id === other.id);
    assert.deepStrictEqual(o, {
        id: other.id, slug: other.slug, channel: other.channel_slug || null, name: other.name, kind: other.kind, opened: null, chatted: 100, onlyRead: null,
        recent: { days: 7, opened: 300, chatted: 100, onlyRead: 200, guestVisitorDays: null }, hidden: false,
        line: 'All time: 100 chatted; Last 7 days, signed in: 300 opened, 100 chatted, 200 only read',
    });
});

t('server-wide overlap counts a person who opened one room and chatted in another', async () => {
    const created = await h.http('POST', '/api/chat/servers', { token: ann.token, body: { name: 'Cross Room' } });
    assert.strictEqual(created.status, 201, created.text);
    const slug = created.body.server.slug;
    const rooms = await h.db.all("SELECT r.id, r.channel_slug FROM rooms r JOIN chat_servers s ON s.id = r.server_id WHERE s.slug = ? ORDER BY r.id", [slug]);
    const general = rooms.find((x) => x.channel_slug === 'general');
    const other = rooms.find((x) => x.id !== general.id);
    const today = new Date().toISOString().slice(0, 10);
    await h.db.run(`INSERT INTO room_audience_opens (room_key, day, person)
        SELECT CAST(? AS text), ?, 'u:cross-' || g FROM generate_series(1, 10) AS g ON CONFLICT DO NOTHING`, [String(general.id), today]);
    await h.db.run(`INSERT INTO room_messages (room_id, user_id, subject_id, message, is_deleted, ai_member_id)
        SELECT CAST(? AS bigint), 7000 + g, 'cross-' || g, 'cross room line ' || g, 0, NULL FROM generate_series(1, 10) AS g`, [other.id]);
    const page = await getPage(`/s/${slug}/settings`, ann);
    assert.strictEqual(page.status, 200);
    assert.deepStrictEqual(page.page.views.audience.server, {
        opened: null, chatted: 10, onlyRead: null, recent: { days: 7, opened: 10, chatted: 10, onlyRead: null, guestVisitorDays: null }, hidden: false,
        line: 'All time: 10 chatted; Last 7 days, signed in: 10 opened, 10 chatted',
    }, 'people who opened room A and chatted in room B count as the server-wide overlap (no inflated only-read)');
    const generalView = page.page.views.audience.rooms.find((r) => r.id === general.id);
    assert.strictEqual(generalView.line, 'Last 7 days, signed in: 10 opened', 'per-room overlap still joins the same room');
    const otherView = page.page.views.audience.rooms.find((r) => r.id === other.id);
    assert.strictEqual(otherView.line, 'All time: 10 chatted', 'the room where they chatted has no local openers');
});

t('the 7-day "chatted" is a post in those days: a reader whose last line is a year old only read', async () => {
    const dee = h.addUser('saoldlines', { subject: ids.newId('user') });   // ann has made her five servers this minute
    await h.ctx.upsertUser(h.live.users.get(dee.id));
    h.netModules.subjects.add(dee.subject_id);
    const created = await h.http('POST', '/api/chat/servers', { token: dee.token, body: { name: 'Old Lines' } });
    assert.strictEqual(created.status, 201, created.text);
    const slug = created.body.server.slug;
    const general = await h.db.get("SELECT r.id FROM rooms r JOIN chat_servers s ON s.id = r.server_id WHERE s.slug = ? AND r.channel_slug = 'general'", [slug]);
    const today = new Date().toISOString().slice(0, 10);
    const yearAgo = new Date(Date.now() - 365 * 86_400_000).toISOString().replace('T', ' ').slice(0, 19);
    // Twelve signed-in people opened #general this week. Six posted only a year ago, six posted today.
    for (let i = 0; i < 12; i++) {
        await h.db.run('INSERT INTO room_audience_opens (room_key, day, person) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [String(general.id), today, `u:oldline-${i}`]);
        await h.db.run('INSERT INTO room_messages (room_id, user_id, subject_id, message, is_deleted, created_at) VALUES (?, ?, ?, ?, 0, ?)',
            [general.id, 8001 + i, `oldline-${i}`, `line ${i}`, i < 6 ? yearAgo : new Date().toISOString().replace('T', ' ').slice(0, 19)]);
    }
    const page = await getPage(`/s/${slug}/settings`, dee);
    assert.strictEqual(page.status, 200);
    const server = page.page.views.audience.server;
    assert.deepStrictEqual(server.recent, { days: 7, opened: 12, chatted: 6, onlyRead: 6, guestVisitorDays: null },
        'only the six who posted this week chatted in the 7-day cohort; the six with year-old lines only read');
    assert.strictEqual(server.chatted, 12, 'all twelve still chatted all time');
    assert.strictEqual(server.line, 'All time: 12 chatted; Last 7 days, signed in: 12 opened, 6 chatted, 6 only read');
    const room = page.page.views.audience.rooms.find((r) => r.id === general.id);
    assert.deepStrictEqual([room.recent.chatted, room.recent.onlyRead], [6, 6], 'the room\'s own 7-day cohort says the same');
});

t('one guest on five days is five visitor-days, never five people; local counts say their 7-day window', async () => {
    const created = await h.http('POST', '/api/chat/servers', { token: bob.token, body: { name: 'Guest Days' } });
    assert.strictEqual(created.status, 201, created.text);
    const slug = created.body.server.slug;
    const general = await h.db.get("SELECT r.id FROM rooms r JOIN chat_servers s ON s.id = r.server_id WHERE s.slug = ? AND r.channel_slug = 'general'", [slug]);
    const dayAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
    const open = (day, person) => h.db.run('INSERT INTO room_audience_opens (room_key, day, person) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [String(general.id), day, person]);
    // One guest comes back on five days: Chat keys a guest per UTC day, so the rollup holds five different keys.
    for (let d = 0; d < 4; d++) await open(dayAgo(d), `a:daily-key-${d}`);
    const four = await getPage(`/s/${slug}/settings`, bob);
    assert.strictEqual(four.status, 200);
    assert.strictEqual(four.page.views.audience.server.line, 'All time: Fewer than 5 people', 'four visitor-days are below the floor');
    assert.strictEqual(four.page.views.audience.server.recent.guestVisitorDays, null);
    await open(dayAgo(4), 'a:daily-key-4');
    const five = await getPage(`/s/${slug}/settings`, bob);
    const server = five.page.views.audience.server;
    assert.strictEqual(server.line, 'Last 7 days, guests: 5 visitor-days', 'five keys are said as visitor-days of the last 7 days');
    assert.strictEqual(server.recent.guestVisitorDays, 5);
    assert.strictEqual(server.recent.opened, null, 'they are not five signed-in people');
    assert.strictEqual(server.opened, null, 'and not five of the all-time people');
    const panel = five.text.slice(five.text.indexOf('id="oc-audience"'), five.text.indexOf('</section>', five.text.indexOf('id="oc-audience"')));
    assert.ok(panel.includes('Last 7 days, guests: 5 visitor-days'), 'the panel says visitor-days');
    assert.ok(!/(?<!Fewer than )5 people|5 opened|All time: [0-9]/.test(panel), 'and never "5 people" or an all-time count for one guest');
    // Two rooms on one day are one visitor-day (the same daily key); the window is the 7 UTC days ending today.
    const { audienceCounts } = require('../server/web/server-audience');
    const rooms = await h.db.all('SELECT id FROM rooms WHERE server_id = (SELECT id FROM chat_servers WHERE slug = ?)', [slug]);
    const second = rooms.find((x) => x.id !== general.id);
    await h.db.run('INSERT INTO room_audience_opens (room_key, day, person) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [String(second.id), dayAgo(0), 'a:daily-key-0']);
    assert.strictEqual((await audienceCounts(rooms)).server.guestDays, 5, 'the same key in two rooms on one day is one visitor-day');
    assert.strictEqual((await audienceCounts(rooms)).byRoom.get(general.id).guestDays, 5);
    // Signed-in rows from the 8th day back are outside the 7-day window the panel names; the 7th is inside.
    for (let i = 0; i < 6; i++) await open(dayAgo(7), `u:old-${i}`);
    const old = await getPage(`/s/${slug}/settings`, bob);
    assert.strictEqual(old.page.views.audience.server.recent.opened, null, 'opens older than the window are not counted');
    for (let i = 0; i < 6; i++) await open(dayAgo(6), `u:edge-${i}`);
    const edge = await getPage(`/s/${slug}/settings`, bob);
    assert.strictEqual(edge.page.views.audience.server.line, 'Last 7 days, signed in: 6 opened; Last 7 days, guests: 5 visitor-days');
    assert.strictEqual(edge.page.views.audience.server.recent.opened, 6);
});

t('non-owners never get it and never make Media calls', async () => {
    // Make bob a moderator so he can open settings, but he is not the owner.
    assert.strictEqual((await h.http('POST', '/api/chat/servers/counts-test/join', { token: bob.token })).status, 200);
    assert.strictEqual((await h.http('POST', '/api/chat/servers/counts-test/members', { token: ann.token, body: { username: 'samod', role: 'mod' } })).status, 200);
    asked.length = 0;
    const mod = await getPage('/s/counts-test/settings', bob);
    assert.strictEqual(mod.status, 200, 'a moderator reaches settings');
    assert.ok(!mod.text.includes('oc-audience') && !mod.text.includes('12 opened, 5 chatted'), 'but sees no owner audience');
    assert.strictEqual(mod.page.views.server, null);
    assert.strictEqual(mod.page.views.audience, null);
    assert.strictEqual(asked.length, 0, 'a moderator never asks Media for real numbers');

    const other = await getPage('/s/counts-test/settings', stranger);
    assert.strictEqual(other.status, 303, 'a stranger is redirected');
    assert.strictEqual(asked.length, 0);
    const anon = await getPage('/s/counts-test/settings', null);
    assert.strictEqual(anon.status, 303);
});

t('countsForRooms: one batch read for the rooms, real=1, owner token, null on failure', async () => {
    const { countsForRooms } = require('../server/web/server-views');
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        calls.push({ url: String(url), headers: init.headers || {} });
        return { ok: true, status: 200, json: async () => ({ counts: { 'chat:room:11': { views: 2, real: { people: 3 } }, 'chat:room:12': { views: 1, real: { people: 0 } } } }) };
    };
    const got = await countsForRooms([{ id: 11 }, { id: 12 }], 'owner-jwt', { fetchImpl, mediaUrl: 'http://media.test/' });
    assert.deepStrictEqual(got, { 11: { views: 2, real: { people: 3 } }, 12: { views: 1, real: { people: 0 } } });
    const u = new URL(calls[0].url);
    assert.strictEqual(u.origin + u.pathname, 'http://media.test/api/v1/views/counts');
    assert.deepStrictEqual([u.searchParams.get('service'), u.searchParams.get('kind'), u.searchParams.get('ids'), u.searchParams.get('real')], ['chat', 'room', '11,12', '1']);
    assert.strictEqual(calls[0].headers.Authorization, 'Bearer owner-jwt');
    assert.strictEqual(await countsForRooms([{ id: 11 }], 'owner-jwt', { fetchImpl: async () => ({ ok: false, status: 500 }) }), null);
    assert.strictEqual(await countsForRooms([{ id: 11 }], '', { fetchImpl }), null);
    assert.strictEqual(await countsForRooms([], 'owner-jwt', { fetchImpl }), null);
});

t.run(async () => { if (media) await new Promise((r) => media.close(r)); if (h && h.close) await h.close(); });
