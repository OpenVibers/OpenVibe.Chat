'use strict';
/**
 * Your own OpenVibe.Live channel out of the public log (/logs/mine, no code): signed in, the owner sees it under "Your
 * channels" and takes every line of it (everybody's, old and new) out of every public read, then puts it back. The owner
 * is the channel's user id in the live context, never a moderator, staff or a look-alike name, and the write checks it
 * again in its own transaction. The readers are the table of test/archive-room-out.test.js, for a Live channel: while it
 * is out none shows a line of it, another channel is untouched, and the live chat does not change. By id: a renamed
 * channel stays out, and so does the channel of a deleted account. This file keeps under the pages' 120 requests a minute.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('archive-own-channel');
const SITE = 'https://openvibe.chat';
const DAY = new Date().toISOString().slice(0, 10);
let h, owner, other, mod, staff, stranger, viewer, chA, chB, streamA, streamB, handle = 'deskowner', refs = {};

const go = async (method, p, { who = null, form = null } = {}) => {
    const r = await fetch(`${h.base}${p}`, { method, redirect: 'manual', body: form ? new URLSearchParams(form).toString() : undefined,
        headers: { accept: 'text/html', ...(method === 'POST' ? { origin: SITE, 'content-type': 'application/x-www-form-urlencoded' } : {}), ...(who ? { cookie: `ov_token=${who.token}` } : {}) } });
    return { status: r.status, loc: r.headers.get('location') || '', text: await r.text() };
};
const stamp = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
// A line said in a Live channel, as the chat stores it.
const say = async (stream, channelUser, who, text, { relay = null } = {}) => {
    const row = await h.db.get(`INSERT INTO chat_messages (stream_id, user_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, timestamp, channel_user_id)
        VALUES (?, ?, ?, ?, 'chat', 0, 0, 0, ?, ?, ?, ?) RETURNING id`, [stream, relay ? null : who.id, relay || who.username, text, relay ? 'kick' : null, relay ? null : who.subject_id, stamp(), channelUser]);
    return `c${row.id}`;
};
const sw = (log, who = owner, id = chA) => go('POST', `/logs/mine/room/openvibe/${id}/log`, { who, form: { log } });
const openRows = async () => Number((await h.db.get("SELECT COUNT(*) AS n FROM archive_room_offs WHERE platform = 'openvibe' AND on_at IS NULL")).n);
// Lines are stamped to the second, and the second of a press counts as out: move everything so far s seconds back.
const clock = async (s = 10) => {
    await h.db.run(`UPDATE chat_messages SET timestamp = to_char(ov_ts(timestamp) - interval '${s} seconds', 'YYYY-MM-DD HH24:MI:SS')`);
    const iso = (col) => `${col} = CASE WHEN ${col} IS NULL THEN NULL ELSE to_char(ov_ts(${col}) - interval '${s} seconds', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END`;
    await h.db.run(`UPDATE archive_room_offs SET ${iso('off_at')}, ${iso('on_at')}`);
};

// Every public reader, as a stranger gets it (test/archive-room-out.test.js's table, for an OpenVibe.Live channel). The
// sitemap lists no Live channel day (archive.publicDays): for it, the revision moves (below).
const urlOf = (hd) => `/logs/@${hd}/${DAY}`;
const READERS = [
    ["the channel's day page", () => urlOf(handle)],
    ["the channel's day for agents (Markdown)", () => `${urlOf(handle)}.md`],
    ["Global's day, where every public chat shows", () => `/logs/global/${DAY}`],
    ['search', () => '/logs/search?q=maple'],
    ["a person's page", () => '/logs/u/viewer'],
    ["a person's page for agents (Markdown)", () => '/logs/u/viewer?format=markdown'],
    ['the start page and its places', () => '/logs'],
    ['the API list', () => `/api/v1/archive/messages?scope=channel&channel=${handle}`],
    ['the API search', () => '/api/v1/archive/search?q=maple'],
    ["the API's person", () => '/api/v1/archive/people/viewer'],
    // The days the channel's picker offers: its first day only while it has a public line.
    ['the days of the channel', () => `/logs/days/@${handle}`, (text) => (JSON.parse(text).first ? 'maple before' : '')],
    ['the AI reads', async () => JSON.stringify([await h.db.getChannelMessagesForAi({ channelUserId: owner.id }),
        await h.db.getChatMessagesForAi({}), await h.db.getChatMessagesForAi({ userId: viewer.id })])],
    // What the AI made of the lines (test/archive-own-channel-ai.test.js has the job and the forgetting): the channel's
    // summary and moments, and a person's notes of the channel, of another channel and of all channels.
    ["the channel's AI summary (the insight API)", () => `/api/v1/rooms/channel:${owner.id}/insight`],
    ["a person's AI notes (the people API's read)", async () => JSON.stringify(await Promise.all([{ channelId: owner.id }, { channelId: other.id }, {}]
        .map((o) => require('../server/ai/person-memory').read(viewer.id, o))))],
];
// Readers that keep every line while the channel is out: the moderation tools and the owner's own view. Nothing is deleted.
const KEPT = [
    ['the live chat and its history', () => `/api/chat/${streamA}/history`, null],
    ["the owner's chat log export", () => `/api/chat/admin/logs/export?streamId=${streamA}`, () => owner],
    ["staff's chat log export", () => `/api/chat/admin/logs/export?streamId=${streamA}`, () => staff],
];
const ONLY_A = /channel's day|API list|days of the channel|AI summary/;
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

t('boot: two Live channels with public streams; people talk in both', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1', CHAT_LOGS_MINE_ROOMS: '1' } });
    owner = h.addUser('deskowner', { subject: `usr_${'D'.repeat(26)}` });
    other = h.addUser('otherowner', { subject: `usr_${'E'.repeat(26)}` });
    mod = h.addUser('deskmod', { subject: `usr_${'F'.repeat(26)}` });
    staff = h.addUser('staffperson', { role: 'admin', subject: `usr_${'G'.repeat(26)}` });
    stranger = h.addUser('deskowner_', { subject: `usr_${'H'.repeat(26)}`, display_name: 'deskowner' });   // a name that looks alike
    viewer = h.addUser('viewer', { subject: `usr_${'J'.repeat(26)}` });
    chA = h.addChannel(owner.id, { moderators: [mod.id] });
    chB = h.addChannel(other.id);
    streamA = h.addStream(owner.id, chA); streamB = h.addStream(other.id, chB);
    for (const id of [streamA, streamB]) h.live.streams.get(id).archive_public = 1;
    await h.ctx.sync();
    // What the AI kept of both channels before (the job's own rows; test/archive-own-channel-ai.test.js makes them for real).
    await h.db.run(`INSERT INTO chat_ai_summaries (scope, subject_id, "window", overview, memory_json, people, window_message_count, window_start, window_end)
        VALUES ('channel', ?, 'rolling', 'maple before summary', 'maple before memory', 1, 1, ?, ?)`, [owner.id, stamp(Date.now() - 3600e3), stamp()]);
    await h.db.addChatTimelineEvents('channel', owner.id, [{ ts: stamp(), label: 'maple before moment', detail: '', kind: 'moment' }]);
    for (const [ch, summary] of [[owner.id, 'maple before notes'], [other.id, 'maple other channel notes'], [-1, 'maple before notes · maple other channel notes']]) {
        await h.db.run(`INSERT INTO person_chat_memory (user_id, channel_user_id, level, period_start, summary, message_count, last_message_id)
            VALUES (?, ?, 'day', ?, ?, 1, 1)`, [viewer.id, ch, DAY, summary]);
    }
    refs.before = [await say(streamA, owner.id, viewer, 'maple before one'), await say(streamA, owner.id, owner, 'maple before owner'),
        await say(streamA, owner.id, null, 'maple before relayed', { relay: '[Kick] Fan' })];
    refs.other = [await say(streamB, other.id, viewer, 'maple other channel')];
    await clock();
    const seen = await read();
    for (const [name] of READERS) assert.ok(/maple before/.test(seen[name]), `${name} shows the channel before`);
});

t('/logs/mine: the owner sees their own channel under "Your channels", nobody else does', async () => {
    const page = await go('GET', '/logs/mine', { who: owner });
    assert.ok(page.text.includes('Your channels') && page.text.includes(`/logs/mine/room/openvibe/${chA}`) && page.text.includes('Yours on OpenVibe.Live'));
    const theirs = await go('GET', '/logs/mine', { who: other });
    assert.ok(theirs.text.includes(`/logs/mine/room/openvibe/${chB}`) && !theirs.text.includes(`/logs/mine/room/openvibe/${chA}"`), 'by id: only their own');
    for (const who of [mod, staff, stranger, null]) {
        assert.ok(!(await go('GET', '/logs/mine', { who })).text.includes(`/logs/mine/room/openvibe/${chA}"`), `${who ? who.username : 'signed out'}: not listed`);
        assert.strictEqual((await go('GET', `/logs/mine/room/openvibe/${chA}`, { who })).status, 404, `${who ? who.username : 'signed out'}: no page`);
    }
    const own = await go('GET', `/logs/mine/room/openvibe/${chA}`, { who: owner });
    assert.strictEqual(own.status, 200);
    for (const w of ['In the public log', 'Out of the public log', 'every line in this channel, everybody’s, old and new',
        'this is the public log only. Your live chat, the chat beside your recordings and your own streamer tools do not change', 'put it back any time']) assert.ok(own.text.includes(w), w);
});

t('moderator, staff, a look-alike name and signed out press: nothing changes', async () => {
    for (const who of [mod, staff, stranger, null]) assert.strictEqual((await sw('off', who)).loc, `/logs/mine/room/openvibe/${chA}`);
    assert.strictEqual((await sw('off', owner, chB)).loc, `/logs/mine/room/openvibe/${chB}`, "the owner cannot press another person's channel");
    assert.strictEqual(await openRows(), 0);
});

t('out, pressed twice at once: one row, the sitemap revision moves', async () => {
    const removal = require('../server/archive/removal').createRemovalRequests({});
    const revision = await removal.sitemapRevision();
    const [a, b] = await Promise.all([sw('off'), sw('off')]);
    assert.match(a.loc, /done=off/); assert.match(b.loc, /done=off/);
    assert.strictEqual(await openRows(), 1);
    assert.deepStrictEqual(await h.db.get("SELECT claim_id::int AS claim, channel FROM archive_room_offs WHERE platform = 'openvibe'"), { claim: 0, channel: String(chA) }, 'no code, no person: the channel id');
    assert.notStrictEqual(await removal.sitemapRevision(), revision);
    assert.ok((await go('GET', `/logs/mine/room/openvibe/${chA}?done=off`, { who: owner })).text.includes('Your channel is out of the public log.'));
});

t('while out: every reader is empty of the channel, old and new, everybody; the other channel and the live chat stay', async () => {
    refs.during = [await say(streamA, owner.id, viewer, 'maple during')];
    const seen = await read();
    for (const [name] of READERS) {
        assert.ok(!/maple (before|during)/.test(seen[name]), `${name} shows nothing of the channel`);
        if (!ONLY_A.test(name)) assert.ok(/maple other channel/.test(seen[name]), `${name} keeps the other channel`);
    }
    for (const r of await lines([...refs.before, ...refs.during])) assert.deepStrictEqual(r, { page: 404, api: 404 });
    for (const r of await lines(refs.other)) assert.deepStrictEqual(r, { page: 200, api: 200 });
    // As a channel nobody ever spoke in: the same page, with no word about leaving.
    const said = (text, hd) => [/<title>[^<]*<\/title>/.exec(text)[0], /<h1>[\s\S]*?<\/div>/.exec(text)[0]].join('').split(hd).join('X');
    const nobody = 'q'.repeat(handle.length);   // as long, so the title is cut at the same place
    const out = await go('GET', urlOf(handle)), never = await go('GET', urlOf(nobody));
    assert.strictEqual(out.status, never.status);
    assert.strictEqual(said(out.text, handle), said(never.text, nobody));
    assert.ok(!/out of the public log|took itself out/i.test(out.text + seen['the start page and its places']));
    // The live chat and its history do not change.
    const live = await (await fetch(`${h.base}/api/chat/${streamA}/history`)).json();
    const texts = JSON.stringify(live);
    for (const w of ['maple before one', 'maple before owner', 'maple during']) assert.ok(texts.includes(w), `the live chat keeps ${w}`);
    for (const [name, at, who] of KEPT) {
        const r = await h.http('GET', at(), { token: who ? who().token : undefined });
        assert.strictEqual(r.status, 200, name);
        for (const w of ['maple before one', 'maple during']) assert.ok(r.text.includes(w), `${name} keeps ${w}`);
    }
});

t('renamed: the channel stays out by its id', async () => {
    await h.db.run("UPDATE ctx_users SET username = 'deskrenamed' WHERE id = ?", [owner.id]);
    h.live.users.get(owner.id).username = 'deskrenamed';
    handle = 'deskrenamed';
    const page = await go('GET', urlOf(handle)), api = await go('GET', `/api/v1/archive/messages?scope=channel&channel=${handle}`);
    assert.ok(!/maple/.test(page.text.replace(/<[^>]+>/g, '')) && JSON.parse(api.text).messages.length === 0, 'the new name shows nothing');
});

t('back in: old lines show again, what was said while out stays out; twice changes nothing', async () => {
    assert.match((await sw('on')).loc, /done=on/);
    assert.match((await sw('on')).loc, /done=on/);
    assert.strictEqual(await openRows(), 0);
    await clock();
    refs.after = [await say(streamA, owner.id, viewer, 'maple after')];
    // The summary was forgotten at the press: the job's next run makes a new one, from the lines it may read again.
    await require('../server/ai/chat-ai')._refreshChannel({ channel_id: owner.id, max_id: await h.db.getMaxChatMessageId() });
    const seen = await read();
    for (const [name] of READERS) {
        assert.ok(/maple (before|after)/.test(seen[name]), `${name} shows the channel again`);
        assert.ok(!/maple during/.test(seen[name]), `${name} keeps what was said while out out`);
    }
    for (const r of await lines(refs.during)) assert.deepStrictEqual(r, { page: 404, api: 404 });
});

t('a deleted account: its channel stays out, also when Live sends its streams again', async () => {
    assert.match((await sw('off')).loc, /done=off/);
    await require('../server/chat/account-data').erase(h.db.getDb(), [owner.subject_id]);
    await h.ctx.sync();
    assert.strictEqual(await openRows(), 1, 'the row holds no person: it stays');
    const search = (await go('GET', '/logs/search?q=maple')).text.replace(/<[^>]+>/g, '');
    assert.ok(!/maple (before|during|after)/.test(search) && /maple other channel/.test(search));
    assert.ok(!/maple (before|during|after)/.test(JSON.stringify(await h.db.getChatMessagesForAi({}))));
});

t('off by default: no own channel on /logs/mine, and a press by its owner changes nothing', async () => {
    const express = require('express'), config = require('../server/config');
    const app = express(); app.use(require('cookie-parser')()); app.use(express.urlencoded({ extended: false }));
    app.use(require('../server/archive/pages').createLogRoutes({ config: { ...config, logsMine: { open: true, logOff: false, rooms: false } } }));
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const cookie = `ov_token=${other.token}`;
        assert.ok(!(await (await fetch(`${base}/logs/mine`, { headers: { cookie } })).text()).includes('Your channels'));
        assert.strictEqual((await fetch(`${base}/logs/mine/room/openvibe/${chB}`, { headers: { cookie } })).status, 404);
        const r = await fetch(`${base}/logs/mine/room/openvibe/${chB}/log`, { method: 'POST', redirect: 'manual', body: 'log=off',
            headers: { origin: SITE, cookie, 'content-type': 'application/x-www-form-urlencoded' } });
        assert.strictEqual(r.status, 303);
        assert.strictEqual(Number((await h.db.get("SELECT COUNT(*) AS n FROM archive_room_offs WHERE platform = 'openvibe' AND channel = ?", [String(chB)])).n), 0);
        // Off, nobody's visit asks Live for their channel: not somebody with none, not a slow Live.
        const asked = () => h.live.requests.filter((p) => p.includes('/channels/by-user/')).length;
        await (await fetch(`${base}/logs/mine`, { headers: { cookie: `ov_token=${viewer.token}` } })).text();   // signed in once
        const before = asked(), hang = h.live.hang;
        h.live.hang = true;
        try {
            for (const p of ['/logs/mine', `/logs/mine/room/openvibe/${chB}`]) {
                const started = Date.now();
                const res = await fetch(`${base}${p}`, { headers: { cookie: `ov_token=${viewer.token}` } });
                assert.ok(res.status === 200 || res.status === 404, p);
                await res.text();
                assert.ok(Date.now() - started < 3000, `${p} does not wait on Live`);
            }
        } finally { h.live.hang = hang; }
        assert.strictEqual(asked(), before, 'Live is not asked while the switch is off');
        // A channel that is out is still listed from the local copy and can be put back, still without asking Live.
        assert.match((await sw('off', other, chB)).loc, /done=off/);
        assert.ok((await (await fetch(`${base}/logs/mine`, { headers: { cookie } })).text()).includes(`/logs/mine/room/openvibe/${chB}`));
        // Back in, the channel's page is closed with the switch: the answer is /logs/mine saying so, never a 404.
        const back = await fetch(`${base}/logs/mine/room/openvibe/${chB}/log`, { method: 'POST', body: 'log=on',
            headers: { origin: SITE, cookie, 'content-type': 'application/x-www-form-urlencoded' } });
        assert.strictEqual(back.status, 200);
        assert.strictEqual(new URL(back.url).pathname, '/logs/mine');
        assert.ok((await back.text()).includes('Your channel is back in the public log.'));
        assert.strictEqual(Number((await h.db.get("SELECT COUNT(*) AS n FROM archive_room_offs WHERE platform = 'openvibe' AND channel = ? AND on_at IS NULL", [String(chB)])).n), 0);
        assert.strictEqual(asked(), before);
    } finally { server.close(); }
});

t.run(() => h && h.close());
