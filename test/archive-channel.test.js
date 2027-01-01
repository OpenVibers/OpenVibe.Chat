'use strict';
/**
 * Live-confirmed stream-channel chat in the public archive (plan-public-chat-1218 piece 2): the
 * archive includes non-global chat only for streams Live marked archive_public = 1 on the chat
 * stream projection; unconfirmed streams stay out everywhere, channel day pages filter by the
 * channel username, and the archive API exposes scope=channel.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('archive-channel');
const TS = 'usr_' + 'S'.repeat(26);
const TS2 = 'usr_' + 'V'.repeat(26);
const TS3 = 'usr_' + 'W'.repeat(26);
const DAY = '2026-10-26';
const T = (min) => `${DAY}T10:${String(min).padStart(2, '0')}:00.000Z`;
let h;
const get = async (path) => {
    const r = await fetch(`${h.base}${path}`, { redirect: 'manual' });
    return { status: r.status, text: await r.text() };
};

t('boot: confirmed and unconfirmed streams plus global chat', async () => {
    h = await boot({ env: { CHAT_ARCHIVE_PAGES: '1', CHAT_WEB_URL: 'https://openvibe.chat' } });
    const db = require('../server/db/database');
    await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (9701, ?, ?, ?)', ['chowner', 'Ch Owner', TS]);
    await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (9702, ?, ?, ?)', ['chviewer', 'Ch Viewer', TS2]);
    await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (9703, ?, ?, ?)', ['otherchan', 'Other Chan', TS3]);
    await db.run('INSERT INTO ctx_streams (id, user_id, channel_id, archive_public) VALUES (9701, 9701, 42, 1), (9702, 9701, 43, 0)');
    const cm = (row) => db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, row);
    await cm([9801, 9701, 9701, null, 'chowner', 'confirmed channel token', 'chat', 0, 0, 0, null, TS, null, T(0), 9701]);
    await cm([9802, 9702, 9701, null, 'chowner', 'unconfirmed channel token', 'chat', 0, 0, 0, null, TS, null, T(1), 9701]);
    await cm([9803, null, 9701, null, 'chowner', 'global channel token', 'chat', 1, 0, 0, null, TS, null, T(2), null]);
});

t('channel day page shows confirmed channel chat only, case-insensitively', async () => {
    const r = await get(`/logs/@CHOWNER/${DAY}`);
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('confirmed channel token'));
    assert.ok(!r.text.includes('unconfirmed channel token'), 'unconfirmed stream chat stays out');
    assert.ok(!r.text.includes('global channel token'), 'global chat stays on global pages');
});

t('global, person and search pages apply the same confirmed-stream rule', async () => {
    const global = await get(`/logs/global/${DAY}`);
    assert.ok(global.text.includes('global channel token'));
    assert.ok(!global.text.includes('confirmed channel token'));
    const person = await get('/logs/u/chowner');
    assert.ok(person.text.includes('confirmed channel token'));
    assert.ok(person.text.includes('global channel token'));
    assert.ok(!person.text.includes('unconfirmed channel token'));
    const strip = (html) => html.replace(/<[^>]+>/g, '');
    const found = await get('/logs/search?q=confirmed');
    assert.ok(strip(found.text).includes('confirmed channel token'));
    const hidden = await get('/logs/search?q=unconfirmed');
    assert.ok(!strip(hidden.text).includes('unconfirmed channel token'));
});

t('archive API scope=channel uses the same rule', async () => {
    const url = `/api/v1/archive/messages?scope=channel&channel=chowner&after=${encodeURIComponent(`${DAY}T00:00:00.000Z`)}&before=${encodeURIComponent(`${DAY}T23:59:59.999Z`)}`;
    const r = await fetch(`${h.base}${url}`);
    const body = await r.json();
    assert.strictEqual(r.status, 200);
    assert.strictEqual(body.ok, true);
    assert.deepStrictEqual(body.messages.map((m) => m.text), ['confirmed channel token']);
    assert.strictEqual(body.messages[0].scope, 'channel');
    const bad = await fetch(`${h.base}/api/v1/archive/messages?scope=channel`);
    assert.strictEqual(bad.status, 400);
});

t('scope=channel follows main\'s time bounds: a bare day covers that day, a bad bound answers 400', async () => {
    const day = await (await fetch(`${h.base}/api/v1/archive/messages?scope=channel&channel=chowner&after=${DAY}&before=${DAY}`)).json();
    assert.deepStrictEqual(day.messages.map((m) => m.text), ['confirmed channel token'], 'before=<day> runs to the end of that day');
    for (const path of ['messages?scope=channel&channel=chowner&after=2026-13-45', 'messages?scope=channel&channel=chowner&before=lastweek',
        'messages?scope=channel&channel=chowner&before=%20', 'search?q=channel&scope=channel&channel=chowner&after=garbage']) {
        const r = await fetch(`${h.base}/api/v1/archive/${path}`);
        const body = await r.json();
        assert.strictEqual(r.status, 400, `${path} is refused, not answered with an empty list`);
        assert.strictEqual(body.ok, false);
        assert.match(body.error, /ISO date/);
    }
});

t('a relayed name whose log is switched off stays out of confirmed channel chat', async () => {
    const db = require('../server/db/database');
    const cm = (row) => db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, row);
    await cm([9820, 9701, null, null, 'LoudFan', 'relayed off channel token', 'chat', 0, 0, 0, 'kick', null, null, T(20), 9701]);
    await cm([9821, 9701, null, null, 'QuietFan', 'relayed kept channel token', 'chat', 0, 0, 0, 'kick', null, null, T(21), 9701]);
    await db.run("INSERT INTO archive_name_offs (claim_id, platform, name_key, off_at, on_at) VALUES (1, 'kick', 'loudfan', ?, NULL)", [T(10)]);
    const windowQ = `after=${DAY}&before=${DAY}`;
    const list = await (await fetch(`${h.base}/api/v1/archive/messages?scope=channel&channel=chowner&${windowQ}`)).json();
    const texts = list.messages.map((m) => m.text);
    assert.ok(texts.includes('relayed kept channel token'), 'another relayed name in the channel is listed');
    assert.ok(!texts.includes('relayed off channel token'), 'the switched-off name\'s channel line stays out');
    const page = await get(`/logs/@chowner/${DAY}`);
    assert.ok(page.text.includes('relayed kept channel token'));
    assert.ok(!page.text.includes('relayed off channel token'));
    await db.run('DELETE FROM chat_messages WHERE id IN (9820, 9821)');
    await db.run("DELETE FROM archive_name_offs WHERE name_key = 'loudfan'");
});

t('channel list and search honor the requested person', async () => {
    const db = require('../server/db/database');
    await db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
        VALUES (9804, 9701, 9702, NULL, 'chviewer', 'channel other author token', 'chat', 0, 0, 0, NULL, ?, NULL, ?, 9701)`, [TS2, T(3)]);
    const windowQ = `after=${encodeURIComponent(`${DAY}T00:00:00.000Z`)}&before=${encodeURIComponent(`${DAY}T23:59:59.999Z`)}`;
    const allList = await (await fetch(`${h.base}/api/v1/archive/messages?scope=channel&channel=chowner&${windowQ}`)).json();
    assert.deepStrictEqual(allList.messages.map((m) => m.text), ['confirmed channel token', 'channel other author token']);
    const oneList = await (await fetch(`${h.base}/api/v1/archive/messages?scope=channel&channel=chowner&person=chowner&${windowQ}`)).json();
    assert.deepStrictEqual(oneList.messages.map((m) => m.text), ['confirmed channel token'], 'scope=channel list applies person');
    const oneSearch = await (await fetch(`${h.base}/api/v1/archive/search?q=channel&scope=channel&channel=chowner&person=chowner&${windowQ}`)).json();
    assert.deepStrictEqual(oneSearch.messages.map((m) => m.text), ['confirmed channel token'], 'scope=channel search applies person');
    const otherSearch = await (await fetch(`${h.base}/api/v1/archive/search?q=channel&scope=channel&channel=chowner&person=chviewer&${windowQ}`)).json();
    assert.deepStrictEqual(otherSearch.messages.map((m) => m.text), ['channel other author token']);
});

t('message detail neighbors stay in the target scope in both directions', async () => {
    const db = require('../server/db/database');
    const cm = (row) => db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, row);
    await db.run('INSERT INTO ctx_streams (id, user_id, channel_id, archive_public) VALUES (9703, 9703, 44, 1), (9704, 9701, 45, 1)');
    await cm([9810, 9701, 9701, null, 'chowner', 'target channel detail', 'chat', 0, 0, 0, null, TS, null, T(35), 9701]);
    await cm([9811, null, 9701, null, 'chowner', 'global before detail', 'chat', 1, 0, 0, null, TS, null, T(30), null]);
    await cm([9812, 9703, 9703, null, 'otherchan', 'other channel before detail', 'chat', 0, 0, 0, null, TS3, null, T(32), 9703]);
    await cm([9813, 9701, 9701, null, 'chowner', 'same channel before detail', 'chat', 0, 0, 0, null, TS, null, T(33), 9701]);
    await cm([9814, 9704, 9701, null, 'chowner', 'same channel other stream before detail', 'chat', 0, 0, 0, null, TS, null, T(34), 9701]);
    await cm([9815, 9701, 9701, null, 'chowner', 'same channel after detail', 'chat', 0, 0, 0, null, TS, null, T(36), 9701]);
    await cm([9816, null, 9701, null, 'chowner', 'global after detail', 'chat', 1, 0, 0, null, TS, null, T(37), null]);
    await cm([9817, 9703, 9703, null, 'otherchan', 'other channel after detail', 'chat', 0, 0, 0, null, TS3, null, T(38), 9703]);
    try {
        const chDetail = await (await fetch(`${h.base}/api/v1/archive/messages/c9810?context=10`)).json();
        assert.ok(chDetail.ok);
        const beforeTexts = chDetail.before.map((m) => m.text);
        const afterTexts = chDetail.after.map((m) => m.text);
        assert.ok(beforeTexts.includes('same channel before detail'));
        assert.ok(beforeTexts.includes('same channel other stream before detail'));
        assert.ok(!beforeTexts.includes('global before detail') && !beforeTexts.includes('other channel before detail'), 'channel target never sees global/unrelated before');
        assert.deepStrictEqual(afterTexts, ['same channel after detail'], 'channel target never sees global/unrelated after');
        const globalDetail = await (await fetch(`${h.base}/api/v1/archive/messages/c9811?context=10`)).json();
        assert.ok(globalDetail.ok);
        assert.ok(globalDetail.before.every((m) => m.scope === 'global'));
        assert.deepStrictEqual(globalDetail.after.map((m) => m.text), ['global after detail'], 'global target never sees channel rows');
    } finally {
        await db.run('DELETE FROM chat_messages WHERE id BETWEEN 9810 AND 9817');
        await db.run('DELETE FROM ctx_streams WHERE id IN (9703, 9704)');
    }
});

t('a deleted confirmed channel line reads as taken out; a deleted unconfirmed one as never public', async () => {
    // main's removed() asks the place rules (CHAT_SCOPED included) with the kept rule negated, so a confirmed
    // stream-channel line that was public and was deleted is "taken out", and an unconfirmed stream's line never was.
    const db = require('../server/db/database');
    const archive = require('../server/archive/archive').createChatArchive(db);
    const cm = (row) => db.run(`INSERT INTO chat_messages (id, stream_id, user_id, username, message, message_type, is_global, is_deleted, subject_id, timestamp, channel_user_id)
        VALUES (?, ?, 9701, 'chowner', ?, 'chat', 0, ?, ?, ?, 9701)`, row);
    await cm([9830, 9701, 'confirmed then deleted', 1, TS, T(40)]);
    await cm([9831, 9702, 'unconfirmed then deleted', 1, TS, T(41)]);
    await cm([9832, 9702, 'unconfirmed kept', 0, TS, T(42)]);
    assert.strictEqual(await archive.removed('c9830'), true, 'a public confirmed channel line that was deleted was taken out');
    assert.strictEqual(await archive.removed('c9831'), false, 'an unconfirmed stream line was never public');
    assert.strictEqual(await archive.removed('c9832'), false, 'an unconfirmed kept line was never public either');
    assert.strictEqual(await archive.removed('c9801'), false, 'a kept confirmed line is not taken out');
    assert.strictEqual(await archive.message('c9830'), null);
});

t('a confirmed stream that is unlisted (its row or its slot) stays out of every archive read', async () => {
    // main #1106: unlisted streams stay out of Chat's public places (live-context listedSql). The archive is one of them,
    // even when the stream's archive_public = 1 is still cached (a slot switched to unlisted shows at the next slot sync).
    const db = require('../server/db/database');
    const cm = (row) => db.run(`INSERT INTO chat_messages (id, stream_id, user_id, username, message, message_type, is_global, is_deleted, subject_id, timestamp, channel_user_id)
        VALUES (?, ?, 9701, 'chowner', ?, 'chat', 0, 0, ?, ?, 9701)`, row);
    await db.run("INSERT INTO ctx_managed_streams (id, user_id, slug, title, unlisted) VALUES (9750, 9701, 'back', 'Back room', 1), (9751, 9701, 'front', 'Front room', NULL)");
    await db.run(`INSERT INTO ctx_streams (id, user_id, channel_id, managed_stream_id, archive_public, unlisted) VALUES
        (9705, 9701, 46, NULL, 1, 1), (9706, 9701, 47, 9750, 1, 0), (9707, 9701, 48, 9751, 1, NULL)`);
    await cm([9840, 9705, 'unlistedrow hush token', TS, T(45)]);
    await cm([9841, 9706, 'unlistedslot hush token', TS, T(46)]);
    await cm([9842, 9707, 'listedslot shown token', TS, T(47)]);
    const strip = (html) => html.replace(/<[^>]+>/g, '');
    try {
        const windowQ = `after=${DAY}&before=${DAY}`;
        const list = (await (await fetch(`${h.base}/api/v1/archive/messages?scope=channel&channel=chowner&${windowQ}`)).json()).messages.map((m) => m.text);
        assert.ok(list.includes('listedslot shown token'), 'a listed slot\'s confirmed chat is archived');
        assert.ok(!list.includes('unlistedrow hush token'), 'a stream unlisted on its own row stays out of the channel list');
        assert.ok(!list.includes('unlistedslot hush token'), 'a stream on an unlisted slot stays out of the channel list');
        const all = (await (await fetch(`${h.base}/api/v1/archive/messages?${windowQ}&limit=200`)).json()).messages.map((m) => m.text);
        assert.ok(all.includes('listedslot shown token') && !all.some((x) => /hush token/.test(x)), 'unscoped list');
        const search = (await (await fetch(`${h.base}/api/v1/archive/search?q=token&scope=channel&channel=chowner&${windowQ}`)).json()).messages.map((m) => m.text);
        assert.ok(search.includes('listedslot shown token') && !search.some((x) => /hush token/.test(x)), 'channel search');
        const person = (await (await fetch(`${h.base}/api/v1/archive/people/chowner`)).json()).messages.map((m) => m.text);
        assert.ok(!person.some((x) => /hush token/.test(x)), 'person listing');
        for (const id of [9840, 9841]) assert.strictEqual((await fetch(`${h.base}/api/v1/archive/messages/c${id}`)).status, 404, `c${id} has no public link`);
        assert.strictEqual((await fetch(`${h.base}/api/v1/archive/messages/c9842`)).status, 200);
        const near = await (await fetch(`${h.base}/api/v1/archive/messages/c9842?context=10`)).json();
        assert.ok(![...near.before, ...near.after].some((m) => /hush token/.test(m.text)), 'neighbors leave unlisted lines out');
        const page = strip((await get(`/logs/@chowner/${DAY}`)).text);
        assert.ok(page.includes('listedslot shown token'));
        assert.ok(!page.includes('hush token'), 'the channel day page');
        assert.ok(!strip((await get('/logs/search?q=hush')).text).includes('hush token'), 'the search page');
        assert.ok(!strip((await get('/logs/u/chowner')).text).includes('hush token'), 'the person page');
    } finally {
        await db.run('DELETE FROM chat_messages WHERE id BETWEEN 9840 AND 9842');
        await db.run('DELETE FROM ctx_streams WHERE id IN (9705, 9706, 9707)');
        await db.run('DELETE FROM ctx_managed_streams WHERE id IN (9750, 9751)');
    }
});

t('withdrawn stream eligibility clears across list, search, profile and direct message links', async () => {
    const windowQ = `after=${encodeURIComponent(`${DAY}T00:00:00.000Z`)}&before=${encodeURIComponent(`${DAY}T23:59:59.999Z`)}`;
    const beforeList = await (await fetch(`${h.base}/api/v1/archive/messages?scope=channel&channel=chowner&${windowQ}`)).json();
    assert.ok(beforeList.messages.some((m) => m.text === 'confirmed channel token'));
    const beforeSearch = await (await fetch(`${h.base}/api/v1/archive/search?q=confirmed&scope=channel&channel=chowner&${windowQ}`)).json();
    assert.ok(beforeSearch.messages.some((m) => m.text === 'confirmed channel token'));
    const beforePerson = await (await fetch(`${h.base}/api/v1/archive/people/chowner`)).json();
    assert.ok(beforePerson.messages.some((m) => m.text === 'confirmed channel token'));
    assert.strictEqual((await fetch(`${h.base}/api/v1/archive/messages/c9801`)).status, 200);
    // Live stops returning the stream row: the cached confirmation is explicitly withdrawn.
    h.live.streams.delete(9701);
    await h.ctx.refreshStream(9701);
    const db = require('../server/db/database');
    assert.strictEqual(Number((await db.get('SELECT archive_public FROM ctx_streams WHERE id = 9701')).archive_public), 0, 'cached positive withdrawn');
    const afterList = await (await fetch(`${h.base}/api/v1/archive/messages?scope=channel&channel=chowner&${windowQ}`)).json();
    assert.ok(!afterList.messages.some((m) => m.text === 'confirmed channel token'));
    const afterSearch = await (await fetch(`${h.base}/api/v1/archive/search?q=confirmed&scope=channel&channel=chowner&${windowQ}`)).json();
    assert.ok(!afterSearch.messages.some((m) => m.text === 'confirmed channel token'));
    const afterPerson = await (await fetch(`${h.base}/api/v1/archive/people/chowner`)).json();
    assert.ok(!afterPerson.messages.some((m) => m.text === 'confirmed channel token'));
    assert.ok(afterPerson.messages.some((m) => m.text === 'global channel token'), 'global chat stays archived');
    assert.strictEqual((await fetch(`${h.base}/api/v1/archive/messages/c9801`)).status, 404);
});

t('Live chat-context stream projection confirms archive_public, tolerates its absence and clears stale positives', async () => {
    const db = require('../server/db/database');
    const user = h.addUser('syncowner');
    const ch = h.addChannel(user.id);
    const sid = h.addStream(user.id, ch);
    h.live.streams.get(sid).archive_public = 1;
    const stream = await h.ctx.ensureStream(sid);
    assert.ok(stream, 'projected stream row returned');
    assert.strictEqual(Number(stream.archive_public), 1, 'Live confirms public streams');
    // An older Live omits archive_public: point/active/full sync store it unconfirmed (0), not null/failure.
    const legacy = h.addUser('legacyowner');
    const lch = h.addChannel(legacy.id);
    const lsid = h.addStream(legacy.id, lch);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(h.live.streams.get(lsid), 'archive_public'), false);
    const legacyRow = await h.ctx.ensureStream(lsid);
    assert.strictEqual(Number(legacyRow.archive_public), 0, 'omitted archive_public stays unconfirmed');
    await h.ctx.sync();
    const paged = await db.get('SELECT archive_public FROM ctx_streams WHERE id = ?', [lsid]);
    assert.strictEqual(Number(paged.archive_public), 0, 'full sync tolerates the missing field');
    // Missing row withdraws the cached point confirmation; absent row in full sync clears stale permission.
    h.live.streams.delete(sid);
    const withdrawn = await h.ctx.refreshStream(sid);
    assert.strictEqual(Number(withdrawn.archive_public), 0, 'missing point row withdraws confirmation');
    h.live.streams.get(lsid).archive_public = 1;
    await h.ctx.refreshStream(lsid);
    h.live.streams.delete(lsid);
    await h.ctx.sync();
    const stale = await db.get('SELECT archive_public FROM ctx_streams WHERE id = ?', [lsid]);
    assert.strictEqual(Number(stale.archive_public), 0, 'stale full-sync rows lose confirmation');
    // Main's broadcast chain (#952) and this archive confirmation share the stream projection: one Live row
    // keeps both its broadcast_id and its archive_public in ctx_streams.
    const part = h.addStream(user.id, ch);
    Object.assign(h.live.streams.get(part), { broadcast_id: part, archive_public: 1 });
    const both = await h.ctx.refreshStream(part);
    assert.strictEqual(Number(both.broadcast_id), part, 'the broadcast chain key is projected');
    assert.strictEqual(Number(both.archive_public), 1, 'beside the archive confirmation');
});

t('main\'s shared Global rule stays Global for the timeline while the archive admits confirmed channel chat', async () => {
    // Main (#991) moved the public-line rules into server/archive/chat-eligibility.js, where the place half
    // says "Global only"; the Global timeline and its AI sources read the same rule. The archive passes
    // its CHAT_SCOPED instead, so each archive read is held to Global plus confirmed, listed streams.
    const db = require('../server/db/database');
    const cm = (row) => db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, row);
    await db.run('INSERT INTO ctx_streams (id, user_id, channel_id, archive_public) VALUES (9710, 9703, 46, 1), (9711, 9703, 47, 0)');
    await cm([9850, 9710, 9703, null, 'otherchan', 'shared rule confirmed line', 'chat', 0, 0, 0, null, TS3, null, T(50), 9703]);
    await cm([9851, 9711, 9703, null, 'otherchan', 'shared rule unconfirmed line', 'chat', 0, 0, 0, null, TS3, null, T(51), 9703]);
    await cm([9852, null, 9703, null, 'otherchan', 'shared rule global line', 'chat', 1, 0, 0, null, TS3, null, T(52), null]);
    try {
        const sources = (await db.getPublicGlobalTimelineSources([9850, 9851, 9852])).map((r) => Number(r.id));
        assert.deepStrictEqual(sources, [9852], 'the Global timeline cites Global lines only, never channel chat');
        assert.strictEqual((await fetch(`${h.base}/api/v1/archive/messages/c9850`)).status, 200, 'a confirmed channel line has its archive link');
        assert.strictEqual((await fetch(`${h.base}/api/v1/archive/messages/c9851`)).status, 404, 'an unconfirmed channel line has none');
        const person = (await (await fetch(`${h.base}/api/v1/archive/people/otherchan`)).json()).messages.map((m) => m.text);
        assert.ok(person.includes('shared rule confirmed line') && person.includes('shared rule global line'));
        assert.ok(!person.includes('shared rule unconfirmed line'), 'the person read keeps unconfirmed chat out');
    } finally {
        await db.run('DELETE FROM chat_messages WHERE id BETWEEN 9850 AND 9852');
        await db.run('DELETE FROM ctx_streams WHERE id IN (9710, 9711)');
    }
});

t('done', async () => { await h.close(); });
