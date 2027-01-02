'use strict';
/**
 * Anti-Slur Nudge (server/chat/held-lines.js; the owner, 2026-12-29: "thats how slur nudge should work instead of having the
 * pop up", "this shit should only be for anti slur nudge"). In the room of a streamer who turned it on, a line with such words
 * looks sent and kept to its writer, is in red for the streamer and their moderators, who can let it through, and is not
 * there for anybody else: not live, not in the history, not in search, not in Global, not announced to other services; by a
 * guest or a member, spelled any way. Everywhere else, Global included, such a line is a line like any other. What nobody may
 * say is held in every room.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');
const { hateful } = require('../server/chat/moderation-utils');

const t = suite('global held lines');
const word = ['k', 'y', 'k', 'e'].join('');          // built-in patterns, put together at run time
const stem = ['n', 'i', 'g', 'g'].join('');
// Not one of the built-in categories a streamer can switch off, and held as well.
const mean = ['w', 'e', 't', 'b', 'a', 'c', 'k'].join('');
const NUDGE = { slur_filter_enabled: 1 };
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
    await h.setChannelSettings(channel, NUDGE);
});

t('the word check knows the ways round it, and leaves ordinary words alone', async () => {
    const n = `${stem}er`;
    const yes = [spelled, n + n, `xX${n}Xx`, [...n].join('.'), [...n].join('\u200b'), n.replace('i', '\u0456').replace('e', '\u0435'), [...n].map((c) => String.fromCodePoint(0x1f1e6 + c.charCodeAt(0) - 97)).join(' '),
        [...n].map((c) => String.fromCodePoint(0x1f170 + c.charCodeAt(0) - 97)).join(''), n.replace('i', '1').replace('e', '3'), `${n.replace('i', '*')} please`, `${n.slice(0, 3)} ${n.slice(3)}`, [...word, ...word].join(' '), '14/88', 'heil hitler', 'kill yourself', 'kys'];
    for (const x of yes) assert.ok(hateful(x), JSON.stringify(x));
    for (const x of ['snigger at that', 'niggardly', "here's pic of my cat", "it's pics of it", 'a maine coon cat', 'to go ok so', 'a white power cable', 'I went to Niger and Nigeria', 'a b c d e f g', 'gas the car up', '1488 viewers', 'raccoons are cool', 'spicy food', 'gg wp', 'kill the boss yourself', 'a fig tree', '\u043a\u043d\u0438\u0433\u0430']) assert.ok(!hateful(x), x);
});

let guestLine;
t('a guest\'s line in such a room: sent to them as ever, nothing for anybody else in Global, admins, the owner and a global moderator included', async () => {
    const [stranger, guest, tab, a, o, m] = [await join(IP.stranger), await join(IP.guest, null, { channelUserId: streamer.id }), await join(IP.guest), await join('198.51.100.3', admin), await join('198.51.100.4', owner), await join('198.51.100.5', mod)];
    guest.sendJson({ type: 'chat', message: spelled });
    const own = await guest.next((x) => x.type === 'chat' && x.message === spelled);
    guestLine = own.id;
    assert.ok(own.id > 0 && !('held' in own), 'an id like any line has, and no word of it');
    assert.ok(!('held' in await tab.next((x) => x.type === 'chat' && x.message === spelled)), 'their other tab too');
    await h.settle(stranger);
    for (const ws of [stranger, a, o, m]) assert.ok(!ws.all.some((x) => JSON.stringify(x).includes(spelled)));
    assert.ok(!guest.all.some((x) => x.type === 'system' && /not sent|slur/i.test(x.message || '')), 'the writer is told nothing');
    const row = await h.db.get('SELECT held, is_deleted FROM chat_messages WHERE id = ?', [own.id]);
    assert.deepStrictEqual([row.held, Number(row.is_deleted)], ['word', 1], 'every other reader of the table takes it for a deleted line');
    const told = (await h.db.all("SELECT envelope FROM service_outbox WHERE envelope->>'event_type' = 'chat.message.created'")).filter((r) => r.envelope.payload.message_id === own.id);
    assert.strictEqual(told.length, 0, 'no other service hears of it');
    for (const ws of [stranger, guest, tab, a, o, m]) ws.close();
});

t('after a reload: there for its writer, gone for the rest, an admin too; also when only what is new is asked for', async () => {
    assert.ok(!has(await history(null, IP.stranger), spelled) && !has(await history(bob), spelled) && !has(await history(mod), spelled) && !has(await history(admin), spelled) && !has(await history(owner), spelled));
    const own = has(await history(null, IP.guest), spelled);
    assert.ok(own && !('held' in own) && !Number(own.is_deleted), 'the writer finds it, unmarked');
    const since = async (user, ip) => (await fetch(`${h.base}/api/chat/global/history?after_id=${guestLine}&limit=50`, { headers: { 'cf-connecting-ip': ip, ...(user ? { authorization: `Bearer ${user.token}` } : {}) } })).json();
    assert.ok(!(await since(null, IP.guest)).deleted_ids.includes(guestLine), 'and is not told to take it away again');
    const page = await (await fetch(`${h.base}/`, { headers: { 'cf-connecting-ip': IP.stranger } })).text();
    assert.ok(!page.includes(spelled) && !page.includes('oc-held-bar'), 'nor on openvibe.chat\'s front page');
    const found = await (await fetch(`${h.base}/api/chat/global/search?q=${encodeURIComponent('n i g g')}`, { headers: { 'cf-connecting-ip': IP.stranger } })).json();
    assert.ok(!(found.messages || []).length, 'nor in search');
});

t('in the room of a streamer with the nudge on the same: its writer sees it, the streamer and their moderator see it in red, no viewer does, nor Global, an admin neither', async () => {
    const at = { channelUserId: streamer.id };
    const [w, viewer, host, helper, stranger, bobGlobal, a] = [await join('198.51.100.11', bob, at), await join('198.51.100.12', null, at), await join('198.51.100.15', streamer, at), await join('198.51.100.16', chmod, at),
        await join(IP.stranger), await join('198.51.100.13', bob), await join('198.51.100.14', admin)];
    const text = `the ${mean}s again`;
    w.sendJson({ type: 'chat', message: text });
    const own = await w.next((x) => x.type === 'chat' && x.message === text);
    assert.ok(own.id && !('held' in own));
    for (const ws of [host, helper]) assert.deepStrictEqual((await ws.next((x) => x.type === 'chat' && x.message === text)).held, { why: 'word' });
    assert.ok(!('held' in await bobGlobal.next((x) => x.type === 'chat' && x.message === text)));
    await h.settle(viewer); await h.settle(stranger);
    for (const ws of [viewer, stranger, a]) assert.ok(!ws.all.some((x) => JSON.stringify(x).includes(mean)));
    const room = async (user, ip) => (await (await fetch(`${h.base}/api/chat/channel/${streamer.id}/history`, { headers: { 'cf-connecting-ip': ip || '198.51.100.9', ...(user ? { authorization: `Bearer ${user.token}` } : {}) } })).json()).messages;
    assert.ok(!has(await room(null), text) && !has(await room(eve), text) && has(await room(bob), text) && !has(await room(bob), text).held, 'after a reload');
    assert.deepStrictEqual([has(await room(streamer), text).held, has(await room(chmod), text).held], [{ why: 'word' }, { why: 'word' }]);
    assert.ok(!has(await history(eve), text) && has(await history(bob), text) && !has(await history(admin), text));
    // The streamer lets it through: everybody has it, in Global too.
    assert.strictEqual((await act(eve, own.id, 'show')).status, 403);
    assert.strictEqual((await act(admin, own.id, 'show')).status, 403);
    assert.strictEqual((await act(streamer, own.id, 'show')).status, 200);
    await viewer.next((x) => x.type === 'chat' && x.message === text);
    await stranger.next((x) => x.type === 'chat' && x.message === text);
    assert.ok(!('held' in await a.next((x) => x.type === 'chat' && x.message === text)), 'an admin in Global has it like everybody');
    assert.ok(has(await room(null), text) && has(await history(eve), text) && !has(await history(admin), text).held);
    assert.strictEqual((await act(streamer, own.id, 'show')).status, 404, 'once');
    // Nobody is told: no popup, and the page is not told what the room's words are.
    assert.ok(![w, viewer].some((ws) => ws.all.some((x) => x.type === 'slur-blocked' || x.slur_filter_enabled || (x.slur_filter_terms || []).length)));
    for (const ws of [w, viewer, host, helper, stranger, bobGlobal, a]) ws.close();
});

t('what the streamer says in their own room stands, in Global too; their own words and patterns are held like the built-in ones', async () => {
    await h.setChannelSettings(channel, { ...NUDGE, slur_filter_terms: 'pineapple', slur_filter_regexes: 'ban+ana' });
    const at = { channelUserId: streamer.id };
    const [host, viewer, stranger, writer] = [await join('198.51.100.17', streamer, at), await join('198.51.100.18', null, at), await join(IP.stranger), await join('198.51.100.20', eve, at)];
    host.sendJson({ type: 'chat', message: `he called me a ${mean}` });
    for (const ws of [viewer, stranger]) await ws.next((x) => x.type === 'chat' && x.message === `he called me a ${mean}`);
    for (const text of ['my pineapple', 'one bannnana', `/me is a ${word}`]) {
        await h.tick(1100); writer.sendJson({ type: 'chat', message: text });
        const said = (x) => typeof x.message === 'string' && x.message.includes(text.replace('/me ', ''));
        assert.ok(!('held' in await writer.next(said)));
        assert.deepStrictEqual((await host.next(said)).held, { why: 'word' }, text);
        await h.settle(viewer); await h.settle(stranger);
        assert.ok(![viewer, stranger].some((ws) => ws.all.some(said)), text);
    }
    await h.setChannelSettings(channel, NUDGE);
    for (const ws of [host, viewer, stranger, writer]) ws.close();
});

t('a room whose streamer did not turn it on holds nothing, nor does Global: live, after a reload, relayed, edited', async () => {
    await h.setChannelSettings(channel, null);
    const at = { channelUserId: streamer.id }, row = (id) => h.db.get('SELECT held, is_deleted FROM chat_messages WHERE id = ?', [id]);
    const [viewer, stranger, a, writer] = [await join('198.51.100.18', null, at), await join(IP.stranger), await join('198.51.100.14', admin), await join('198.51.100.19', eve, at)];
    const say = async (message, more = {}) => { await h.tick(1100); writer.sendJson({ type: 'chat', message, ...more }); return (await viewer.next((x) => x.type === 'chat' && x.message === message)).id; };
    const text = `one more ${word}`, id = await say(text);
    assert.ok(!('held' in await stranger.next((x) => x.type === 'chat' && x.message === text)));
    assert.ok(!('held' in await a.next((x) => x.type === 'chat' && x.message === text)), 'nothing red for an admin either');
    assert.deepStrictEqual([(await row(id)).held, Number((await row(id)).is_deleted)], [null, 0]);
    assert.ok(has(await history(null, IP.stranger), text) && !has(await history(admin), text).held);
    const told = (await h.db.all("SELECT envelope FROM service_outbox WHERE envelope->>'event_type' = 'chat.message.created'")).filter((r) => r.envelope.payload.message_id === id);
    assert.strictEqual(told.length, 1, 'a line like any other');
    // Three of them, and one letter a line: nobody is counted, nothing goes away.
    await say(`${word} two`); await say(`${word} three`); await say('so what do you all think of the room');
    for (const letter of [...stem].map((x, i) => x + '!'.repeat(i % 3))) await say(letter);
    await h.settle(stranger);
    const now = await history(null, IP.stranger);
    assert.ok(has(now, 'so what do you all think of the room') && has(now, `${word} three`) && now.filter((m) => [...m.message].length <= 3).length >= stem.length);
    assert.ok(!stranger.all.some((x) => x.type === 'delete-messages'));
    // An answer keeps its quote, in Global too.
    await say('an answer to that', { reply_to_id: id });
    assert.ok((await stranger.next((x) => x.type === 'chat' && x.message === 'an answer to that')).reply_to);
    const quoted = has(await history(null, IP.stranger), 'an answer to that').reply_to;
    assert.ok(quoted && !('held' in quoted));
    // Edited into such words: the edit stands in both.
    const plain = await say('something to edit');
    assert.strictEqual((await h.http('PATCH', `/api/chat/messages/${plain}`, { token: eve.token, body: { message: `edited to ${word}` } })).status, 200);
    await stranger.next((x) => x.type === 'chat_edited' && x.id === plain);
    assert.ok(has(await history(null, IP.stranger), `edited to ${word}`));
    // A relayed line, saved by a caller that judged nothing.
    const relayed = await h.db.saveChatMessage({ channel_user_id: streamer.id, username: 'someone', message: `relayed ${word}`, source_platform: 'kick' });
    assert.deepStrictEqual([(await row(Number(relayed.lastInsertRowid))).held, Number((await row(Number(relayed.lastInsertRowid))).is_deleted)], [null, 0]);
    // Said in Global itself, by a guest: there for everybody, nothing red.
    const inGlobal = await join(IP.guest);
    inGlobal.sendJson({ type: 'chat', message: `in Global a ${word}` });
    for (const ws of [stranger, a]) assert.ok(!('held' in await ws.next((x) => x.type === 'chat' && x.message === `in Global a ${word}`)));
    assert.ok(has(await history(null, IP.stranger), `in Global a ${word}`) && !has(await history(admin), `in Global a ${word}`).held);
    inGlobal.close();
    // A stream nobody here knows the streamer of yet: its room shows the line.
    const early = await h.db.saveChatMessage({ stream_id: 987654, username: 'someone', message: `early ${word}` });
    assert.deepStrictEqual([(await row(Number(early.lastInsertRowid))).held, Number((await row(Number(early.lastInsertRowid))).is_deleted)], [null, 0]);
    // What no streamer can allow is held here as everywhere.
    const never = `free ${['ch', 'ild'].join('')} ${['po', 'rn'].join('')}`;
    await h.tick(1100); writer.sendJson({ type: 'chat', message: never });
    const sent = await writer.next((x) => x.type === 'chat' && x.message === never);
    await h.settle(viewer); await h.settle(stranger);
    for (const ws of [viewer, stranger]) assert.ok(!ws.all.some((x) => x.message === never));
    assert.deepStrictEqual([(await row(sent.id)).held, Number((await row(sent.id)).is_deleted)], ['word', 1]);
    // A category the streamer switched off is theirs to allow, with the nudge on.
    const { whyHeld } = require('../server/chat/held-lines');
    await h.setChannelSettings(channel, { ...NUDGE, slur_filter_disabled_categories: '["antisemitic"]' });
    assert.deepStrictEqual([await whyHeld(streamer.id, { message: word }), await whyHeld(streamer.id, { message: mean }), await whyHeld(null, { message: mean })], [null, 'word', null]);
    await h.setChannelSettings(channel, NUDGE);
    for (const ws of [viewer, stranger, a, writer]) ws.close();
});

t('their moderator lets a line through: everybody has it from then on; nobody who does not moderate there can, an admin neither', async () => {
    const [stranger, a, host] = [await join(IP.stranger), await join('198.51.100.21', admin), await join('198.51.100.22', streamer, { channelUserId: streamer.id })];
    for (const who of [null, bob, admin, owner, mod]) assert.ok([401, 403].includes((await act(who, guestLine, 'show')).status));
    assert.ok(!has(await history(null, IP.stranger), spelled));
    const r = await act(chmod, guestLine, 'show');
    assert.strictEqual(r.status, 200, r.text);
    for (const ws of [stranger, a]) assert.ok(!('held' in await ws.next((x) => x.type === 'chat' && x.message === spelled)));
    assert.deepStrictEqual(await host.next((x) => x.type === 'chat_held').then((x) => [x.ids, x.why]), [[guestLine], null], 'the red goes');
    assert.ok(has(await history(null, IP.stranger), spelled) && !has(await history(admin), spelled).held);
    assert.strictEqual((await act(streamer, guestLine, 'show')).status, 404, 'once');
    for (const ws of [stranger, a, host]) ws.close();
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
        const first = await say(`well ${mean} then`);
        await settle();
        assert.strictEqual(said.length, 1, 'the ordinary line is read, the held one is not');
        assert.strictEqual((await act(admin, first, 'show')).status, 403, 'not an admin\'s to decide');
        assert.strictEqual((await act(chmod, first, 'show')).status, 200);
        await settle();
        assert.strictEqual(aloud(first).length, 1, 'read when it is let through');
        const [x] = aloud(first);
        assert.deepStrictEqual([x.kind, x.streamId, x.identityKey, x.payload.text, x.payload.username], ['tts', stream, 'user:dora', `well ${mean} then`, said[0].payload.username], 'as it would have been: its room, its voice, its words');
        assert.strictEqual((await act(chmod, first, 'show')).status, 404);
        await settle();
        assert.strictEqual(aloud(first).length, 1, 'once');

        // Chat started again in between: the line is put together from what is stored.
        const second = await say(`and ${mean} again`);
        chatServer.heldSpeech.clear();
        assert.strictEqual((await act(streamer, second, 'show')).status, 200);
        await settle();
        assert.deepStrictEqual(aloud(second).map((y) => [y.identityKey, y.payload.text]), [['user:dora', `and ${mean} again`]], 'the streamer lets it through: read as well');

        // Deleted, or let through hours later: nothing is read.
        const third = await say(`no ${mean}`), fourth = await say(`old ${mean}`);
        assert.strictEqual((await act(streamer, third, 'delete')).status, 200);
        await h.db.run("UPDATE chat_messages SET timestamp = ? WHERE id = ?", [new Date(Date.now() - 2 * 3600000).toISOString(), fourth]);
        assert.strictEqual((await act(streamer, fourth, 'show')).status, 200);
        await settle();
        assert.deepStrictEqual([aloud(third).length, aloud(fourth).length], [0, 0]);
        ws.close();
    } finally { queue.enqueue = enqueue; engine.getTTSSettings = settings; }
});

t('who keeps trying is held for an hour, whatever they say; deleting a held line works for its writer', async () => {
    const [stranger, e, a] = [await join(IP.stranger), await join('198.51.100.31', eve, { channelUserId: streamer.id }), await join('198.51.100.32', streamer, { channelUserId: streamer.id })];
    for (const n of [2, 3]) { e.sendJson({ type: 'chat', message: `${word} ${n}` }); await e.next((x) => x.type === 'chat' && x.message === `${word} ${n}`); await h.tick(1100); }
    e.sendJson({ type: 'chat', message: 'so what do you all think' });
    const line = await e.next((x) => x.type === 'chat' && x.message === 'so what do you all think');
    assert.deepStrictEqual((await a.next((x) => x.type === 'chat' && x.id === line.id)).held, { why: 'sender' });
    await h.settle(stranger);
    assert.ok(!stranger.all.some((x) => x.type === 'chat'));
    assert.ok(has(await history(eve), 'so what do you all think') && !has(await history(bob), 'so what do you all think'));
    // The streamer lets one of them through: there for everybody.
    const inRoom = await join('198.51.100.33', eve, { channelUserId: streamer.id });
    inRoom.sendJson({ type: 'chat', message: 'hello from the room' });
    const mild = await inRoom.next((x) => x.type === 'chat' && x.message === 'hello from the room');
    const kept = async () => (await h.db.get('SELECT held, is_deleted FROM chat_messages WHERE id = ?', [mild.id]));
    assert.deepStrictEqual([(await kept()).held, Number((await kept()).is_deleted)], ['sender', 1]);
    assert.strictEqual((await act(streamer, mild.id, 'show')).status, 200);
    assert.deepStrictEqual([(await kept()).held, Number((await kept()).is_deleted)], ['ok', 0]);
    assert.ok(has(await history(bob), 'hello from the room') && !has(await history(admin), 'hello from the room').held);
    // In Global itself nobody is held for it.
    const free = await join('198.51.100.34', eve);
    await h.tick(1100); free.sendJson({ type: 'chat', message: 'and hello from Global' });
    await stranger.next((x) => x.type === 'chat' && x.message === 'and hello from Global');
    free.close();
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
