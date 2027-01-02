'use strict';
/**
 * "Out of the public log" for a whole channel (/logs/mine/room/…): its owner, proven by a room code, takes every line of
 * the channel (everybody's, old and new) out of every public read at once, and puts it back. The readers are one table:
 * a new public reader of relay_log or chat_messages is added here. While out, no reader shows a line of the channel or a
 * chat copy of one; back in, they show again except what was said while it was out. Another channel of the same platform
 * is untouched, and a stranger cannot tell the channel took itself out: its page answers as one nobody spoke in. Twice at
 * once adds one row. This file keeps under the pages' 120 requests a minute.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('archive-room-out');
const SITE = 'https://openvibe.chat';
const DAY = new Date().toISOString().slice(0, 10);
let h, n = 0, owner, refs = {};

const go = async (method, p, { form = null, jar = null } = {}) => {
    const r = await fetch(`${h.base}${p}`, { method, redirect: method === 'GET' ? 'follow' : 'manual', body: form ? new URLSearchParams(form).toString() : undefined,
        headers: { accept: 'text/html', ...(method === 'POST' ? { origin: SITE, 'content-type': 'application/x-www-form-urlencoded' } : {}), ...(jar ? { cookie: jar } : {}) } });
    return { status: r.status, loc: r.headers.get('location') || '', text: await r.text() };
};
const log = async (username, message, { channel = '9747', owns, at } = {}) => {
    const r = await h.http('POST', '/internal/chat/moderation', { token: h.serviceToken(['chat.moderation.write']),
        body: { key: `log:${++n}`, action: 'relay-log', platform: 'kick', channel, channel_name: `Room ${channel}`, username, message, ...(at ? { sent_at: at } : {}), ...(owns ? { owns_channel: true } : {}) } });
    assert.strictEqual(r.status, 200, r.text);
    const row = await h.db.get('SELECT id FROM relay_log WHERE message = ? ORDER BY id DESC LIMIT 1', [message]);
    return row ? `l${row.id}` : null;
};
const copy = async (username, message) => {
    const r = await h.http('POST', '/internal/chat/messages', { token: h.serviceToken(['chat.message.send']), body: { key: `copy:${++n}`, source_platform: 'kick', username: `[Kick] ${username}`, message } });
    assert.strictEqual(r.status, 200, r.text);
    return `c${r.body.id}`;
};
// A line said in a room: its relay log row and the bridge's copy in Global chat.
const say = async (room, who, text) => [await log(who, text, { channel: room }), await copy(who, text)];
const sw = (log, jar = owner.jar) => go('POST', '/logs/mine/room/kick/9747/log', { jar, form: { log } });
// Lines are stamped to the second, and the second of a press counts as out: move everything so far s seconds back.
const back = (col, s) => `${col} = to_char(ov_ts(${col}) - interval '${s} seconds', 'YYYY-MM-DD HH24:MI:SS')`;
const isoBack = (col, s) => `${col} = CASE WHEN ${col} IS NULL THEN NULL ELSE to_char(ov_ts(${col}) - interval '${s} seconds', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END`;
const clock = async (s = 10) => {
    await h.db.run(`UPDATE relay_log SET ${back('sent_at', s)}, ${back('logged_at', s)}`);
    await h.db.run(`UPDATE chat_messages SET ${back('timestamp', s)}`);
    await h.db.run(`UPDATE archive_room_offs SET ${isoBack('off_at', s)}, ${isoBack('on_at', s)}`);
};

// Every public reader of the log, each answering the text a stranger gets. A new reader goes in this table.
const READERS = [
    ['the room day page', () => `/logs/relay/kick/9747/${DAY}`],
    ['the platform day page', () => `/logs/relay/kick/${DAY}`],
    ["Global's day", () => `/logs/global/${DAY}`],
    ['search', () => '/logs/search?q=maple'],
    ['the platform day for agents (Markdown)', () => `/logs/relay/kick/${DAY}.md`],
    ["a person's page for agents (Markdown)", () => '/logs/u/Viewer?platform=kick&format=markdown'],
    ["a person's page", () => '/logs/u/Viewer?platform=kick'],
    ['the start page and its places', () => '/logs'],
    ['the API list', () => '/api/v1/archive/messages?scope=relay&platform=kick'],
    ['the API search', () => '/api/v1/archive/search?q=maple'],
    ["the API's person", () => '/api/v1/archive/people/Viewer?platform=kick'],
    // The days the room's picker offers: its first day only while it has a public line.
    ['the days of the room', () => '/logs/days/relay/kick/9747', (text) => (JSON.parse(text).first ? 'maple before one' : '')],
    ['the AI reads of the copies', async () => JSON.stringify([
        await h.db.getRelayChatMessagesForAi({ platform: 'kick', rawUsername: 'Viewer' }),
        await h.db.getChatMessagesForAi({ publicGlobal: true }), await h.db.getChatMessagesForAi({})])],
];
const read = async () => {
    const out = {};
    for (const [name, at, as = (text) => text.replace(/<[^>]+>/g, '')] of READERS) {
        const p = await at();
        out[name] = as(p.startsWith('/') ? (await go('GET', p)).text : p);
    }
    return out;
};
const line = async (ref) => ({ page: (await go('GET', `/logs/m/${ref}`)).status, api: (await go('GET', `/api/v1/archive/messages/${ref}`)).status });
const lines = async (list) => Promise.all(list.map(line));

t('boot: the owner proves Kick room 9747; people talk in it and in room 8800', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1', CHAT_LOGS_MINE_ROOMS: '1' } });
    const mine = require('../server/archive/mine'), key = mine.newKey();
    const { code } = await require('../server/archive/room-claims').createRoomClaims(h.db).issue({ subjectId: mine.ownerOfKey(key), platform: 'kick', name: 'DeskOwner' });
    await log('DeskOwner', code, { owns: true });
    owner = { jar: `ov_logs_key=${key}` };
    refs.before = [...await say('9747', 'Viewer', 'maple before one'), ...await say('9747', 'DeskOwner', 'maple before owner')];
    refs.other = await say('8800', 'Viewer', 'maple other room');
    await clock();
    const page = await go('GET', '/logs/mine/room/kick/9747', { jar: owner.jar });
    for (const w of ['every line in this channel, everybody’s, old and new', 'the live chat does not change', 'put it back any time']) assert.ok(page.text.includes(w), w);
    assert.ok(!/guest/i.test(page.text.slice(page.text.indexOf('<h1'), page.text.indexOf('Yours</a>'))), 'anon, never guest');
    assert.ok((await go('GET', `/logs/relay/kick/9747/${DAY}`)).text.includes('Is this your channel?'), 'a quiet way in on the room page');
    const seen = await read();
    for (const [name] of READERS) assert.ok(/maple before (one|owner)/.test(seen[name]), `${name} shows the room before`);
});

t('out, pressed twice at once: one row, the sitemap revision moves, nobody else can press', async () => {
    const removal = require('../server/archive/removal').createRemovalRequests({});
    const revision = await removal.sitemapRevision();
    assert.strictEqual((await sw('off', null)).loc, '/logs/mine/room/kick/9747', 'a stranger changes nothing');
    assert.strictEqual(Number((await h.db.get('SELECT COUNT(*) AS n FROM archive_room_offs')).n), 0);
    const [a, b] = await Promise.all([sw('off'), sw('off')]);
    assert.match(a.loc, /done=off/); assert.match(b.loc, /done=off/);
    assert.strictEqual(Number((await h.db.get('SELECT COUNT(*) AS n FROM archive_room_offs WHERE on_at IS NULL')).n), 1);
    assert.notStrictEqual(await removal.sitemapRevision(), revision);
    assert.ok((await go('GET', '/logs/mine/room/kick/9747?done=off', { jar: owner.jar })).text.includes('Your channel is out of the public log.'));
});

t('while out: every reader is empty of the room, old and new, everybody; room 8800 stays; a stranger sees nothing', async () => {
    refs.during = [...await say('9747', 'Viewer', 'maple during'), await log('Viewer', 'maple late retry', { at: new Date(Date.now() - 3600e3).toISOString() })];
    const seen = await read();
    for (const [name] of READERS) {
        assert.ok(!/maple (before|during|late)/.test(seen[name]), `${name} shows nothing of room 9747`);
        if (!/days of the room/.test(name)) assert.ok(/maple other room/.test(seen[name]) || /AI reads/.test(name) || /^the room/.test(name), `${name} keeps room 8800`);
    }
    for (const r of await lines([...refs.before, ...refs.during])) assert.deepStrictEqual(r, { page: 404, api: 404 });
    for (const r of await lines(refs.other)) assert.deepStrictEqual(r, { page: 200, api: 200 });
    // As a room nobody ever spoke in: the same answer, not indexed, with no word about leaving.
    const out = await go('GET', `/logs/relay/kick/9747/${DAY}`), never = await go('GET', `/logs/relay/kick/4040404/${DAY}`);
    assert.strictEqual(out.status, 404); assert.strictEqual(never.status, 404);
    assert.ok(out.text.includes('noindex'));
    // The same page apart from per-request values: its title, its words and its links.
    const said = (text, room) => [/<title>[^<]*<\/title>/.exec(text)[0], /<h1>[\s\S]*?<\/div>/.exec(text)[0]].join('').replace(new RegExp(room, 'g'), 'X');
    assert.strictEqual(said(out.text, '9747'), said(never.text, '4040404'));
    assert.ok(!/out of the public log|took itself out/i.test(out.text + seen['the start page and its places']));
});

t('back in: old lines show again, what was said while out stays out; twice changes nothing', async () => {
    assert.match((await sw('on')).loc, /done=on/);
    assert.match((await sw('on')).loc, /done=on/);
    assert.strictEqual(Number((await h.db.get('SELECT COUNT(*) AS n FROM archive_room_offs WHERE on_at IS NULL')).n), 0);
    await clock();
    refs.after = await say('9747', 'Viewer', 'maple after');
    const seen = await read();
    for (const [name] of READERS) {
        assert.ok(/maple (before|after)/.test(seen[name]), `${name} shows the room again`);
        assert.ok(!/maple (during|late)/.test(seen[name]), `${name} keeps what was said while out out`);
    }
    for (const r of await lines([...refs.before, ...refs.after])) assert.deepStrictEqual(r, { page: 200, api: 200 });
    for (const r of await lines(refs.during)) assert.deepStrictEqual(r, { page: 404, api: 404 });
});

t('off by default: no "My channel" choice, and a press by somebody who is not staff changes nothing', async () => {
    const express = require('express'), config = require('../server/config');
    const app = express(); app.use(require('cookie-parser')()); app.use(express.urlencoded({ extended: false }));
    app.use(require('../server/archive/pages').createLogRoutes({ config: { ...config, logsMine: { open: true, logOff: false, rooms: false } } }));
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const page = await (await fetch(`${base}/logs/mine`)).text();
        assert.ok(!page.includes('My channel'));
        const r = await fetch(`${base}/logs/mine/room/kick/9747/log`, { method: 'POST', redirect: 'manual', body: 'log=off',
            headers: { origin: SITE, cookie: owner.jar, 'content-type': 'application/x-www-form-urlencoded' } });
        assert.strictEqual(r.status, 303);
        assert.strictEqual(Number((await h.db.get('SELECT COUNT(*) AS n FROM archive_room_offs WHERE on_at IS NULL')).n), 0);
        assert.ok(!(await (await fetch(`${base}/logs/relay/kick/9747/${DAY}`)).text()).includes('Is this your channel?'));
    } finally { server.close(); }
});

t.run(() => h && h.close());
