'use strict';
/**
 * "Hide what messages say" (server/chat/dm-cover.js; the owner, 01-01: a streamer's list of direct messages showed
 * every last line on the stream). While it covers, the words of a direct message are in no list the server makes:
 * not the pages' HTML, not the JSON a page polls, not the activity feed, not a Network push. Name, time and the unread
 * count stay; the row says "New message".
 *
 *   While I am live (the default): open while off air, covered once the stream is on, with the page open (its next
 *   poll), and for five minutes after the end
 *   Always: covered off air too
 *   Never: open while live
 *
 *   node test/dm-cover.test.js
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('dm cover');

// The SDK's notifications client is stubbed: there is no Network here, and every push is captured.
const pushed = [];
require('openvibe-sdk/notifications').createNotificationsClient = () => ({ push: async (n) => { pushed.push(n); return { sent: true }; } });

const SITE = 'https://openvibe.chat';
const WORDS = 'meet me at the north gate 7731';
let h, ann, bob, conv, streamId, cover, notify;
const api = (method, path, u, body) => h.http(method, path, { token: u && u.token, body });
const page = async (path, u) => (await fetch(`${h.base}${path}`, { headers: { cookie: `ov_token=${u.token}` } })).text();
const list = async (u) => (await api('GET', '/api/dm/conversations', u)).body.conversations;
const sqlTime = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString().replace('T', ' ').slice(0, 19);
const saveCover = async (u, mode) => {
    const r = await fetch(`${h.base}/settings`, { method: 'POST', redirect: 'manual',
        headers: { cookie: `ov_token=${u.token}`, 'content-type': 'application/x-www-form-urlencoded', origin: SITE },
        body: new URLSearchParams({ stores: 'preferences dm presence tts', dm_cover: mode }).toString() });
    assert.strictEqual(r.status, 303);
    assert.match(r.headers.get('location'), /saved=/, r.headers.get('location'));
};
/** Everything a covered person's lists are made of: the pages, the JSON, the activity feed. */
async function everywhere(u) {
    return [await page('/messages', u), await page(`/messages/${conv}`, u).then((html) => html.split('id="oc-feed"')[0]), await page('/activity', u),
        JSON.stringify(await list(u)), JSON.stringify((await api('GET', '/api/v1/activity', u)).body)].join('\n');
}
async function goLive(on, { endedAgoMs = 0 } = {}) {
    const s = h.live.streams.get(streamId);
    s.is_live = on ? 1 : 0;
    s.ended_at = on ? null : sqlTime(-endedAgoMs);
    await h.ctx.sync();
}

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE } });
    require('../server/chat/dm-routes');
    require('../server/chat/activity-routes');
    cover = require('../server/chat/dm-cover');
    notify = require('../server/chat/activity-notify');
    ann = h.addUser('ann', { role: 'streamer', subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    for (const u of [ann, bob]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
    streamId = h.addStream(ann.id, h.addChannel(ann.id), { is_live: 0 });
    await h.ctx.sync();
    const r = await api('POST', '/api/dm/conversations', bob, { user_ids: [ann.id] });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    conv = r.body.conversation.id;
    assert.strictEqual((await api('POST', `/api/dm/conversations/${conv}/messages`, bob, { message: `@ann ${WORDS}` })).status, 200);
    await notify.settled();
});

t('the setting: one row under Direct messages, While I am live by default', async () => {
    const html = await page('/settings', ann);
    const dmSection = html.slice(html.indexOf('id="oc-set-dm"'), html.indexOf('id="oc-set-agents"'));
    assert.match(dmSection, /Hide what messages say<small id="oc-cover-d">On a stream nobody reads along\.<\/small>/);
    assert.match(dmSection, /role="radiogroup" aria-labelledby="oc-cover-l"/);
    assert.match(dmSection, /name="dm_cover" value="live" checked><span>While I am live</);
    assert.match(dmSection, /name="dm_cover" value="always"><span>Always</);
    assert.match(dmSection, /name="dm_cover" value="never"><span>Never</);
});

t('While I am live: off air the last line is there', async () => {
    assert.strictEqual(await cover.modeOf(ann.id), 'live');
    const c = (await list(ann)).find((x) => x.id === conv);
    assert.ok(String(c.last_message).includes(WORDS) && !c.covered);
    assert.ok((await page('/messages', ann)).includes(WORDS), 'the list shows it');
    assert.ok(pushed.some((n) => n.type === 'chat.mention' && String(n.message).includes(WORDS)), 'a push off air says what');
});

t('going live with the page open: the next poll leaves the words out everywhere, the row says New message', async () => {
    await goLive(true);
    const c = (await list(ann)).find((x) => x.id === conv);
    assert.strictEqual(c.last_message, null, 'the server leaves the last line out');
    assert.strictEqual(c.covered, true);
    assert.strictEqual(Number(c.unread_count), 1, 'the unread count stays');
    assert.ok(c.last_message_at, 'and the time');
    const all = await everywhere(ann);
    assert.ok(!all.includes('north gate'), 'the words are in no page, no JSON, no activity');
    const messages = await page('/messages', ann);
    assert.match(messages, /New message/);
    assert.match(messages, /Bob/, 'the name stays');
    // A mention made while live: its push says who, not what.
    pushed.length = 0;
    assert.strictEqual((await api('POST', `/api/dm/conversations/${conv}/messages`, bob, { message: '@ann second gate 9020' })).status, 200);
    await notify.settled();
    const n = pushed.find((x) => x.type === 'chat.mention');
    assert.ok(n, 'the mention is pushed');
    assert.strictEqual(n.message, null, 'without its words');
    assert.match(n.title, /^Bob mentioned you/);
    const dmPush = h.live.effects.filter((e) => e.name === 'notify/dm').pop();
    assert.ok(dmPush && !JSON.stringify(dmPush.body).includes('9020'), 'the direct message push carries no words');
    assert.ok(!(await everywhere(ann)).includes('9020'));
});

t('the person who wrote it, not live, still sees their own list', async () => {
    const c = (await list(bob)).find((x) => x.id === conv);
    assert.ok(String(c.last_message).includes('9020'), 'covering is the reader\'s own, not the conversation\'s');
});

t('after the end: covered for five minutes, then open again', async () => {
    await goLive(false, { endedAgoMs: 60_000 });
    assert.ok((await list(ann)).find((x) => x.id === conv).covered, 'a minute after the end it still covers');
    await goLive(false, { endedAgoMs: cover.AFTER_MS + 60_000 });
    cover._seenLive.delete(ann.id);
    const c = (await list(ann)).find((x) => x.id === conv);
    assert.ok(!c.covered && String(c.last_message).includes('9020'), 'six minutes after the end it opens');
});

t('Always: covered off air; Never: open while live', async () => {
    await saveCover(ann, 'always');
    assert.strictEqual(await cover.modeOf(ann.id), 'always');
    assert.match(await page('/settings', ann), /name="dm_cover" value="always" checked/);
    assert.ok(!(await everywhere(ann)).includes('9020'), 'Always covers off air');
    await saveCover(ann, 'never');
    await goLive(true);
    const c = (await list(ann)).find((x) => x.id === conv);
    assert.ok(!c.covered && String(c.last_message).includes('9020'), 'Never shows it while live');
    await saveCover(ann, 'live');
    assert.ok((await list(ann)).find((x) => x.id === conv).covered, 'back to While I am live, and live: covered');
    // A form from before the choice existed leaves it as it was.
    const r = await fetch(`${h.base}/settings`, { method: 'POST', redirect: 'manual',
        headers: { cookie: `ov_token=${ann.token}`, 'content-type': 'application/x-www-form-urlencoded', origin: SITE },
        body: new URLSearchParams({ stores: 'preferences dm presence tts' }).toString() });
    assert.strictEqual(r.status, 303);
    assert.strictEqual(await cover.modeOf(ann.id), 'live');
    await saveCover(ann, 'always');
    const bogus = await fetch(`${h.base}/settings`, { method: 'POST', redirect: 'manual',
        headers: { cookie: `ov_token=${ann.token}`, 'content-type': 'application/x-www-form-urlencoded', origin: SITE },
        body: new URLSearchParams({ stores: 'preferences dm presence tts', dm_cover: 'sometimes' }).toString() });
    assert.strictEqual(bogus.status, 303);
    assert.strictEqual(await cover.modeOf(ann.id), 'always', 'an unknown choice changes nothing');
});

// Freshness of Live's active list is counted on a clock that stands still unless the test moves it (Date.now), with the
// schedule stopped, so each read of Live below is one the lists made: no waits, no polls.
const realNow = Date.now;
let clockBase = 0, clockAt = 0;
const clock = (ms) => { clockAt = clockBase + ms; Date.now = () => clockAt; };
const newClock = () => { clockBase = Math.max(realNow(), clockAt + 1); clock(0); };
const activeReads = () => h.live.requests.filter((p) => p === '/internal/chat-context/streams/active').length;
const coveredNow = async () => !!(await list(ann)).find((x) => x.id === conv).covered;
const offAir = async () => {
    await saveCover(ann, 'live');
    await goLive(false, { endedAgoMs: cover.AFTER_MS + 60_000 });
    cover._seenLive.delete(ann.id);
};
/** A read of Live's active list asked at t = 0: Live's answer is what it saw then, held until `release()`. */
async function heldRead() {
    let arrived, release;
    const there = new Promise((r) => { arrived = r; });
    const held = new Promise((r) => { release = r; });
    h.live.activeHold = () => { arrived(); return held; };
    newClock();
    const done = h.ctx.freshActive(0, 60_000);
    await there;
    h.live.activeHold = null;
    return { release, done };
}
const withClock = (name, fn) => t(name, async () => {
    h.ctx.stop();
    try { await fn(); } finally { Date.now = realNow; h.live.activeHold = null; h.ctx.start(); }
});

withClock('a stream that began a moment ago covers by itself on the next list, without the next pass over Live', async () => {
    await offAir();
    newClock();
    await h.ctx.freshActive(0, 60_000);                 // Chat's last read: off air
    assert.ok(!(await coveredNow()), 'off air: open');
    Object.assign(h.live.streams.get(streamId), { is_live: 1, ended_at: null });   // Live knows; Chat made no pass since
    clock(2000);
    assert.ok(await coveredNow(), 'one list two seconds after the last read covers');
});

withClock('delayed-snapshot: a read is as old as the moment Live was asked, not the moment it was stored', async () => {
    // Unchanged off air: the list past two seconds from the ask reads Live again, and it stays open.
    await offAir();
    let r = await heldRead();
    clock(700); r.release(); await r.done;
    let before = activeReads();
    clock(2200);
    assert.ok(!(await coveredNow()), 'still off air: open');
    assert.strictEqual(activeReads(), before + 1, 'the 2200 ms old answer was read again, though stored only 1500 ms ago');

    // Went live while Live's answer was on its way: covered on the first list past two seconds.
    await offAir();
    r = await heldRead();
    clock(100); Object.assign(h.live.streams.get(streamId), { is_live: 1, ended_at: null });
    clock(700); r.release(); await r.done;
    clock(2200);
    assert.ok(await coveredNow(), 'a stream that began during the held read covers');

    // The edge: 1999 ms from the ask it stands, 2000 and 2001 ms it is asked again.
    for (const [at, reads] of [[1999, 0], [2000, 1], [2001, 1]]) {
        await offAir();
        r = await heldRead();
        clock(700); r.release(); await r.done;
        before = activeReads();
        clock(at);
        await h.ctx.freshActive();
        assert.strictEqual(activeReads() - before, reads, `${at} ms after the ask`);
    }
});

withClock('delayed-snapshot: a read still on its way that was asked too long ago is followed by a new one', async () => {
    await offAir();
    const r = await heldRead();
    clock(100); Object.assign(h.live.streams.get(streamId), { is_live: 1, ended_at: null });
    clock(2200);
    const before = activeReads();
    const late = h.ctx.freshActive(2000, 60_000);       // asks while the 2200 ms old read is still held
    clock(2300); r.release(); await r.done; await late;
    assert.strictEqual(activeReads(), before + 1, 'Live was asked again once the old read landed');
    assert.ok(await coveredNow(), 'covered');
});

withClock('expires-during-wait: a read shared while young is counted again when it lands', async () => {
    // Asked at 0, a stream begins at 100, a list shares the held read at 1999 ms (still young). Landing at 1999 ms the
    // answer stands; landing at 2300 ms it is 2300 ms old, and Live is asked once more before the list answers.
    for (const [landAt, reads] of [[1999, 0], [2300, 1]]) {
        await offAir();
        const r = await heldRead();
        clock(100); Object.assign(h.live.streams.get(streamId), { is_live: 1, ended_at: null });
        clock(1999);
        const before = activeReads();
        const late = h.ctx.freshActive(2000, 60_000);
        clock(landAt); r.release(); await r.done; await late;
        assert.strictEqual(activeReads() - before, reads, `the shared read landed at ${landAt} ms`);
        if (reads) assert.ok(await coveredNow(), 'the new read sees the stream: covered');
    }
});

t.run();
