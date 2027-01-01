'use strict';
/**
 * "Hide what messages say", the second part (server/chat/dm-cover.js): while it covers, a conversation opens covered,
 * with no message in its HTML, its JSON or the `dm` frame its reader's socket gets (Live's messenger, the Dock). The
 * writer's name and "Show this conversation" are there; shown, it stays shown until the cover ends or the person covers
 * it again. The eye at the head of the list asks for the last lines (the page never has them), and the list says once a
 * stream why it is covered. Live on Twitch, Kick or YouTube counts through Live's GET /internal/live-now/:subject, kept
 * a minute, the last answer standing ten minutes when nobody can say; until Live has it, OpenVibe alone counts.
 *
 *   node test/dm-cover-open.test.js
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('dm cover: the conversation, the eye, live anywhere');

require('openvibe-sdk/notifications').createNotificationsClient = () => ({ push: async () => ({ sent: true }) });

const SITE = 'https://openvibe.chat';
const WORDS = 'the spare key is under the blue pot 4417';
let h, ann, bob, carl, conv, carlConv, streamId, cover, annWs;
const api = (method, path, u, body) => h.http(method, path, { token: u && u.token, body });
const page = async (path, u) => (await fetch(`${h.base}${path}`, { headers: { cookie: `ov_token=${u.token}` } })).text();
const form = (path, u) => fetch(`${h.base}${path}`, { method: 'POST', redirect: 'manual', headers: { cookie: `ov_token=${u.token}`, 'content-type': 'application/x-www-form-urlencoded', origin: SITE }, body: '' });
const sqlTime = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString().replace('T', ' ').slice(0, 19);
async function goLive(on, { endedAgoMs = 0 } = {}) {
    const s = h.live.streams.get(streamId);
    s.is_live = on ? 1 : 0;
    s.ended_at = on ? null : sqlTime(-endedAgoMs);
    await h.ctx.sync();
}

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE } });
    require('../server/chat/dm-routes');
    cover = require('../server/chat/dm-cover');
    ann = h.addUser('ann', { role: 'streamer', subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    carl = h.addUser('carl', { subject: ids.newId('user') });
    for (const u of [ann, bob, carl]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
    streamId = h.addStream(ann.id, h.addChannel(ann.id), { is_live: 0 });
    await h.ctx.sync();
    const made = async (u) => { const r = await api('POST', '/api/dm/conversations', bob, { user_ids: [u.id] }); assert.strictEqual(r.status, 200, JSON.stringify(r.body)); return r.body.conversation.id; };
    conv = await made(ann);
    assert.strictEqual((await api('POST', `/api/dm/conversations/${conv}/messages`, bob, { message: WORDS })).status, 200);
    carlConv = await made(carl);
    assert.strictEqual((await api('POST', `/api/dm/conversations/${carlConv}/messages`, bob, { message: WORDS })).status, 200);
    annWs = await h.ws({ ip: '198.51.100.41', token: ann.token });
    annWs.sendJson({ type: 'join', token: ann.token });
    await annWs.next((m) => m.type === 'auth');
});

t('off air the conversation opens as always', async () => {
    const html = await page(`/messages/${conv}`, ann);
    assert.ok(html.includes(WORDS));
    assert.ok(!html.includes('Show this conversation'));
    assert.ok(!html.includes('Cover this conversation'), 'nothing to cover again while nothing covers');
});

t('live: the conversation opens covered, no words in its page, its JSON or its frames', async () => {
    await goLive(true);
    const html = await page(`/messages/${conv}`, ann);
    assert.ok(!html.includes('blue pot'), 'the page carries no message');
    assert.match(html, /class="oc-covered"/);
    assert.match(html, /class="oc-covered" id="oc-covered"><strong><span[^>]*>bob<\/span><\/strong>/i, 'the writer\'s name');
    assert.match(html, /<form method="post" action="\/messages\/\d+\/show"><button type="submit" class="oc-button oc-button--quiet">[\s\S]*?<span>Show this conversation<\/span>/);
    assert.ok(!html.includes('id="oc-input"'), 'no reply box under a covered conversation');
    assert.match(html, /"covered":true/, 'the page knows it is covered (it remakes itself when that changes)');
    for (const q of ['', '?after=0', '?before=999999']) {
        const r = await api('GET', `/api/dm/conversations/${conv}/messages${q}`, ann);
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body, { messages: [], more: false, covered: true });
    }
    // A new message reaches the covered reader's socket as who and when, never what; an edit does not reach it at all.
    const sent = await api('POST', `/api/dm/conversations/${conv}/messages`, bob, { message: 'second line 5522' });
    const frame = await annWs.next((m) => m.type === 'dm' && m.conversation_id === conv);
    assert.strictEqual(frame.covered, true);
    assert.strictEqual(frame.message.message, null);
    assert.strictEqual(frame.message.id, sent.body.message.id);
    assert.strictEqual(frame.message.username, 'bob');
    assert.ok(!JSON.stringify(frame).includes('5522'), 'the frame carries no words');
    await h.chatServer.sendDm(ann.id, { type: 'dm_edited', conversation_id: conv, message: { id: sent.body.message.id, message: 'edited 6633' } });
    await h.chatServer.sendDm(ann.id, { type: 'dm_embeds', conversation_id: conv, id: sent.body.message.id, embeds: [{ title: 'link 7744' }] });
    assert.ok(await annWs.quiet((m) => m.type === 'dm_edited' || m.type === 'dm_embeds'), 'no edit or link preview to a covered reader');
    assert.ok(!JSON.stringify(annWs.all).match(/5522|6633|7744|blue pot/));
});

t('Show this conversation: shown until covered again, or until the stream ends', async () => {
    const r = await form(`/messages/${conv}/show`, ann);
    assert.strictEqual(r.status, 303);
    const html = await page(`/messages/${conv}`, ann);
    assert.ok(html.includes(WORDS) && html.includes('5522'), 'shown: the conversation is there');
    assert.match(html, /action="\/messages\/\d+\/cover"><button type="submit" class="oc-icon-btn" aria-label="Cover this conversation"/);
    assert.match(html, /aria-label="Cover this conversation" title="Cover this conversation"><svg class="oc-i"[^>]*><path /, 'the cover-again button draws its eye-off');
    assert.ok((await api('GET', `/api/dm/conversations/${conv}/messages`, ann)).body.messages.length >= 2);
    assert.ok((await page('/messages', ann)).indexOf('blue pot') < 0, 'the list stays covered: only the conversation was shown');
    // Nothing read for five minutes while shown (the stream may have ended and started again unseen): covered again.
    assert.strictEqual(await cover.coveredFor(ann.id, conv, Date.now() + cover.AFTER_MS + 1000), true);
    assert.strictEqual((await form(`/messages/${conv}/show`, ann)).status, 303);
    assert.strictEqual((await form(`/messages/${conv}/cover`, ann)).status, 303);
    assert.ok(!(await page(`/messages/${conv}`, ann)).includes('blue pot'), 'covered again by one press');
    // The API's own door (Live's messenger, the Dock), then the end of the stream closes every shown conversation.
    assert.strictEqual((await api('POST', `/api/dm/conversations/${conv}/shown`, ann)).status, 200);
    assert.ok((await page(`/messages/${conv}`, ann)).includes(WORDS));
    assert.strictEqual((await api('POST', `/api/dm/conversations/${conv}/shown`, carl)).status, 403, 'only a participant');
    await goLive(false, { endedAgoMs: cover.AFTER_MS + 60_000 });
    cover._seenLive.delete(ann.id);
    assert.ok((await page(`/messages/${conv}`, ann)).includes(WORDS), 'off air: open');
    await goLive(true);
    assert.ok(!(await page(`/messages/${conv}`, ann)).includes('blue pot'), 'the next stream covers it again: shown ended with the last one');
});

t('independent-expiry: each shown conversation covers again after its own five idle minutes', async () => {
    // Ann in two conversations (A with Bob, B with Carl), covering always. Reading B, covered or shown, does not
    // extend A: A shown at 0 s, B checked at 240 s, A at 301 s is covered (it was read last 301 s ago).
    const made = await api('POST', '/api/dm/conversations', carl, { user_ids: [ann.id] });
    assert.strictEqual(made.status, 200, JSON.stringify(made.body));
    const A = conv, B = made.body.conversation.id, s = 1000;
    assert.ok(await cover.setMode(ann.id, 'always'));
    cover._shown.delete(ann.id);
    const base = Date.now();
    cover.setShown(ann.id, A, true, base);
    assert.strictEqual(await cover.coveredFor(ann.id, B, base + 240 * s), true, 'B was never shown: covered');
    assert.strictEqual(await cover.coveredFor(ann.id, A, base + 301 * s), true, 'A idle 301 s: covered, whatever B did');
    const r = await api('GET', `/api/dm/conversations/${A}/messages`, ann);
    assert.deepStrictEqual(r.body, { messages: [], more: false, covered: true }, 'and its messages are not read');
    // Both shown: reading A at 240 s keeps A shown and leaves B's own time alone; both idle past five minutes: covered.
    cover.setShown(ann.id, A, true, base);
    cover.setShown(ann.id, B, true, base);
    assert.strictEqual(await cover.coveredFor(ann.id, A, base + 240 * s), false, 'A read at 240 s: still shown');
    assert.strictEqual(await cover.coveredFor(ann.id, A, base + 480 * s), false, 'A read 240 s after its last read: still shown');
    assert.strictEqual(await cover.coveredFor(ann.id, B, base + 301 * s), true, 'B idle 301 s: covered, whatever A did');
    assert.strictEqual(await cover.coveredFor(ann.id, A, base + 781 * s), true, 'A idle 301 s: covered');
    assert.strictEqual((await api('GET', `/api/dm/conversations/${B}/messages`, ann)).body.covered, true);
    assert.ok(!cover._shown.has(ann.id), 'nothing shown is left behind');
    await h.db.run('DELETE FROM dm_cover_settings WHERE user_id = ?', [ann.id]);
});

t('the eye: on the covered list, the last lines only when asked; the line about being live once a stream', async () => {
    await goLive(false, { endedAgoMs: cover.AFTER_MS + 60_000 });
    cover._seenLive.delete(ann.id);
    const open = await page('/messages', ann);
    assert.ok(!open.includes('id="oc-eye"') && !open.includes('oc-cover-note'), 'nothing covered, no eye');
    await goLive(true);
    const first = await page('/messages', ann);
    assert.match(first, /<button type="button" class="oc-icon-btn oc-eye" id="oc-eye" aria-pressed="false" aria-label="Show the last lines for 15 seconds"/);
    assert.match(first, /<circle cx="18" cy="18" r="16" pathLength="100"\/>/, 'the ring that runs down');
    assert.match(first, /<p class="oc-cover-note" role="status">You're live, so messages are covered\.<\/p>/);
    assert.match(first, /<li class="oc-row(?: oc-unread)? oc-row-covered" data-conv="\d+">/);
    assert.match(first, /<span class="oc-cover-bar" aria-hidden="true"><\/span><span class="oc-cover-says">(?:New message)?<\/span>/, 'a soft bar where the line was');
    assert.ok(!first.includes('blue pot') && !first.includes('5522'));
    assert.ok(!(await page('/messages', ann)).includes('oc-cover-note'), 'said once');
    const peek = await api('GET', '/api/dm/conversations?peek=1', ann);
    assert.strictEqual(peek.headers.get('cache-control'), 'private, no-store');
    const row = peek.body.conversations.find((c) => c.id === conv);
    assert.ok(String(row.last_message).includes('5522') && !row.covered, 'the eye\'s ask has the last lines');
    assert.strictEqual((await api('GET', '/api/dm/conversations', ann)).body.conversations.find((c) => c.id === conv).last_message, null, 'the list itself stays covered');
    // The next stream says it again.
    await goLive(false, { endedAgoMs: cover.AFTER_MS + 60_000 });
    cover._seenLive.delete(ann.id);
    await page('/messages', ann);
    await goLive(true);
    assert.ok((await page('/messages', ann)).includes('You\'re live, so messages are covered.'));
    await goLive(false, { endedAgoMs: cover.AFTER_MS + 60_000 });
    cover._seenLive.delete(ann.id);
});

t('live elsewhere: until Live has the read, OpenVibe alone counts, and no failure is counted', async () => {
    const failures = h.ctx.stats.failures;
    assert.strictEqual(await cover.liveOn(carl.id), false);
    assert.ok(h.live.requests.includes(`/internal/live-now/${carl.subject_id}`), 'it asked');
    assert.strictEqual(h.ctx.stats.failures, failures, 'a Live without the read is not a failing sync');
    const c = (await api('GET', '/api/dm/conversations', carl)).body.conversations.find((x) => x.id === carlConv);
    assert.ok(String(c.last_message).includes('blue pot'));
});

t('live on Twitch: covered within the minute, the answer kept 60 s, standing ten minutes when nobody can say', async () => {
    h.live.liveNow = new Map([[carl.subject_id, { twitch: true, kick: null, youtube: false }]]);
    const now = Date.now() + 61_000;   // the answer from before is a minute old
    assert.strictEqual(await h.ctx.liveElsewhere(carl.id, now), true);
    const asked = h.live.requests.filter((p) => p.startsWith('/internal/live-now/')).length;
    assert.strictEqual(await h.ctx.liveElsewhere(carl.id, now + 30_000), true);
    assert.strictEqual(h.live.requests.filter((p) => p.startsWith('/internal/live-now/')).length, asked, 'kept 60 s: not asked again');
    // The page covers, from the answer kept.
    const html = await page(`/messages/${carlConv}`, carl);
    assert.ok(!html.includes('blue pot') && html.includes('Show this conversation'), 'live on Twitch covers the conversation');
    // Live away: the last answer stands ten minutes, then nobody can say and it counts as off.
    h.live.down = true;
    assert.strictEqual(await h.ctx.liveElsewhere(carl.id, now + 5 * 60_000), true, 'Live away, five minutes on: it stands');
    assert.strictEqual(await h.ctx.liveElsewhere(carl.id, now + 11 * 60_000), false, 'eleven minutes on: it no longer stands');
    h.live.down = false;
    // Twitch cannot say (null) a minute after it said live: the true stands; it says false: off at once.
    h.live.liveNow.set(carl.subject_id, { twitch: null });
    assert.strictEqual(await h.ctx.liveElsewhere(carl.id, now + 12 * 60_000), false, 'an old true does not come back');
    h.live.liveNow.set(carl.subject_id, { youtube: true });
    assert.strictEqual(await h.ctx.liveElsewhere(carl.id, now + 13 * 60_000), true);
    h.live.liveNow.set(carl.subject_id, { youtube: null });
    assert.strictEqual(await h.ctx.liveElsewhere(carl.id, now + 14 * 60_000), true, 'YouTube cannot say: its true stands');
    h.live.liveNow.set(carl.subject_id, { youtube: false });
    assert.strictEqual(await h.ctx.liveElsewhere(carl.id, now + 15 * 60_000), false, 'YouTube says off: off');
});

t('a moderator in a covered conversation reads no earlier versions of its lines either', async () => {
    const dana = h.addUser('dana', { role: 'global_mod', subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(dana.id)); h.netModules.subjects.add(dana.subject_id);
    const made = await api('POST', '/api/dm/conversations', bob, { user_ids: [dana.id] });
    const danaConv = made.body.conversation.id;
    const id = (await api('POST', `/api/dm/conversations/${danaConv}/messages`, bob, { message: 'draft 8811' })).body.message.id;
    assert.strictEqual((await api('PATCH', `/api/dm/conversations/${danaConv}/messages/${id}`, bob, { message: 'final 9922' })).status, 200);
    const edits = `/api/dm/conversations/${danaConv}/messages/${id}/edits`;
    const audited = async () => (await h.db.all("SELECT 1 FROM moderation_actions WHERE action_type = 'dm_edit_history_view' AND actor_user_id = ?", [dana.id])).length;
    assert.ok(JSON.stringify((await api('GET', edits, dana)).body).includes('draft 8811'), 'uncovered: a participant reads them');
    assert.ok(await cover.setMode(dana.id, 'always'));
    const r = await api('GET', edits, dana);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body, { versions: [], covered: true });
    assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
    assert.strictEqual(await audited(), 0, 'a participant\'s own read is not a staff read of someone else\'s chat');
    await cover.setMode(dana.id, 'never');
});

t.run();
