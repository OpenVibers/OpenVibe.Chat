'use strict';
/**
 * Unlisted streams stay out of OpenVibe.Chat's public places (12-24 03:22: https://openvibe.chat/ said "1 stream live
 * now" and listed Alex's unlisted slot under "The busiest this week"). Live says on every stream and slot row whether it
 * is unlisted (Live #1887); a row without the field (an older Live, a row copied before migration 0130) is listed.
 * With Live's rows through the stub:
 *   - the copy keeps the field, and a row without it reads as listed;
 *   - the home's live count, its stream chats (the page and the signed-in rows) and its busiest list leave out a stream
 *     that is unlisted itself or on an unlisted slot, and the lines said in it;
 *   - a Global go-live card for an unlisted stream is not sent, not in a read and not in a delta; a slot made unlisted
 *     while live takes its card down on open pages when the stream changes;
 *   - a chat's list of the channel's live slots names an unlisted slot only to a reader already in it;
 *   - a line said in an unlisted stream stays out of Global: not forwarded to its sockets, not in a page, a delta, a
 *     search, a reply's quote or the server-rendered page; a reader that had it before its slot was made unlisted
 *     drops it at the next delta; a failed check sends nothing (a line or a go-live card).
 *   node test/unlisted-streams.test.js
 */
const assert = require('assert');
const { boot, suite, sqliteNow } = require('./helpers');

const t = suite('unlisted-streams');
const LIVE = 'https://openvibe.live';
let h, db, home, globalRoom;
let open, quiet, slotOnly, older, both, bothListed, bothHidden;

const post = (body) => h.http('POST', '/internal/chat/messages', { body, token: h.serviceToken(['chat.message.send']) });
const goLive = async (name, streamId) => {
    const r = await post({ key: `live:link:${streamId}:global`, user_id: null, username: 'OpenVibe.Live', message_type: 'system', is_global: true,
        message: `\u{1F534} ${name} is live. Share the stream: ${LIVE}/@${name}`,
        metadata: { kind: 'live_link', url: `${LIVE}/@${name}`, thumb: `${LIVE}/api/thumbnails/first-${streamId}.jpg`, name, username: name, title: 'Live now' } });
    assert.strictEqual(r.status, 200, r.text);
    return r.body.id;
};
const lines = async (streamId, ownerId, n) => {
    for (let i = 0; i < n; i++) {
        await db.run(`INSERT INTO chat_messages (stream_id, channel_user_id, user_id, username, message, message_type, is_global, timestamp)
            VALUES (?, ?, NULL, 'guest', ?, 'chat', 0, ?)`, [streamId, ownerId, `line ${i}`, sqliteNow(-60e3)]);
    }
};
const homePage = async () => { home._reset(); return await (await fetch(`${h.base}/`)).text(); };
const history = async (q = '') => (await h.http('GET', `/api/chat/global/history${q}`)).body;
const live = (id) => h.live.streams.get(id);

t('boot: five channels live, three of them unlisted in some way', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    db = require('../server/db/database');
    home = require('../server/web/home');
    const user = (name) => { const u = h.addUser(name, { role: 'streamer' }); return { u, c: h.addChannel(u.id) }; };
    const a = user('openone'), b = user('quietone'), c = user('slotone'), d = user('olderone'), e = user('twoslots');
    open = { user: a.u, id: h.addStream(a.u.id, a.c, { title: 'Open stream' }) };
    live(open.id).unlisted = 0;
    // Unlisted itself (kept unlisted by Live), on no slot.
    quiet = { user: b.u, id: h.addStream(b.u.id, b.c, { title: 'Quiet stream' }) };
    live(quiet.id).unlisted = 1;
    // On an unlisted slot; the stream row says nothing (as before Live #1887).
    slotOnly = { user: c.u, id: h.addStream(c.u.id, c.c, { title: 'Slot stream', managed: { id: 71, slug: 'secret-slot', title: 'Secret', unlisted: 1 } }) };
    // An older Live: no field anywhere.
    older = { user: d.u, id: h.addStream(d.u.id, d.c, { title: 'Older stream' }) };
    // One channel, two live slots: a listed one and an unlisted one.
    both = e.u;
    bothListed = h.addStream(e.u.id, e.c, { title: 'Main', managed: { id: 81, slug: 'main', title: 'Main', unlisted: 0 } });
    bothHidden = h.addStream(e.u.id, e.c, { title: 'Back room', managed: { id: 82, slug: 'back-room', title: 'Back room', unlisted: 1 } });
    live(bothListed).unlisted = 0;
    live(bothHidden).unlisted = 1;
    await h.ctx.sync();
    globalRoom = await h.ws();
    globalRoom.sendJson({ type: 'join' });
    await globalRoom.next((m) => m.type === 'auth');
});

