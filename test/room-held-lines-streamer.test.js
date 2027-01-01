'use strict';
/**
 * What a streamer's Anti-Slur Nudge keeps back in their room is theirs to show or not (the owner, 12-31: "the show button type
 * shit should be per streamer not admin level shit"; server/chat/held-lines.js). The streamer and their channel's moderators
 * have such a line in red and may let it through; an admin has no red line, no Show and no list of their own there, in the
 * room or where Global shows it. The public log, its search and its API follow the streamer's choice at once, and so does
 * Global's copy. What nobody may say anywhere stays out of a room whoever moderates it. Global's own lines stay the admins'.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('room held lines are the streamer\'s');
const mean = ['w', 'e', 't', 'b', 'a', 'c', 'k'].join('');    // held by the built-in words, put together at run time
const never = `free ${['ch', 'ild'].join('')} ${['po', 'rn'].join('')}`;
let h, streamer, chmod, admin, staff, writer, other, channel, stream;
const ANON = '198.51.100.70';

const join = async (ip, user, room = {}) => {
    const ws = await h.ws({ ip, token: user && user.token });
    ws.sendJson({ type: 'join', ...room, ...(user ? { token: user.token } : {}) });
    await ws.next((m) => m.type === 'auth');
    return ws;
};
const read = async (path, user, ip = '198.51.100.9') => (await (await fetch(`${h.base}${path}`, { headers: { 'cf-connecting-ip': ip, ...(user ? { authorization: `Bearer ${user.token}` } : {}) } })).json()).messages || [];
const room = (user, ip) => read(`/api/chat/channel/${streamer.id}/history`, user, ip);
const global = (user, ip) => read('/api/chat/global/history?limit=100', user, ip);
const has = (list, text) => list.find((m) => m.message === text || m.text === text);
const act = (user, id, what) => h.http('POST', `/api/chat/held/${id}`, { token: user && user.token, body: { do: what } });
const today = () => new Date().toISOString().slice(0, 10);
const log = {
    api: () => read(`/api/v1/archive/messages?scope=channel&channel=hoststreamer&after=${today()}&before=${today()}`),
    search: (q) => read(`/api/v1/archive/search?q=${encodeURIComponent(q)}&scope=channel&channel=hoststreamer&after=${today()}&before=${today()}`),
    page: async () => (await fetch(`${h.base}/logs/@hoststreamer/${today()}`, { headers: { 'cf-connecting-ip': ANON } })).text(),
};

t('boot: a streamer with the nudge on, live on a stream the log keeps', async () => {
    h = await boot({ env: { CHAT_ARCHIVE_PAGES: '1', CHAT_WEB_URL: 'https://openvibe.chat' } });
    h.negMs = 20;
    streamer = h.addUser('hoststreamer', { subject: ids.newId('user'), role: 'streamer' });
    chmod = h.addUser('roommod', { subject: ids.newId('user') });
    admin = h.addUser('siteadmin', { subject: ids.newId('user'), role: 'admin' });
    staff = h.addUser('sitemod', { subject: ids.newId('user'), role: 'global_mod' });
    writer = h.addUser('writer', { subject: ids.newId('user') });
    other = h.addUser('otherwriter', { subject: ids.newId('user') });
    for (const u of [streamer, chmod, admin, staff, writer, other]) await h.ctx.upsertUser(h.live.users.get(u.id));
    channel = h.addChannel(streamer.id, { moderators: [chmod.id] });
    stream = h.addStream(streamer.id, channel);
    h.live.streams.get(stream).archive_public = 1;
    await h.ctx.sync();
    await h.db.run('UPDATE ctx_streams SET archive_public = 1 WHERE id = ?', [stream]);
    await h.db.run('INSERT INTO channel_moderators (channel_id, user_id, added_by) VALUES (?, ?, ?)', [channel, chmod.id, streamer.id]);
    await h.setChannelSettings(channel, { slur_filter_enabled: 1 });
});

t('a caught line waits for the streamer: red for them and their moderator, nothing for an admin, a viewer, the log or Global; the streamer shows it and it is everywhere', async () => {
    const at = { streamId: stream };
    const [w, host, helper, a, aGlobal, viewer, viewerGlobal] = [await join('198.51.100.71', writer, at), await join('198.51.100.72', streamer, at), await join('198.51.100.73', chmod, at),
        await join('198.51.100.74', admin, at), await join('198.51.100.75', admin), await join(ANON, null, at), await join('198.51.100.76')];
    const text = `the ${mean}s again`;
    w.sendJson({ type: 'chat', message: text });
    const own = await w.next((x) => x.type === 'chat' && x.message === text);
    assert.ok(own.id && !('held' in own), 'its writer has it as any line');
    for (const ws of [host, helper]) assert.deepStrictEqual((await ws.next((x) => x.type === 'chat' && x.message === text)).held, { why: 'word' });
    for (const ws of [a, aGlobal, viewer, viewerGlobal]) assert.ok(await ws.quiet((x) => JSON.stringify(x).includes(mean)), 'an admin has nothing of it, in the room or in Global');

    // After a reload.
    assert.deepStrictEqual([has(await room(streamer), text).held, has(await room(chmod), text).held], [{ why: 'word' }, { why: 'word' }]);
    assert.ok(has(await room(writer), text) && !has(await room(writer), text).held);
    for (const who of [admin, staff, other, null]) assert.ok(!has(await room(who, ANON), text), `${who ? who.username : 'a guest'}: not in the room's history`);
    for (const who of [admin, staff, null]) assert.ok(!has(await global(who, ANON), text), `${who ? who.username : 'a guest'}: not in Global's`);
    assert.ok(!has(await log.api(), text) && !has(await log.search(`${mean}s`), text) && !(await log.page()).includes(mean), 'not in the log, its search or its API');

    // Not the admins' to decide.
    for (const who of [admin, staff, other]) for (const what of ['show', 'delete']) assert.strictEqual((await act(who, own.id, what)).status, 403, `${who.username} ${what}`);
    assert.ok(!has(await room(null, ANON), text));

    // The streamer shows it: everybody has it at once, in Global, the log, its search and its API too.
    assert.strictEqual((await act(streamer, own.id, 'show')).status, 200);
    for (const ws of [a, viewer, aGlobal, viewerGlobal]) assert.ok(!('held' in await ws.next((x) => x.type === 'chat' && x.message === text)));
    assert.deepStrictEqual(await helper.next((x) => x.type === 'chat_held').then((x) => [x.ids, x.why]), [[own.id], null], 'the red goes');
    assert.ok(has(await room(null, ANON), text) && has(await global(null, ANON), text) && !has(await global(admin), text).held);
    assert.ok(has(await log.api(), text) && has(await log.search(`${mean}s`), text) && (await log.page()).includes(mean));
    for (const ws of [w, host, helper, a, aGlobal, viewer, viewerGlobal]) ws.close();
});

t('a room\'s line edited into a caught word: red for the streamer, only gone for an admin in Global', async () => {
    const at = { streamId: stream };
    const [w, host, aGlobal] = [await join('198.51.100.65', writer, at), await join('198.51.100.66', streamer, at), await join('198.51.100.67', admin)];
    w.sendJson({ type: 'chat', message: 'an ordinary line to edit' });
    const { id } = await w.next((x) => x.type === 'chat' && x.message === 'an ordinary line to edit');
    await aGlobal.next((x) => x.type === 'chat' && x.id === id);
    const text = `edited ${mean}`;
    const r = await h.http('PATCH', `/api/chat/messages/${id}`, { token: writer.token, body: { message: text } });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual((await host.next((x) => x.type === 'chat_edited' && x.id === id)).held, { why: 'word' });
    await aGlobal.next((x) => x.type === 'delete-messages' && x.ids.includes(id));
    assert.ok(await aGlobal.quiet((x) => JSON.stringify(x).includes(mean)), 'the new words never reach an admin in Global');
    for (const ws of [w, host, aGlobal]) ws.close();
});

t('a relayed line the nudge catches is the streamer\'s the same way', async () => {
    const saved = await h.db.saveChatMessage({ stream_id: stream, channel_user_id: streamer.id, username: 'twitchfan', message: `relayed ${mean}`, source_platform: 'twitch' });
    const id = Number(saved.lastInsertRowid), row = await h.db.get('SELECT held, is_deleted FROM chat_messages WHERE id = ?', [id]);
    assert.deepStrictEqual([row.held, Number(row.is_deleted)], ['word', 1]);
    assert.deepStrictEqual(has(await room(chmod), `relayed ${mean}`).held, { why: 'word' });
    assert.ok(!has(await room(admin), `relayed ${mean}`) && !has(await global(admin), `relayed ${mean}`) && !has(await room(null, ANON), `relayed ${mean}`));
    assert.strictEqual((await act(admin, id, 'show')).status, 403);
    assert.strictEqual((await act(chmod, id, 'show')).status, 200);
    assert.ok(has(await room(null, ANON), `relayed ${mean}`) && has(await global(null, ANON), `relayed ${mean}`));
});

t('what nobody may say stays out of a room whoever moderates it; Global\'s own lines stay the admins\' as before', async () => {
    const [w, host, aGlobal] = [await join('198.51.100.81', other, { streamId: stream }), await join('198.51.100.82', streamer, { streamId: stream }), await join('198.51.100.83', admin)];
    w.sendJson({ type: 'chat', message: never });
    const own = await w.next((x) => x.type === 'chat' && x.message === never);
    assert.ok(await host.quiet((x) => x.message === never), 'not in red for the streamer either');
    assert.ok(!has(await room(streamer), never) && !has(await room(admin), never) && has(await room(other), never));
    for (const who of [streamer, chmod, admin]) assert.strictEqual((await act(who, own.id, 'show')).status, 403, who.username);
    // Said in Global itself: red for an admin, who may decide it, as before.
    const guest = await join('198.51.100.84');
    await h.tick(1100);
    guest.sendJson({ type: 'chat', message: `in Global ${never}` });
    const line = await guest.next((x) => x.type === 'chat' && x.message === `in Global ${never}`);
    assert.deepStrictEqual((await aGlobal.next((x) => x.type === 'chat' && x.id === line.id)).held, { why: 'word' });
    assert.deepStrictEqual(has(await global(admin), `in Global ${never}`).held, { why: 'word' });
    assert.strictEqual((await act(streamer, line.id, 'delete')).status, 403, 'not a streamer\'s');
    assert.strictEqual((await act(admin, line.id, 'delete')).status, 200);
    for (const ws of [w, host, aGlobal, guest]) ws.close();
});

t('with the nudge off nothing is held in the room', async () => {
    await h.setChannelSettings(channel, null);
    const [w, viewer] = [await join('198.51.100.91', writer, { streamId: stream }), await join('198.51.100.92', null, { streamId: stream })];
    await h.tick(1100);
    w.sendJson({ type: 'chat', message: `now a ${mean}` });
    assert.ok(!('held' in await viewer.next((x) => x.type === 'chat' && x.message === `now a ${mean}`)));
    assert.ok(has(await room(null, ANON), `now a ${mean}`) && has(await global(null, ANON), `now a ${mean}`));
    for (const ws of [w, viewer]) ws.close();
});

t.run(async () => { if (h) await h.close(); });
