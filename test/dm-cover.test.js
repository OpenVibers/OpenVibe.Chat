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

t('a stream that began a moment ago covers by itself, without the next pass over Live', async () => {
    await saveCover(ann, 'live');
    await goLive(false, { endedAgoMs: cover.AFTER_MS + 60_000 });
    cover._seenLive.delete(ann.id);
    assert.ok(!(await list(ann)).find((x) => x.id === conv).covered, 'off air: open');
    Object.assign(h.live.streams.get(streamId), { is_live: 1, ended_at: null });   // Live knows; Chat made no pass since
    const began = Date.now();
    let covered = false;
    while (!covered && Date.now() - began < 6000) { covered = !!(await list(ann)).find((x) => x.id === conv).covered; if (!covered) await new Promise((r) => setTimeout(r, 100)); }
    assert.ok(covered && Date.now() - began < 4000, `covered within seconds (${Date.now() - began} ms)`);
});

t.run();