t('the copy keeps what Live says, and a missing value is listed', async () => {
    const row = async (id) => await db.get('SELECT unlisted FROM ctx_streams WHERE id = ?', [id]);
    assert.strictEqual(Number((await row(quiet.id)).unlisted), 1);
    assert.strictEqual(Number((await row(open.id)).unlisted), 0);
    assert.strictEqual((await row(older.id)).unlisted, null, 'no field: NULL');
    assert.strictEqual(Number((await db.get('SELECT unlisted FROM ctx_managed_streams WHERE id = 71')).unlisted), 1);
    const listed = async (id) => Number((await db.get(`SELECT CASE WHEN ${h.ctx.listedSql('s', 'ms')} THEN 1 ELSE 0 END AS v FROM ctx_streams s
        LEFT JOIN ctx_managed_streams ms ON ms.id = s.managed_stream_id WHERE s.id = ?`, [id])).v);
    assert.deepStrictEqual([await listed(open.id), await listed(older.id), await listed(quiet.id), await listed(slotOnly.id)], [1, 1, 0, 0]);
});

t('the home: the live count, the stream chats and the busiest list leave unlisted streams out', async () => {
    await lines(quiet.id, quiet.user.id, 9);       // busy, but only in its unlisted stream
    await lines(slotOnly.id, slotOnly.user.id, 6);
    await lines(open.id, open.user.id, 4);
    await lines(bothHidden, both.id, 7);           // the two-slot channel's lines: only in its unlisted slot
    const page = await homePage();
    assert.match(page, /<dt>streams live now<\/dt><dd>3<\/dd>/, 'openone, olderone and the listed slot of twoslots');
    for (const name of ['openone', 'olderone', 'twoslots']) assert.ok(page.includes(`${LIVE}/@${name}"`), `${name} is listed`);
    for (const name of ['quietone', 'slotone']) assert.ok(!page.includes(`@${name}`), `${name} is not on the page`);
    for (const title of ['Quiet stream', 'Slot stream', 'Back room']) assert.ok(!page.includes(title), `${title} is not named`);
    const a = await home.activity();
    const two = a.streams.find((s) => s.username === 'twoslots');
    assert.strictEqual(two.messages, 0, 'the lines of the unlisted slot are not counted for the channel');
    assert.strictEqual(two.title, 'Main');
    assert.strictEqual(a.streams.find((s) => s.username === 'openone').messages, 4);
    // The signed-in rows are the same list.
    const rows = home.sections(a, { app: true }).streams;
    assert.ok(rows.includes('@openone') && !rows.includes('@quietone') && !rows.includes('@slotone'));
    // When the slot is listed again, its stream and its lines come back.
    h.live.managed.get(71).unlisted = 0;
    await h.ctx.sync();
    const back = await homePage();
    assert.match(back, /<dt>streams live now<\/dt><dd>4<\/dd>/);
    assert.ok(back.includes(`${LIVE}/@slotone"`), 'slotone is listed again');
    h.live.managed.get(71).unlisted = 1;
    await h.ctx.sync();
});

