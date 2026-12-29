'use strict';
/**
 * What the global room holds back (server/chat/held-lines.js; the owner, 2026-12-26): a racist line looks sent and kept to
 * its writer, is in red for admins, who can let it through, and is not there for anybody else: not live, not in the
 * history, not in search, not announced to other services. Said in Global itself or in a streamer's room (automod, on unless
 * the streamer turns it off; there the streamer and their moderators see it in red), by a guest or a member, spelled any way.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');
const { hateful } = require('../server/chat/moderation-utils');

const t = suite('global held lines');
const word = ['k', 'y', 'k', 'e'].join('');          // built-in patterns, put together at run time
const stem = ['n', 'i', 'g', 'g'].join('');
const spelled = `-=- ${[...stem, 'e', 'r'].join(' ')} -=- ${[...stem, 'e', 'r'].join(' ')} -=-`;
let h, admin, owner, mod, bob, eve, streamer, chmod, channel;
const IP = { stranger: '198.51.100.1', guest: '198.51.100.2' };

const join = async (ip, user, room = {}) => {
    const ws = await h.ws({ ip, token: user && user.token });
    ws.sendJson({ type: 'join', ...room, ...(user ? { token: user.token } : {}) });
    await ws.next((m) => m.type === 'auth');
    return ws;
};
const history = async (user, ip) => (await (await fetch(`${h.base}/api/chat/global/history?limit=100`, { headers: { 'cf-connecting-ip': ip || '198.51.100.9', ...(user ? { authorization: `Bearer ${user.token}` } : {}) } })).json()).messages;
const has = (list, text) => list.find((m) => m.message === text);
const act = (user, id, what) => h.http('POST', `/api/chat/held/${id}`, { token: user && user.token, body: { do: what } });

t('boot', async () => {
    h = await boot();
    h.negMs = 20;
    streamer = h.addUser('hoststreamer', { subject: ids.newId('user'), role: 'streamer' });
    admin = h.addUser('theadmin', { subject: ids.newId('user'), role: 'admin' });
    owner = h.addUser('theowner', { subject: ids.newId('user'), role: 'admin', is_owner: 1 });
    mod = h.addUser('themod', { subject: ids.newId('user'), role: 'global_mod' });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    eve = h.addUser('eve', { subject: ids.newId('user') });
    chmod = h.addUser('chmodder', { subject: ids.newId('user') });
    for (const u of [streamer, admin, owner, mod, bob, eve, chmod]) await h.ctx.upsertUser(h.live.users.get(u.id));
    channel = h.addChannel(streamer.id, { moderators: [chmod.id] });
    await h.ctx.sync();
    await h.db.run('INSERT INTO channel_moderators (channel_id, user_id, added_by) VALUES (?, ?, ?)', [channel, chmod.id, streamer.id]);
});

t('the word check knows the ways round it, and leaves ordinary words alone', async () => {
    const n = `${stem}er`;
    const yes = [spelled, n + n, `xX${n}Xx`, [...n].join('.'), [...n].join('\u200b'), n.replace('i', '\u0456').replace('e', '\u0435'), [...n].map((c) => String.fromCodePoint(0x1f1e6 + c.charCodeAt(0) - 97)).join(' '),
        [...n].map((c) => String.fromCodePoint(0x1f170 + c.charCodeAt(0) - 97)).join(''), n.replace('i', '1').replace('e', '3'), `${n.replace('i', '*')} please`, `${n.slice(0, 3)} ${n.slice(3)}`, [...word, ...word].join(' '), '14/88', 'heil hitler', 'kill yourself', 'kys'];
    for (const x of yes) assert.ok(hateful(x), JSON.stringify(x));
    for (const x of ['snigger at that', 'niggardly', "here's pic of my cat", "it's pics of it", 'a maine coon cat', 'to go ok so', 'a white power cable', 'I went to Niger and Nigeria', 'a b c d e f g', 'gas the car up', '1488 viewers', 'raccoons are cool', 'spicy food', 'gg wp', 'kill the boss yourself', 'a fig tree', '\u043a\u043d\u0438\u0433\u0430']) assert.ok(!hateful(x), x);
});

let guestLine;
t('a guest\'s line in Global: sent to them as ever, red for an admin and the owner, nothing for anybody else, a global moderator included', async () => {
    const [stranger, guest, tab, a, o, m] = [await join(IP.stranger), await join(IP.guest), await join(IP.guest), await join('198.51.100.3', admin), await join('198.51.100.4', owner), await join('198.51.100.5', mod)];
    guest.sendJson({ type: 'chat', message: spelled });
    const own = await guest.next((x) => x.type === 'chat' && x.message === spelled);
    guestLine = own.id;
    assert.ok(own.id > 0 && !('held' in own), 'an id like any line has, and no word of it');
    assert.ok(!('held' in await tab.next((x) => x.type === 'chat' && x.message === spelled)), 'their other tab too');
    for (const ws of [a, o]) assert.deepStrictEqual((await ws.next((x) => x.type === 'chat' && x.message === spelled)).held, { why: 'word' });
    await h.settle(stranger);
    for (const ws of [stranger, m]) assert.ok(!ws.all.some((x) => JSON.stringify(x).includes(spelled)));
    assert.ok(!guest.all.some((x) => x.type === 'system' && /not sent|slur/i.test(x.message || '')), 'the writer is told nothing');
    const row = await h.db.get('SELECT held, is_deleted FROM chat_messages WHERE id = ?', [own.id]);
    assert.deepStrictEqual([row.held, Number(row.is_deleted)], ['word', 1], 'every other reader of the table takes it for a deleted line');
    const told = (await h.db.all("SELECT envelope FROM service_outbox WHERE envelope->>'event_type' = 'chat.message.created'")).filter((r) => r.envelope.payload.message_id === own.id);
    assert.strictEqual(told.length, 0, 'no other service hears of it');
    for (const ws of [stranger, guest, tab, a, o, m]) ws.close();
});

t('after a reload: there for its writer, red for an admin, gone for the rest; also when only what is new is asked for', async () => {
    assert.ok(!has(await history(null, IP.stranger), spelled) && !has(await history(bob), spelled) && !has(await history(mod), spelled));
    const own = has(await history(null, IP.guest), spelled);
    assert.ok(own && !('held' in own) && !Number(own.is_deleted), 'the writer finds it, unmarked');
    assert.deepStrictEqual(has(await history(admin), spelled).held, { why: 'word' });
    const since = async (user, ip) => (await fetch(`${h.base}/api/chat/global/history?after_id=${guestLine}&limit=50`, { headers: { 'cf-connecting-ip': ip, ...(user ? { authorization: `Bearer ${user.token}` } : {}) } })).json();
    assert.ok(!(await since(null, IP.guest)).deleted_ids.includes(guestLine), 'and is not told to take it away again');
    const page = await (await fetch(`${h.base}/`, { headers: { 'cf-connecting-ip': IP.stranger } })).text();
    assert.ok(!page.includes(spelled) && !page.includes('oc-held-bar'), 'nor on openvibe.chat\'s front page');
    const found = await (await fetch(`${h.base}/api/chat/global/search?q=${encodeURIComponent('n i g g')}`, { headers: { 'cf-connecting-ip': IP.stranger } })).json();
    assert.ok(!(found.messages || []).length, 'nor in search');
});

t('in a streamer\'s room the same: its writer sees it, the streamer, their moderator and staff see it in red, no viewer does, nor Global', async () => {
    const at = { channelUserId: streamer.id };
    const [w, viewer, host, helper, stranger, bobGlobal, a] = [await join('198.51.100.11', bob, at), await join('198.51.100.12', null, at), await join('198.51.100.15', streamer, at), await join('198.51.100.16', chmod, at),
        await join(IP.stranger), await join('198.51.100.13', bob), await join('198.51.100.14', admin)];
    const text = `the ${word}s again`;
    w.sendJson({ type: 'chat', message: text });
    const own = await w.next((x) => x.type === 'chat' && x.message === text);
    assert.ok(own.id && !('held' in own));
    for (const ws of [host, helper, a]) assert.deepStrictEqual((await ws.next((x) => x.type === 'chat' && x.message === text)).held, { why: 'word' });
    assert.ok(!('held' in await bobGlobal.next((x) => x.type === 'chat' && x.message === text)));
    await h.settle(viewer); await h.settle(stranger);
    for (const ws of [viewer, stranger]) assert.ok(!ws.all.some((x) => JSON.stringify(x).includes(word)));
    const room = async (user, ip) => (await (await fetch(`${h.base}/api/chat/channel/${streamer.id}/history`, { headers: { 'cf-connecting-ip': ip || '198.51.100.9', ...(user ? { authorization: `Bearer ${user.token}` } : {}) } })).json()).messages;
    assert.ok(!has(await room(null), text) && !has(await room(eve), text) && has(await room(bob), text) && !has(await room(bob), text).held, 'after a reload');
    assert.deepStrictEqual([has(await room(streamer), text).held, has(await room(chmod), text).held], [{ why: 'word' }, { why: 'word' }]);
    assert.ok(!has(await history(eve), text) && has(await history(bob), text) && has(await history(admin), text).held);
    // The streamer lets it through: in their room, not in Global.
    assert.strictEqual((await act(eve, own.id, 'show')).status, 403);
    assert.strictEqual((await act(streamer, own.id, 'show')).status, 200);
    await viewer.next((x) => x.type === 'chat' && x.message === text);
    assert.ok(has(await room(null), text) && !has(await history(eve), text));
    await h.settle(stranger);
    assert.ok(!stranger.all.some((x) => JSON.stringify(x).includes(word)));
    for (const ws of [w, viewer, host, helper, stranger, bobGlobal, a]) ws.close();
});

t('what the streamer says in their own room stands there; with automod off the room holds nothing; Global holds both', async () => {
    const at = { channelUserId: streamer.id };
    const [host, viewer, stranger] = [await join('198.51.100.17', streamer, at), await join('198.51.100.18', null, at), await join(IP.stranger)];
    host.sendJson({ type: 'chat', message: `he called me a ${word}` });
    await viewer.next((x) => x.type === 'chat' && x.message === `he called me a ${word}`);
    await h.setChannelSettings(channel, { automod_off: 1 });
    const v2 = await join('198.51.100.19', eve, at);
    v2.sendJson({ type: 'chat', message: `one more ${word}` });
    await viewer.next((x) => x.type === 'chat' && x.message === `one more ${word}`);
    await h.settle(stranger);
    assert.ok(!stranger.all.some((x) => JSON.stringify(x).includes(word)));
    // A reply to it keeps its quote in the room and loses it in Global.
    const parent = (await h.db.get('SELECT id FROM chat_messages WHERE message = ?', [`one more ${word}`])).id;
    await h.tick(1100);
    v2.sendJson({ type: 'chat', message: 'an answer to that', reply_to_id: parent });
    assert.ok((await viewer.next((x) => x.type === 'chat' && x.message === 'an answer to that')).reply_to);
    assert.ok(!(await stranger.next((x) => x.type === 'chat' && x.message === 'an answer to that')).reply_to);
    assert.ok(!has(await history(null, IP.stranger), 'an answer to that').reply_to);
    await h.setChannelSettings(channel, null);
    for (const ws of [host, viewer, stranger, v2]) ws.close();
});

t('an admin lets a line through: everybody has it from then on; only an admin can', async () => {
    const [stranger, a] = [await join(IP.stranger), await join('198.51.100.21', admin)];
    for (const who of [null, bob, mod]) assert.ok([401, 403].includes((await act(who, guestLine, 'show')).status));
    assert.ok(!has(await history(null, IP.stranger), spelled));
    const r = await act(admin, guestLine, 'show');
    assert.strictEqual(r.status, 200, r.text);
    assert.ok(!('held' in await stranger.next((x) => x.type === 'chat' && x.message === spelled)));
    assert.deepStrictEqual(await a.next((x) => x.type === 'chat_held').then((x) => [x.ids, x.why]), [[guestLine], null], 'the red goes');
    assert.ok(has(await history(null, IP.stranger), spelled) && !has(await history(admin), spelled).held);
    assert.strictEqual((await act(admin, guestLine, 'show')).status, 404, 'once');
    for (const ws of [stranger, a]) ws.close();
});

t('a line somebody lets through is read aloud then: once, in its writer\'s voice, and only while the channel is there to hear it', async () => {
    const chatServer = require('../server/chat/chat-server'), queue = require('../server/chat/audio-queue'), engine = require('../server/chat/tts-engine');
    const [enqueue, settings, said] = [queue.enqueue, engine.getTTSSettings, []];
    queue.enqueue = async (x) => { said.push(x); return { queued: true, id: said.length }; };
    engine.getTTSSettings = () => ({ ...settings(), enabled: true });
    try {
        const dora = h.addUser('dora', { subject: ids.newId('user') });
        await h.ctx.upsertUser(h.live.users.get(dora.id));
        const stream = h.addStream(streamer.id, channel);
        await h.ctx.sync();
        const ws = await join('198.51.100.40', dora, { streamId: stream });
        const say = async (message) => { await new Promise((r) => setTimeout(r, 1100)); ws.sendJson({ type: 'chat', message }); return (await ws.next((m) => m.type === 'chat' && m.message === message)).id; };
        const aloud = (id) => said.filter((x) => x.dedupeKey === `tts:m${id}`);
        const settle = () => new Promise((r) => setTimeout(r, 60));
        await say('an ordinary line');
        const first = await say(`well ${word} then`);
        await settle();
        assert.strictEqual(said.length, 1, 'the ordinary line is read, the held one is not');
        assert.strictEqual((await act(admin, first, 'show')).status, 200);
        await settle();
        assert.strictEqual(aloud(first).length, 1, 'read when it is let through');
        const [x] = aloud(first);
        assert.deepStrictEqual([x.kind, x.streamId, x.identityKey, x.payload.text, x.payload.username], ['tts', stream, 'user:dora', `well ${word} then`, said[0].payload.username], 'as it would have been: its room, its voice, its words');
        assert.strictEqual((await act(admin, first, 'show')).status, 404);
        await settle();
        assert.strictEqual(aloud(first).length, 1, 'once');

        // Chat started again in between: the line is put together from what is stored.
        const second = await say(`and ${word} again`);
        chatServer.heldSpeech.clear();
        assert.strictEqual((await act(streamer, second, 'show')).status, 200);
        await settle();
        assert.deepStrictEqual(aloud(second).map((y) => [y.identityKey, y.payload.text]), [['user:dora', `and ${word} again`]], 'the streamer lets it through: read as well');

        // Deleted, or let through hours later: nothing is read.
        const third = await say(`no ${word}`), fourth = await say(`old ${word}`);
        assert.strictEqual((await act(admin, third, 'delete')).status, 200);
        await h.db.run("UPDATE chat_messages SET timestamp = ? WHERE id = ?", [new Date(Date.now() - 2 * 3600000).toISOString(), fourth]);
        assert.strictEqual((await act(admin, fourth, 'show')).status, 200);
        await settle();
        assert.deepStrictEqual([aloud(third).length, aloud(fourth).length], [0, 0]);
        ws.close();
    } finally { queue.enqueue = enqueue; engine.getTTSSettings = settings; }
});

t('who keeps trying is held for an hour, whatever they say; deleting a held line works for its writer', async () => {
    const [stranger, e, a] = [await join(IP.stranger), await join('198.51.100.31', eve), await join('198.51.100.32', admin)];
    for (const n of [2, 3]) { e.sendJson({ type: 'chat', message: `${word} ${n}` }); await e.next((x) => x.type === 'chat' && x.message === `${word} ${n}`); await h.tick(1100); }
    e.sendJson({ type: 'chat', message: 'so what do you all think' });
    const line = await e.next((x) => x.type === 'chat' && x.message === 'so what do you all think');
    assert.deepStrictEqual((await a.next((x) => x.type === 'chat' && x.id === line.id)).held, { why: 'sender' });
    await h.settle(stranger);
    assert.ok(!stranger.all.some((x) => x.type === 'chat'));
    assert.ok(has(await history(eve), 'so what do you all think') && !has(await history(bob), 'so what do you all think'));
    // In a streamer's room too; the streamer lets it through there, and Global still holds it, words that say nothing and all.
    const inRoom = await join('198.51.100.33', eve, { channelUserId: streamer.id });
    inRoom.sendJson({ type: 'chat', message: 'hello from the room' });
    const mild = await inRoom.next((x) => x.type === 'chat' && x.message === 'hello from the room');
    const kept = async () => (await h.db.get('SELECT held, is_deleted FROM chat_messages WHERE id = ?', [mild.id]));
    assert.deepStrictEqual([(await kept()).held, Number((await kept()).is_deleted)], ['sender', 1]);
    assert.strictEqual((await act(streamer, mild.id, 'show')).status, 200);
    assert.deepStrictEqual([(await kept()).held, Number((await kept()).is_deleted)], ['room-sender', 0]);
    assert.ok(!has(await history(bob), 'hello from the room') && has(await history(admin), 'hello from the room').held.why === 'sender', 'Global goes on holding it');
    inRoom.close();
    assert.strictEqual((await h.http('DELETE', `/api/chat/messages/${line.id}`, { token: eve.token })).status, 200);
    assert.ok(!has(await history(eve), 'so what do you all think') && !has(await history(admin), 'so what do you all think'));
    for (const ws of [stranger, e, a]) ws.close();
});

t('a long line is read in pieces and once: found wherever the word stands, no word cut into another, a flood of signs costs nothing', async () => {
    const { hateful } = require('../server/chat/moderation-utils'), fill = 'a quiet word about the weather and the boats '.repeat(60);
    assert.deepStrictEqual([fill, `${fill}${word}`, `${fill}${word} ${fill}`, `${fill}${word.split('').join(' ')} ${fill}`].map(hateful), [false, true, true, true]);
    assert.ok(!Array.from({ length: 40 }, (_, i) => hateful(`${'x '.repeat(i)}${'spicy food and raccoon photos '.repeat(120)}`)).includes(true), 'a piece ends between words');
    const took = (text) => { const at = process.hrtime.bigint(); hateful(text); return Number(process.hrtime.bigint() - at) / 1e6; };
    for (const flood of ['a.'.repeat(3000), 'n'.repeat(6000), 'niiigg'.repeat(1000)]) { took(flood); assert.ok(took(flood) < 5, 'and the same line is not read again'); assert.ok(took(`${flood}!`) < 250, `${flood.slice(0, 6)}…`); }
});

t.run(async () => { if (h) await h.close(); });
