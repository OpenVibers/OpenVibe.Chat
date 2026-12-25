'use strict';
/**
 * A Global "is live" card turns into the past when its stream ends (12-23, the owner on openvibe.live/chat: "finditfixit
 * is live · Live now 21:13" stood above "Saved broadcast 21:28" of the same stream an hour and more later). With the
 * lines Live really sends (live-global.js, vod-notify.js) through Chat's ingress, and Live's streams through the stub:
 *   - ends while open: the open page hears a live-card frame; the card reads "<name> was live · 15 min", no LIVE,
 *     and with no recording kept its button leads to the channel;
 *   - already over on load: the first page and the history API draw it ended; a reader back from a socket gap hears
 *     it in the delta; an old line (a live frame for its picture) is read the same way;
 *   - ends and starts again: a resumed part with no card of its own makes the card live again, and its end ends it
 *     again, counted from the first part; a new broadcast with its own card ends the old card and is live itself;
 *   - the recording said within minutes joins the card (one card, its button the recording, the Global line never
 *     sent alone); said later it stays its own card, and the ended card still leads to it;
 *   - a card whose stream Chat does not know stays as Live posted it (unknown is never "ended").
 *   node test/global-live-card-ended.test.js
 */
const assert = require('assert');
const { boot, suite, sqliteNow } = require('./helpers');

const t = suite('global-live-card-ended');
let h, globalRoom, eventOf, cardHtml;
const LIVE = 'https://openvibe.live';
const post = (body) => h.http('POST', '/internal/chat/messages', { body, token: h.serviceToken(['chat.message.send']) });
const history = async (q = '') => (await h.http('GET', `/api/chat/global/history${q}`)).body;
const goLive = async (name, streamId, { thumb = `${LIVE}/api/thumbnails/first-${streamId}.jpg` } = {}) => {
    const r = await post({ key: `live:link:${streamId}:global`, user_id: null, username: 'OpenVibe.Live', message_type: 'system', is_global: true,
        message: `\u{1F534} ${name} is live. Share the stream: ${LIVE}/@${name}`,
        metadata: { kind: 'live_link', url: `${LIVE}/@${name}`, thumb, name, username: name, title: 'Fixing a lamp', roster_note: 'not public' } });
    assert.strictEqual(r.status, 200, r.text);
    return r.body.id;
};
const recording = async (name, streamId, userId, vodId, { channel = true } = {}) => {
    const meta = { kind: 'vod_link', url: `${LIVE}/vod/${vodId}`, vod_id: vodId, title: 'Fixing a lamp', name, duration: 1500, thumbnail_url: `https://openvibe.media/t/vod-${vodId}.jpg` };
    const line = { user_id: null, username: 'OpenVibe.Live', message_type: 'system', metadata: meta, message: `\u{1F4FC} ${name} saved a broadcast: “Fixing a lamp” (25 min) at ${meta.url}` };
    if (channel) assert.strictEqual((await post({ ...line, stream_id: streamId, channel_user_id: userId, key: `vod:link:${vodId}` })).status, 200);
    const g = await post({ ...line, is_global: true, key: `vod:link:${vodId}:global` });
    assert.strictEqual(g.status, 200, g.text);
    return g.body.id;
};
const setStream = (id, patch) => Object.assign(h.live.streams.get(id), patch);
// The next live-card frame for a card that was worked out at or after `since`.
const heard = (id, since, pred = () => true) => globalRoom.next((m) => m.type === 'live-card' && m.message && m.message.id === id
    && m.message.live_card && m.message.live_card.checked_at >= since && pred(m), 5000);
const rowOf = (out, id) => out.messages.find((m) => m.id === id);

let fix, fixChannel, s1, card1;
t('boot: a streamer live, the go-live card in Global', async () => {
    h = await boot();
    ({ eventOf, cardHtml } = require('../server/web/event-cards'));
    fix = h.addUser('finditfixit', { role: 'streamer' });
    fixChannel = h.addChannel(fix.id);
    s1 = h.addStream(fix.id, fixChannel, { title: 'Fixing a lamp' });
    setStream(s1, { started_at: sqliteNow(-15 * 60e3 - 2000) });
    await h.ctx.sync();
    globalRoom = await h.ws();
    globalRoom.sendJson({ type: 'join' });
    await globalRoom.next((m) => m.type === 'auth');
    card1 = await goLive('finditfixit', s1);
    const row = rowOf(await history(), card1);
    assert.strictEqual(row.live_card.live, true, 'live while its stream is');
    assert.strictEqual(eventOf(row).kind, 'live');
    assert.ok(cardHtml(eventOf(row)).includes('>LIVE<'));
});