t('Global: a go-live card for an unlisted stream is not sent, not read and not in a delta', async () => {
    const before = globalRoom.all.length;
    const hidden = await goLive('quietone', quiet.id);
    const shown = await goLive('openone', open.id);
    await globalRoom.next((m) => (m.id === shown || (m.message && m.message.id === shown)) && m.type !== 'live-card');
    const heard = globalRoom.all.slice(before).filter((m) => m.type !== 'live-card' && m.type !== 'delete-messages');
    assert.ok(!heard.some((m) => m.id === hidden || (m.message && m.message.id === hidden)), 'the unlisted card was never sent');
    const out = await history();
    assert.ok(!out.messages.some((m) => m.id === hidden), 'not in a read');
    assert.strictEqual(out.messages.find((m) => m.id === shown).live_card.live, true, 'a listed card is live');
    const delta = await history(`?after_id=${hidden - 1}`);
    assert.ok(!delta.messages.some((m) => m.id === hidden) && !(delta.live_cards || []).some((m) => m.id === hidden), 'not in a delta');
    assert.ok((delta.live_cards || []).some((m) => m.id === shown));
    const page = await homePage();
    assert.ok(!page.includes(`data-id="${hidden}"`), 'not on the server-rendered Global');
});

t('Global: when the check of a go-live card fails, the card is not sent', async () => {
    const all = db.get;
    db.get = async (sql, params) => { if (/unlisted/.test(sql)) throw new Error('fixture: read failed'); return all(sql, params); };
    const before = globalRoom.all.length;
    let card;
    try { card = await goLive('slotone', slotOnly.id); } finally { db.get = all; }
    const tick = await post({ key: `unlisted:tick:${process.pid}-${Date.now()}`, user_id: null, username: 'OpenVibe', message: 'tick', is_global: true });
    await globalRoom.next((m) => m.id === tick.body.id);
    assert.ok(!globalRoom.all.slice(before).some((m) => (m.id === card || (m.message && m.message.id === card)) && m.type !== 'delete-messages'),
        'a failed check is not "listed"');
    assert.ok(!(await history('?limit=47')).messages.some((m) => m.id === card), 'and reads leave it out');
});

t('a slot made unlisted while live: its card leaves reads, and open pages take it down when the stream changes', async () => {
    const card = await goLive('twoslots', bothListed);
    assert.ok((await history()).messages.some((m) => m.id === card));
    h.live.managed.get(81).unlisted = 1;
    live(bothListed).unlisted = 1;
    await h.ctx.sync();
    assert.ok(!(await history()).messages.some((m) => m.id === card), 'the card is left out once the slot is unlisted');
    Object.assign(live(bothListed), { is_live: 0, ended_at: sqliteNow() });
    const down = globalRoom.next((m) => m.type === 'delete-messages' && (m.ids || []).includes(card), 5000);
    await h.ctx.sync();
    await down;
    assert.ok(!globalRoom.all.some((m) => m.type === 'live-card' && m.message && m.message.id === card && m.message.live_card && m.message.live_card.live === false),
        'no "was live" card for it either');
    // Back to listed for the next test.
    h.live.managed.get(81).unlisted = 0;
    Object.assign(live(bothListed), { is_live: 1, ended_at: null, unlisted: 0 });
    await h.ctx.sync();
});

t('a chat names an unlisted live slot only to a reader already in it', async () => {
    const slugs = (r) => (r.body.liveSlots || []).map((s) => s.slug).sort();
    const listedChat = await h.http('GET', `/api/chat/${bothListed}/history?limit=5`);
    assert.strictEqual(listedChat.status, 200, listedChat.text);
    assert.deepStrictEqual(slugs(listedChat), ['main'], 'the listed slot\'s readers are not told of the back room');
    assert.deepStrictEqual(slugs(await h.http('GET', `/api/chat/${bothHidden}/history?limit=5`)), ['back-room', 'main'], 'the back room\'s own readers see both');
    assert.deepStrictEqual(slugs(await h.http('GET', `/api/chat/channel/${both.id}/history?limit=5`)), ['main'], 'the channel page lists the listed slot only');
});

