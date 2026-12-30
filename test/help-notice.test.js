'use strict';
/**
 * The streamer hears it when somebody in the chat may need help (server/chat/help-notice.js): a line in which a person
 * writes that they are not safe, are hurt or want to hurt themselves makes one private notice to the room's owner and the
 * room's moderators who are there, on their sockets, through the Network (critical, moderation) and on the owner's
 * dashboard. Its writer and everybody else get nothing; nothing is decided by it. One per person per room in ten minutes.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('help notice');
let h, streamer, chmod, othermod, viewer, writer, fresh, channel, other, stream;
const pushes = [];
let ipSeq = 20;

const join = async (user, room, { bearer = null } = {}) => {
    const ws = await h.ws({ ip: `198.51.100.${ipSeq++}`, token: bearer ? null : user && user.token, bearer });
    ws.sendJson({ type: 'join', ...room, ...(user && !bearer ? { token: user.token } : {}) });
    await ws.next((m) => m.type === 'auth');
    return ws;
};
const say = async (ws, message) => { await h.tick(1100); ws.sendJson({ type: 'chat', message }); await h.settle(ws); };
const notices = (ws) => ws.all.filter((m) => m.type === 'help_notice').map((m) => m.notice);
const settle = async (...sockets) => { for (const ws of sockets) await h.settle(ws); await require('../server/chat/help-notice').settled(); };
const fresh5 = () => { pushes.length = 0; require('../server/chat/help-notice')._reset(); };
const AT = () => ({ channelUserId: streamer.id });

t('boot', async () => {
    h = await boot();
    streamer = h.addUser('roomhost', { subject: ids.newId('user'), role: 'streamer', display_name: 'Room Host' });
    chmod = h.addUser('roommod', { subject: ids.newId('user') });
    othermod = h.addUser('elsewheremod', { subject: ids.newId('user') });
    viewer = h.addUser('justwatching', { subject: ids.newId('user') });
    writer = h.addUser('sadwriter', { subject: ids.newId('user'), display_name: 'Sam Writer' });
    fresh = h.addUser('newface', { subject: ids.newId('user') });
    const host2 = h.addUser('otherhost', { subject: ids.newId('user'), role: 'streamer' });
    for (const u of [streamer, chmod, othermod, viewer, writer, fresh, host2]) await h.ctx.upsertUser(h.live.users.get(u.id));
    channel = h.addChannel(streamer.id, { moderators: [chmod.id] });
    other = h.addChannel(host2.id, { moderators: [othermod.id] });
    stream = h.addStream(streamer.id, channel);
    await h.ctx.sync();
    await h.db.run('INSERT INTO channel_moderators (channel_id, user_id, added_by) VALUES (?, ?, ?), (?, ?, ?)', [channel, chmod.id, streamer.id, other, othermod.id, host2.id]);
    require('../server/inbox/notify')._setPush(async (n) => { pushes.push(n); return { sent: true }; });
});

t('the check is text only, and knows a pair over two lines', () => {
    const hard = require('../server/ai/hard-moments');
    assert.ok(hard.hardAmong("honestly i'm not safe at home tonight"));
    assert.ok(!hard.hardAmong('this boss fight makes me want to cut the rope and jump'));
    assert.ok(hard.hardAmong("i'm not ok", ['where do you even buy a rope']), 'distress after the means');
    assert.ok(hard.hardAmong('where do you even buy a rope', ["i'm not ok"]), 'and the other way round');
    const notice = require('../server/chat/help-notice');
    const hit = notice.arrived({ user: null, anonId: 'probe', channelUserId: 99999 }, 'nice stream', {});
    assert.strictEqual(hit, null, 'a line without a hit: nothing, and no promise either (no query)');
});

t('a line without a hit tells nobody; one with a hit tells the owner and the moderator in the room, never the writer or a viewer', async () => {
    fresh5();
    const [host, mod, watch, w] = [await join(streamer, AT()), await join(chmod, AT()), await join(viewer, AT()), await join(writer, AT())];
    await say(w, 'what a play');
    await say(w, 'my cat walked across the keyboard');
    await settle(host, mod, watch, w);
    assert.ok(!notices(host).length && !pushes.length, 'nothing for ordinary lines');
    const line = "i don't want to be alive anymore honestly";
    await say(w, line);
    await settle(host, mod, watch, w);
    const [n] = notices(host);
    assert.ok(n, 'the owner has it');
    assert.deepStrictEqual(notices(mod).map((x) => x.id), [n.id], 'the moderator in the room too, the same notice');
    assert.ok(!notices(watch).length && !notices(w).length, 'nobody else, not the writer');
    assert.ok(!JSON.stringify([...watch.all, ...w.all]).includes('findahelpline'), 'the viewer and the writer get no hint of it');
    assert.strictEqual(n.who.name, 'Sam Writer');
    assert.strictEqual(n.who.anon, false);
    assert.strictEqual(n.line, line);
    assert.deepStrictEqual(n.before, ['what a play', 'my cat walked across the keyboard']);
    assert.strictEqual(n.room.channel_user_id, streamer.id);
    assert.strictEqual(n.room.name, 'Room Host');
    const saved = await h.db.get('SELECT id, is_deleted FROM chat_messages WHERE message = ?', [line]);
    assert.ok(n.link.endsWith(`/dashboard/moderation?line=${saved.id}`), n.link);
    assert.strictEqual(Number(saved.is_deleted), 0, 'the line stays as it was');
    assert.ok(/findahelpline\.com/.test(n.help.text) && /988/.test(n.help.text) && /13 11 14/.test(n.help.text) && /112/.test(n.help.text));
    assert.ok(watch.all.some((m) => m.type === 'chat' && m.message === line), 'the line went to the room as any other');
    // The Network: one critical moderation notice each, the owner and the moderator who was there.
    const subjects = new Map([[h.live.users.get(streamer.id).subject_id, 'owner'], [h.live.users.get(chmod.id).subject_id, 'mod']]);
    assert.deepStrictEqual(pushes.map((p) => subjects.get(p.subjectId)).sort(), ['mod', 'owner']);
    for (const p of pushes) assert.deepStrictEqual([p.priority, p.category, p.url], ['critical', 'moderation', n.link]);
    assert.ok(pushes[0].message.includes(line));
    // The owner's dashboard reads it; the moderator does not, nor a public reader.
    const mine = await h.http('GET', `/api/chat/channels/${channel}/moderation/help-notices`, { token: streamer.token });
    assert.strictEqual(mine.status, 200);
    assert.deepStrictEqual(mine.body.notices.map((x) => x.id), [n.id]);
    assert.strictEqual(mine.headers.get('cache-control'), 'private, no-store');
    assert.strictEqual((await h.http('GET', `/api/chat/channels/${channel}/moderation/help-notices`, { token: chmod.token })).status, 403);
    assert.strictEqual((await h.http('GET', `/api/chat/channels/${channel}/moderation/help-notices`)).status, 401);
    assert.ok(!await h.db.get("SELECT 1 FROM moderation_actions WHERE details::text LIKE '%want to be alive%'"), 'nothing on record');
    for (const ws of [host, mod, watch, w]) ws.close();
});

t('a pair over two lines in a stream\'s chat; a moderator of another room and a moderator not in the room get nothing', async () => {
    fresh5();
    const at = { streamId: stream };
    const [host, mod, elsewhere, away, w] = [await join(streamer, at), await join(othermod, at), await join(othermod, { channelUserId: other }), await join(chmod, { channelUserId: other }), await join(writer, at)];
    await say(w, 'where do you even buy a rope around here');
    await settle(host, w);
    assert.ok(!notices(host).length, 'one half is nothing yet');
    await say(w, "i'm not ok, goodbye everyone");
    await settle(host, mod, elsewhere, away, w);
    const [n] = notices(host);
    assert.ok(n, 'the pair is a hit');
    assert.deepStrictEqual([n.line, n.room.stream_id], ["i'm not ok, goodbye everyone", stream]);
    assert.deepStrictEqual(n.before, ['where do you even buy a rope around here']);
    assert.ok(![mod, elsewhere, away, w].some((ws) => notices(ws).length), 'only the owner here');
    assert.deepStrictEqual(pushes.map((p) => p.subjectId), [h.live.users.get(streamer.id).subject_id]);
    for (const ws of [host, mod, elsewhere, away, w]) ws.close();
});

t('one notice per person per room in ten minutes, the count behind it when more follow', async () => {
    fresh5();
    const [host, w] = [await join(streamer, AT()), await join(writer, AT())];
    await say(w, 'i want to die');
    await say(w, 'i really want to die');
    await say(w, 'i mean it, i want to die');
    await settle(host, w);
    const all = notices(host);
    assert.strictEqual(new Set(all.map((n) => n.id)).size, 1, 'one notice');
    assert.deepStrictEqual(all.map((n) => n.more), [0, 1, 2], 'sent again with its count');
    assert.strictEqual(pushes.length, 1, 'one notification');
    h.advance(10 * 60 * 1000);
    await say(w, 'still want to die');
    await settle(host, w);
    assert.strictEqual(new Set(notices(host).map((n) => n.id)).size, 2, 'a new one after ten minutes');
    assert.strictEqual(pushes.length, 2);
    for (const ws of [host, w]) ws.close();
});

t('an anon without an account, and a line that waits in the review queue', async () => {
    fresh5();
    const host = await join(streamer, AT());
    const guest = await join(null, AT());
    await say(guest, 'i am going to hurt myself');
    await settle(host, guest);
    const [n] = notices(host);
    assert.ok(n && n.who.anon === true && n.who.name, 'the anon by the name the chat shows');
    assert.ok(!notices(guest).length);
    await h.setChannelSettings(channel, { ip_approval_mode: 1 });
    const w = await join(fresh, AT());
    await say(w, 'nobody would miss me');
    await settle(host, w);
    const waiting = await h.db.get("SELECT id FROM pending_ip_messages WHERE message = 'nobody would miss me'");
    assert.ok(waiting, 'the line waits for review as before');
    const q = notices(host).find((x) => x.line === 'nobody would miss me');
    assert.ok(q && q.link.endsWith(`/dashboard/moderation?pending=${waiting.id}`), 'the streamer still hears it at once');
    assert.ok(!notices(w).length);
    await h.setChannelSettings(channel, null);
    for (const ws of [host, guest, w]) ws.close();
});

t('an owner who switched it off hears nothing; a moderator cannot switch it off', async () => {
    fresh5();
    const byMod = await h.http('PUT', `/api/chat/channels/${channel}/moderation`, { token: chmod.token, body: { help_notice_enabled: false } });
    assert.strictEqual(byMod.status, 200);
    assert.strictEqual(Number(byMod.body.settings.help_notice_enabled), 1, 'the owner\'s setting');
    const off = await h.http('PUT', `/api/chat/channels/${channel}/moderation`, { token: streamer.token, body: { help_notice_enabled: false } });
    assert.strictEqual(Number(off.body.settings.help_notice_enabled), 0);
    const [host, w] = [await join(streamer, AT()), await join(writer, AT())];
    await say(w, 'i want to kill myself');
    await settle(host, w);
    assert.ok(!notices(host).length && !pushes.length, 'nothing');
    await h.http('PUT', `/api/chat/channels/${channel}/moderation`, { token: streamer.token, body: { help_notice_enabled: true } });
    for (const ws of [host, w]) ws.close();
});

t('the owner\'s token with moderation_read gets the event; a token without it, or another person\'s, gets nothing', async () => {
    fresh5();
    h.live.tokens.set('hbt_host_reader', { userId: streamer.id, apiScopes: ['read', 'chat'] });
    h.live.tokens.set('hbt_host_mod', { userId: streamer.id, apiScopes: ['read', 'moderation_read'] });
    h.live.tokens.set('hbt_mod_mod', { userId: chmod.id, apiScopes: ['read', 'moderation_read'] });
    const [plain, bot, modBot, w] = [await join(streamer, AT(), { bearer: 'hbt_host_reader' }), await join(streamer, AT(), { bearer: 'hbt_host_mod' }),
        await join(chmod, AT(), { bearer: 'hbt_mod_mod' }), await join(writer, AT())];
    await say(w, 'he hits me when the stream ends');
    await settle(plain, bot, modBot, w);
    assert.strictEqual(notices(bot).length, 1, 'the streamer\'s own bot');
    assert.ok(!notices(plain).length && !notices(modBot).length, 'no other token');
    const read = (token) => h.http('GET', `/api/chat/channels/${channel}/moderation/help-notices`, { token });
    assert.strictEqual((await read('hbt_host_mod')).status, 200);
    assert.strictEqual((await read('hbt_host_reader')).status, 403);
    for (const ws of [plain, bot, modBot, w]) ws.close();
});

t.run(async () => { require('../server/inbox/notify')._setPush(null); if (h && h.close) await h.close(); });