t('ends while open: the page hears it, the card is of the past, no recording kept → the channel', async () => {
    const since = Date.now();
    setStream(s1, { is_live: 0, ended_at: sqliteNow() });
    await h.ctx.sync();
    const f = await heard(card1, since, (m) => m.message.live_card.live === false);
    const st = f.message.live_card;
    assert.ok(Math.abs(st.seconds - 900) <= 5, `ran 15 minutes (${st.seconds})`);
    assert.strictEqual(st.url, null, 'no recording yet');
    assert.ok(String(f.message.metadata).includes('live_link') && !String(f.message.metadata).includes('roster_note'), 'the frame carries the public metadata only');
    const ev = eventOf(f.message);
    assert.strictEqual(ev.title, 'finditfixit was live · 15 min');
    assert.strictEqual(ev.kick, 'Ended');
    assert.strictEqual(ev.url, `${LIVE}/@finditfixit`);
    assert.strictEqual(ev.action, 'Visit channel');
    const html = cardHtml(ev);
    assert.ok(!html.includes('oc-ev-live') && !html.includes('oc-ev--live'), 'no red LIVE badge');
});

t('already over on load: the first page, the history API, a reconnect delta and an old line', async () => {
    assert.strictEqual(rowOf(await history(), card1).live_card.live, false);
    const page = await (await fetch(h.base + '/')).text();
    const at = page.indexOf(`data-id="${card1}"`);
    assert.ok(at > 0, 'the card is on the first page');
    const li = page.slice(at, page.indexOf('</li>', at));
    assert.ok(li.includes('finditfixit was live · 15 min') && li.includes('Visit channel') && !li.includes('oc-ev-live'), li);
    const delta = await history(`?after_id=${card1}`);
    const back = (delta.live_cards || []).find((m) => m.id === card1);
    assert.ok(back && back.live_card.live === false, 'a reader whose socket was away hears the end in its delta');
    // A line saved before 12-16 named a live frame for its picture; it is the same stream's card.
    const db = require('../server/db/database');
    const old = Number((await db.saveChatMessage({ user_id: null, username: 'OpenVibe.Live', message_type: 'system', is_global: true, message: '\u{1F534} finditfixit is live.',
        metadata: { kind: 'live_link', url: `${LIVE}/@finditfixit`, thumb: `${LIVE}/api/thumbnails/stream-${s1}-1734.jpg` } })).lastInsertRowid);
    assert.strictEqual(rowOf(await history(), old).live_card.live, false);
    await db.run('UPDATE chat_messages SET is_deleted = 1 WHERE id = ?', [old]);
});

let s2;
t('ends and starts again: a resumed part keeps the card; a new broadcast with its own card ends it', async () => {
    let since = Date.now();
    s2 = h.addStream(fix.id, fixChannel, { title: 'Fixing a lamp' });
    setStream(s2, { started_at: sqliteNow() });
    await h.ctx.sync();
    await heard(card1, since, (m) => m.message.live_card.live === true);
    assert.strictEqual(rowOf(await history(), card1).live_card.live, true, 'a resume within half an hour, no card of its own: live again');
    since = Date.now();
    setStream(s2, { is_live: 0, ended_at: sqliteNow(5 * 60e3) });
    await h.ctx.sync();
    const f = await heard(card1, since, (m) => m.message.live_card.live === false);
    assert.ok(Math.abs(f.message.live_card.seconds - 20 * 60) <= 5, `counted from the first part (${f.message.live_card.seconds})`);
    // A new broadcast: its stream starts (for a minute the old card is live again), then Live gives it a card of its own.
    const s3 = h.addStream(fix.id, fixChannel, { title: 'A new lamp' });
    setStream(s3, { started_at: sqliteNow() });
    await h.ctx.sync();
    since = Date.now();
    const card3 = await goLive('finditfixit', s3);
    await heard(card1, since, (m) => m.message.live_card.live === false);
    const out = await history();
    assert.strictEqual(rowOf(out, card1).live_card.live, false, 'the old card stays in the past');
    assert.strictEqual(rowOf(out, card3).live_card.live, true, 'the new one is live');
    setStream(s3, { is_live: 0, ended_at: sqliteNow(7 * 60e3) });
    await h.ctx.sync();
    // Back more than half an hour after the end, with no card (Live's hour was full): a new broadcast, the old card stays ended.
    const late = h.addUser('backlater', { role: 'streamer' });
    const lateChannel = h.addChannel(late.id);
    const b1 = h.addStream(late.id, lateChannel);
    setStream(b1, { started_at: sqliteNow(-90 * 60e3), is_live: 0, ended_at: sqliteNow(-40 * 60e3) });
    await h.ctx.sync();
    const lateCard = await goLive('backlater', b1);
    setStream(h.addStream(late.id, lateChannel), { started_at: sqliteNow() });
    await h.ctx.sync();
    assert.strictEqual(rowOf(await history(), lateCard).live_card.live, false, 'forty minutes on is not a resume');
});