t('Global: a line said in an unlisted stream is not forwarded, not read, not found and not quoted; a listed one is', async () => {
    const RUN = `${process.pid}-${Date.now()}`;
    let n = 0;
    const say = async (streamId, message) => {
        const r = await post({ key: `unlisted:line:${RUN}:${++n}`, stream_id: streamId, username: 'guest', message, mirror: true });
        assert.strictEqual(r.status, 200, r.text);
        return r.body.id;
    };
    const before = globalRoom.all.length;
    const hidden = await say(bothHidden, 'whisper in the back room');
    const quietLine = await say(quiet.id, 'whisper on no slot');
    const shown = await say(bothListed, 'hello from the main room');
    await globalRoom.next((m) => m.type === 'chat' && m.id === shown);
    const heard = globalRoom.all.slice(before);
    assert.ok(!heard.some((m) => m.id === hidden || m.id === quietLine), 'the unlisted lines were not forwarded to Global');
    // The frames Global hears about a line (a translation, a badge) stay in the stream's room too.
    const mark = globalRoom.all.length;
    await h.chatServer.forwardToGlobal(bothHidden, { type: 'chat_translation', id: hidden, text: 'back room words' });
    await h.chatServer.forwardToGlobal(bothListed, { type: 'chat_translation', id: shown, text: 'main room words' });
    await globalRoom.next((m) => m.type === 'chat_translation' && m.id === shown);
    assert.ok(!globalRoom.all.slice(mark).some((m) => m.id === hidden), 'no follow-up frame of an unlisted line');
    const ids = (out) => out.messages.map((m) => m.id);
    const page = await history();
    assert.ok(ids(page).includes(shown) && !ids(page).includes(hidden) && !ids(page).includes(quietLine), 'not in a Global page');
    const delta = await history(`?after_id=${hidden - 1}`);
    assert.ok(ids(delta).includes(shown) && !ids(delta).includes(hidden) && !ids(delta).includes(quietLine), 'not in a Global delta');
    assert.ok(!page.messages.some((m) => m.source_slug === 'back-room' || m.source_stream_title === 'Back room'), 'the slot is not named');
    const found = (await h.http('GET', '/api/chat/global/search?q=whisper')).body;
    assert.deepStrictEqual(found.messages.map((m) => m.id), [], 'not found by Global search');
    const historyStore = require('../server/chat/history-store');
    assert.strictEqual(await historyStore.shownInGlobal(hidden), null, 'a Global reply cannot quote it');
    assert.strictEqual(Number((await historyStore.shownInGlobal(shown)).id), shown);
    const ssr = await homePage();
    assert.ok(!ssr.includes('whisper') && ssr.includes('hello from the main room'), 'not on the server-rendered Global');
    // The stream's own room still has it.
    assert.ok(ids((await h.http('GET', `/api/chat/${bothHidden}/history?limit=50`)).body).includes(hidden));
    // The slot is made unlisted after a Global reader had its line: the reader's next delta takes it down.
    h.live.managed.get(81).unlisted = 1;
    live(bothListed).unlisted = 1;
    await h.ctx.sync();
    const away = await history(`?after_id=${shown}`);
    assert.ok((away.deleted_ids || []).includes(shown), 'a reader that had it drops it');
    assert.ok(!ids(await history('?limit=49')).includes(shown), 'and a fresh page leaves it out (past the 2 s page memo)');
    h.live.managed.get(81).unlisted = 0;
    live(bothListed).unlisted = 0;
    await h.ctx.sync();
    assert.ok(ids(await history('?limit=48')).includes(shown), 'listed again, it is back');
    // A failed check is not "listed": the line stays out of Global.
    const all = db.get;
    db.get = async (sql, params) => { if (/unlisted/.test(sql)) throw new Error('fixture: read failed'); return all(sql, params); };
    try {
        const mark2 = globalRoom.all.length;
        const later = await say(bothHidden, 'whisper while the copy fails');
        db.get = all;
        const after = await say(bothListed, 'main room once the copy answers');
        await globalRoom.next((m) => m.type === 'chat' && m.id === after);
        assert.ok(!globalRoom.all.slice(mark2).some((m) => m.id === later), 'a failed read forwards nothing');
    } finally { db.get = all; }
});

t.run(async () => {
    if (globalRoom) globalRoom.close();
    if (h) await h.close();
});