t('the recording said within minutes joins the card; said later it stands alone, the card still leads to it', async () => {
    const alex = h.addUser('alexrec', { role: 'streamer' });
    const r1 = h.addStream(alex.id, h.addChannel(alex.id));
    setStream(r1, { started_at: sqliteNow(-25 * 60e3) });
    await h.ctx.sync();
    const card = await goLive('alexrec', r1);
    setStream(r1, { is_live: 0, ended_at: sqliteNow(-60e3) });
    await h.ctx.sync();
    const since = Date.now();
    const vod = await recording('alexrec', r1, alex.id, 77);
    const f = await heard(card, since, (m) => m.message.live_card.url === `${LIVE}/vod/77`);
    assert.deepStrictEqual(f.joined, [vod], 'the open page drops the line it joined');
    await h.sleep(300);
    assert.ok(!globalRoom.all.some((m) => m.type === 'chat' && m.id === vod), 'the Global recording line is never sent alone');
    const out = await history();
    assert.ok(!rowOf(out, vod), 'one card on load too');
    const ev = eventOf(rowOf(out, card));
    assert.deepStrictEqual([ev.url, ev.action, ev.thumb, ev.badge, ev.title], [`${LIVE}/vod/77`, 'Watch again', 'https://openvibe.media/t/vod-77.jpg', '25m', 'alexrec was live · 24 min']);

    const late = h.addUser('latecut', { role: 'streamer' });
    const l1 = h.addStream(late.id, h.addChannel(late.id));
    setStream(l1, { started_at: sqliteNow(-60 * 60e3) });
    await h.ctx.sync();
    const lateCard = await goLive('latecut', l1);
    setStream(l1, { is_live: 0, ended_at: sqliteNow(-30 * 60e3) });
    await h.ctx.sync();
    const lateVod = await recording('latecut', l1, late.id, 78);
    await globalRoom.next((m) => m.type === 'chat' && m.id === lateVod);
    const lateOut = await history();
    assert.ok(rowOf(lateOut, lateVod), 'said half an hour after the end, it is its own card');
    assert.strictEqual(eventOf(rowOf(lateOut, lateCard)).url, `${LIVE}/vod/78`);
});

t('a card a moderator removed is never sent again, and its recording then stands alone', async () => {
    const gone = h.addUser('gonecard', { role: 'streamer' });
    const g1 = h.addStream(gone.id, h.addChannel(gone.id));
    setStream(g1, { started_at: sqliteNow(-20 * 60e3) });
    await h.ctx.sync();
    const card = await goLive('gonecard', g1);
    const del = await h.http('POST', '/internal/chat/moderation', { token: h.serviceToken(['chat.moderation.write']),
        body: { key: `mod:del:${card}`, action: 'delete-message', id: card, deleted_by: 'staff' } });
    assert.strictEqual(del.status, 200, del.text);
    const since = Date.now();
    setStream(g1, { is_live: 0, ended_at: sqliteNow(-60e3) });
    await h.ctx.sync();
    const vod = await recording('gonecard', g1, gone.id, 79);
    await globalRoom.next((m) => m.type === 'chat' && m.id === vod);
    assert.ok(!globalRoom.all.some((m) => m.type === 'live-card' && m.message.id === card && m.message.live_card.checked_at >= since), 'no frame for it');
    assert.ok(rowOf(await history(), vod), 'the recording is its own card');
});

t('a failed state read is not "ended": the card stays as posted and the page still answers', async () => {
    const db = require('../server/db/database');
    const all = db.all;
    db.all = async (sql, params) => { if (/FROM ctx_streams s\s+LEFT JOIN ctx_managed_streams ms ON ms\.id = s\.managed_stream_id WHERE s\.id IN/.test(sql)) throw new Error('fixture: read failed'); return all(sql, params); };
    try {
        const r = await h.http('GET', '/api/chat/global/history');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(rowOf(r.body, card1).live_card, undefined);
        assert.strictEqual(eventOf(rowOf(r.body, card1)).kind, 'live');
    } finally { db.all = all; }
    assert.strictEqual(rowOf(await history(), card1).live_card.live, false);
});

t('unknown is never ended: a card whose stream Chat does not know stays as Live posted it', async () => {
    const card = await goLive('ghost', 99999);
    const row = rowOf(await history(), card);
    assert.strictEqual(row.live_card, undefined);
    assert.strictEqual(eventOf(row).kind, 'live');
});

t.run(async () => {
    if (globalRoom) globalRoom.close();
    if (h) await h.close();
});
