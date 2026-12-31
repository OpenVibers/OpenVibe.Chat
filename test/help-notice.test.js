'use strict';
/**
 * The streamer hears it when somebody in the chat may need help (server/chat/help-notice.js): a line in which a person
 * writes that they are not safe, are hurt or want to hurt themselves makes one private notice to the room's owner and the
 * room's moderators, on their sockets, through the Network (critical, moderation) and on their dashboards. Its writer and
 * everybody else get nothing; nothing is decided by it. One per person per room in ten minutes. The owner or a moderator
 * marks it Done for everybody; a removed moderator gets nothing more; a notice goes after a week, and with its writer's
 * account at once. Lines that come over a relay or a bridge (the bridge's copy and the log's line of one message) count
 * as the person's on that platform, and the notice names it; a bot's or an integration's own lines never raise one.
 * Every line below is invented.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('help notice');
let h, streamer, chmod, othermod, viewer, writer, fresh, host2, channel, other, stream;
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
const fresh5 = async () => { pushes.length = 0; await require('../server/chat/help-notice')._reset(); };
const AT = () => ({ channelUserId: streamer.id });

t('boot', async () => {
    h = await boot();
    streamer = h.addUser('roomhost', { subject: ids.newId('user'), role: 'streamer', display_name: 'Room Host' });
    chmod = h.addUser('roommod', { subject: ids.newId('user'), display_name: 'Mo Derator' });
    othermod = h.addUser('elsewheremod', { subject: ids.newId('user') });
    viewer = h.addUser('justwatching', { subject: ids.newId('user') });
    writer = h.addUser('sadwriter', { subject: ids.newId('user'), display_name: 'Sam Writer' });
    fresh = h.addUser('newface', { subject: ids.newId('user') });
    host2 = h.addUser('otherhost', { subject: ids.newId('user'), role: 'streamer' });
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
    await fresh5();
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
    // The owner's and the moderator's dashboards read it; a viewer, the writer and a public reader do not.
    const mine = await h.http('GET', `/api/chat/channels/${channel}/moderation/help-notices`, { token: streamer.token });
    assert.strictEqual(mine.status, 200);
    assert.deepStrictEqual(mine.body.notices.map((x) => x.id), [n.id]);
    assert.strictEqual(mine.headers.get('cache-control'), 'private, no-store');
    const modRead = await h.http('GET', `/api/chat/channels/${channel}/moderation/help-notices`, { token: chmod.token });
    assert.deepStrictEqual([modRead.status, modRead.body.notices.map((x) => x.id)], [200, [n.id]], 'the moderator reads it too');
    for (const u of [viewer, writer]) assert.strictEqual((await h.http('GET', `/api/chat/channels/${channel}/moderation/help-notices`, { token: u.token })).status, 403);
    assert.strictEqual((await h.http('GET', `/api/chat/channels/${channel}/moderation/help-notices`)).status, 401);
    assert.ok(!await h.db.get("SELECT 1 FROM moderation_actions WHERE details::text LIKE '%want to be alive%'"), 'nothing on record');
    for (const ws of [host, mod, watch, w]) ws.close();
});

t('a pair over two lines in a stream\'s chat; the room\'s moderator has it elsewhere too, a moderator of another room never', async () => {
    await fresh5();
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
    assert.deepStrictEqual(notices(away).map((x) => x.id), [n.id], 'the room\'s moderator, wherever their socket is');
    assert.ok(![mod, elsewhere, w].some((ws) => notices(ws).length), 'not the moderator of another room, not the writer');
    assert.deepStrictEqual(pushes.map((p) => p.subjectId).sort(), [h.live.users.get(streamer.id).subject_id, h.live.users.get(chmod.id).subject_id].sort());
    for (const ws of [host, mod, elsewhere, away, w]) ws.close();
});

t('one notice per person per room in ten minutes, the count behind it when more follow', async () => {
    await fresh5();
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
    await fresh5();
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
    await fresh5();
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
    await fresh5();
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

// Lines without a socket (server/chat/internal-ingress.js): the bridge's chat copy and the log's line of a relayed message.
const bridge = (key, body) => h.http('POST', '/internal/chat/messages', { token: h.serviceToken(['chat.message.send']), body: { key, stream_id: stream, ...body } });
const relayLog = (key, body) => h.http('POST', '/internal/chat/moderation', { token: h.serviceToken(['chat.moderation.write']), body: { key, action: 'relay-log', stream_id: stream, ...body } });

t('a line over a bridge tells the streamer and names the platform; its log line is the same message, one notice', async () => {
    await fresh5();
    const [host, mod] = [await join(streamer, AT()), await join(chmod, AT())];
    assert.strictEqual((await bridge('hn:tw:1', { username: '[Twitch] NightOwl', message: 'gg that was close', source_platform: 'twitch' })).status, 200);
    await settle(host, mod);
    assert.ok(!notices(host).length && !pushes.length, 'an ordinary relayed line: nothing');
    const line = 'honestly i want to kill myself tonight';
    const sent = await bridge('hn:tw:2', { username: '[Twitch] NightOwl', message: line, source_platform: 'twitch' });
    assert.strictEqual(sent.status, 200);
    await settle(host, mod);
    const [n] = notices(host);
    assert.ok(n, 'the owner has it');
    assert.deepStrictEqual(notices(mod).map((x) => x.id), [n.id], 'and the room\'s moderator');
    assert.deepStrictEqual(n.who, { name: 'NightOwl', anon: false, platform: 'twitch', platform_name: 'Twitch' }, 'the name there, and where to answer');
    assert.deepStrictEqual([n.line, n.before, n.room.stream_id, n.room.channel_user_id], [line, ['gg that was close'], stream, streamer.id]);
    assert.ok(n.link.endsWith(`/dashboard/moderation?line=${sent.body.id}`), n.link);
    assert.deepStrictEqual(pushes.map((p) => p.title).sort(), ['NightOwl on Twitch may need help · Room Host', 'NightOwl on Twitch may need help · Room Host']);
    // The same message on the log, the raw name: no second notice, no count, no notification.
    assert.strictEqual((await relayLog('hn:tw:log', { platform: 'twitch', channel: 'roomhost', username: 'NightOwl', message: line })).status, 200);
    await settle(host, mod);
    assert.deepStrictEqual(notices(host).map((x) => [x.id, x.more]), [[n.id, 0]], 'one notice');
    assert.strictEqual(pushes.length, 2);
    // A retry of the bridge's line is the same line too.
    await bridge('hn:tw:2b', { username: '[Twitch] NightOwl', message: line, source_platform: 'twitch' });
    await settle(host, mod);
    assert.strictEqual(notices(host).length, 1);
    // Another line within ten minutes counts on the same notice; the dashboard reads the platform.
    await relayLog('hn:tw:log2', { platform: 'twitch', channel: 'roomhost', username: 'nightowl', message: 'nobody would miss me' });
    await settle(host, mod);
    assert.deepStrictEqual(notices(host).map((x) => [x.id, x.more]), [[n.id, 0], [n.id, 1]], 'the count, the same notice');
    assert.strictEqual(pushes.length, 2, 'no new notification');
    const read = await h.http('GET', `/api/chat/channels/${channel}/moderation/help-notices`, { token: streamer.token });
    assert.deepStrictEqual(read.body.notices.map((x) => [x.id, x.who.platform_name, x.who.anon]), [[n.id, 'Twitch', false]]);
    for (const ws of [host, mod]) ws.close();
});

t('a line on the log first (a hidden sender too), then its bridge copy: one notice; every platform by its name', async () => {
    await fresh5();
    const host = await join(streamer, AT());
    const line = 'i am going to hurt myself after this';
    await relayLog('hn:k:log', { platform: 'kick', channel: 'roomhost', username: 'QuietOne', message: line, hidden: true });
    await settle(host);
    const [n] = notices(host);
    assert.ok(n && n.who.platform === 'kick' && n.who.platform_name === 'Kick' && n.who.name === 'QuietOne', 'from the log, hidden or not');
    assert.ok(n.link.endsWith('/dashboard/moderation'), 'no line here to point at');
    await bridge('hn:k:copy', { username: '[Kick] QuietOne', message: line, source_platform: 'kick' });
    await settle(host);
    assert.deepStrictEqual(notices(host).map((x) => [x.id, x.more]), [[n.id, 0]], 'the bridge\'s copy is the same message');
    for (const [pf, name, label] of [['robotstreamer', 'RoboFan', 'RobotStreamer'], ['yt', 'TubeFan', 'YouTube']]) {
        await bridge(`hn:${pf}`, { username: name, message: 'he hits me when the stream ends', source_platform: pf });
        await settle(host);
        assert.ok(notices(host).some((x) => x.who.name === name && x.who.platform_name === label), label);
    }
    assert.strictEqual(new Set(notices(host).map((x) => x.id)).size, 3, 'one per person');
    host.close();
});

t('a bot\'s, the AI\'s or an integration\'s own line never raises one; nor a line of another type, or with no room', async () => {
    await fresh5();
    const host = await join(streamer, AT());
    const line = 'i want to kill myself';
    await bridge('hn:bot:1', { username: '[Twitch] Nightbot', message: line, source_platform: 'twitch', frame: { is_bot: true } });
    await bridge('hn:bot:2', { username: 'Vibe', message: line, source_platform: 'ai', frame: { is_ai: true } });
    await bridge('hn:bot:3', { username: '[Kick] Helper', message: line, source_platform: 'kick', frame: { is_ai: true } });
    await bridge('hn:bot:4', { username: '[Twitch] Tipper', message: 'i want to die', source_platform: 'twitch', message_type: 'donation' });
    await relayLog('hn:bot:6', { platform: 'twitch', channel: 'elsewhere', username: 'NoRoom', message: 'i want to die', stream_id: null });
    h.live.tokens.set('hbt_fresh_chat', { userId: fresh.id, apiScopes: ['read', 'chat'] });
    const app = await join(fresh, AT(), { bearer: 'hbt_fresh_chat' });
    await say(app, line);
    await settle(host, app);
    assert.ok(!notices(host).length && !pushes.length, 'nothing');
    for (const ws of [host, app]) ws.close();
});

t('a line over POST /api/chat/send goes to Global, which has no streamer: nobody is told, and it is sent as before', async () => {
    await fresh5();
    const host = await join(streamer, AT());
    const r = await h.http('POST', '/api/chat/send', { token: writer.token, body: { message: 'i want to kill myself' } });
    assert.strictEqual(r.status, 200);
    await settle(host);
    assert.ok(!notices(host).length && !pushes.length);
    host.close();
});

const NOTICES = (ch = channel) => `/api/chat/channels/${ch}/moderation/help-notices`;
const doneUrl = (ch, id) => `/api/chat/channels/${ch}/moderation/help-notices/${encodeURIComponent(id)}/done`;

t('the moderator\'s dashboard socket has it; Done by the moderator closes it for everybody, once', async () => {
    await fresh5();
    const [host, dash, watch, w] = [await join(streamer, {}), await join(chmod, {}), await join(viewer, AT()), await join(writer, AT())];
    await say(w, 'honestly i am not safe at home tonight');
    await settle(host, dash, watch, w);
    const [n] = notices(dash);
    assert.ok(n && n.done_at === null, 'the dashboard socket of the moderator, out of the room');
    assert.deepStrictEqual(notices(host).map((x) => x.id), [n.id]);
    // Another room's owner cannot close it: not through their room, and not through this one.
    const otherRoom = await h.http('POST', doneUrl(other, n.id), { token: host2.token });
    assert.strictEqual(otherRoom.status, 404, 'another room has no such notice');
    assert.strictEqual((await h.http('POST', doneUrl(channel, n.id), { token: host2.token })).status, 403);
    assert.strictEqual((await h.http('POST', doneUrl(channel, n.id), { token: viewer.token })).status, 403);
    assert.strictEqual((await h.http('POST', doneUrl(channel, n.id), { token: writer.token })).status, 403);
    assert.strictEqual((await h.http('POST', doneUrl(channel, 'hn_1_x_y'))).status, 401);
    assert.strictEqual((await h.http('POST', doneUrl(channel, 'nope'), { token: chmod.token })).status, 404);
    const before = h.chatServer._now();
    const r = await h.http('POST', doneUrl(channel, n.id), { token: chmod.token });
    assert.strictEqual(r.status, 200);
    assert.ok(Date.parse(r.body.notice.done_at) >= before - 1000, 'when');
    assert.deepStrictEqual(r.body.notice.done_by, { name: 'Mo Derator' }, 'who');
    await settle(host, dash, watch, w);
    for (const ws of [host, dash]) {
        const last = notices(ws).at(-1);
        assert.deepStrictEqual([last.id, last.done_at, last.done_by], [n.id, r.body.notice.done_at, r.body.notice.done_by], 'the live notice closes it on every dashboard');
    }
    assert.ok(!notices(watch).length && !notices(w).length, 'the viewer and the writer get nothing of it');
    const row = await h.db.get('SELECT done_by, done_at FROM chat_help_notices WHERE id = ?', [n.id]);
    assert.strictEqual(Number(row.done_by), chmod.id, 'kept: who and when');
    assert.deepStrictEqual((await h.http('GET', NOTICES(), { token: streamer.token })).body.notices, [], 'no longer open');
    // Done twice is not an error: the first Done stands, and nothing goes out again.
    const sent = notices(host).length;
    const again = await h.http('POST', doneUrl(channel, n.id), { token: streamer.token });
    assert.deepStrictEqual([again.status, again.body.notice.done_at, again.body.notice.done_by], [200, r.body.notice.done_at, r.body.notice.done_by]);
    await settle(host, dash);
    assert.strictEqual(notices(host).length, sent);
    // A line after Done is a new notice, and a new notification.
    const pushed = pushes.length;
    await say(w, 'i want to die, i mean it');
    await settle(host, dash, w);
    const next = notices(host).at(-1);
    assert.ok(next.id !== n.id && next.done_at === null, 'a new one');
    assert.strictEqual(pushes.length, pushed + 2, 'the owner and the moderator are told again');
    for (const ws of [host, dash, watch, w]) ws.close();
});

t('a moderator who was removed gets nothing from that moment, also on a socket that was already open', async () => {
    await fresh5();
    const [host, dash, w] = [await join(streamer, {}), await join(chmod, {}), await join(writer, AT())];
    const off = await h.http('DELETE', `/api/chat/channels/${channel}/mods/${chmod.id}`, { token: streamer.token });
    assert.strictEqual(off.status, 200);
    await say(w, 'i want to hurt myself tonight');
    await settle(host, dash, w);
    const [n] = notices(host);
    assert.ok(n, 'the owner has it');
    assert.ok(!notices(dash).length, 'the open socket of the removed moderator has nothing');
    assert.deepStrictEqual(pushes.map((p) => p.subjectId), [h.live.users.get(streamer.id).subject_id], 'and no notification');
    assert.strictEqual((await h.http('GET', NOTICES(), { token: chmod.token })).status, 403);
    assert.strictEqual((await h.http('POST', doneUrl(channel, n.id), { token: chmod.token })).status, 403);
    await h.http('POST', doneUrl(channel, n.id), { token: streamer.token });
    await settle(host, dash);
    assert.ok(!notices(dash).length, 'nor the Done');
    await h.db.run('INSERT INTO channel_moderators (channel_id, user_id, added_by) VALUES (?, ?, ?)', [channel, chmod.id, streamer.id]);
    for (const ws of [host, dash, w]) ws.close();
});

t('a notice goes by itself after a week', async () => {
    await fresh5();
    const helpNotice = require('../server/chat/help-notice');
    const [host, w] = [await join(streamer, AT()), await join(writer, AT())];
    await say(w, 'nobody would miss me if i was gone');
    await settle(host, w);
    const [n] = notices(host);
    const read = async () => (await h.http('GET', NOTICES(), { token: streamer.token })).body.notices.map((x) => x.id);
    assert.deepStrictEqual(await read(), [n.id]);
    await h.db.run("UPDATE chat_help_notices SET created_at = created_at - interval '6 days 23 hours' WHERE id = ?", [n.id]);
    assert.deepStrictEqual(await read(), [n.id], 'still there before the week is out');
    await h.db.run("UPDATE chat_help_notices SET created_at = created_at - interval '2 hours' WHERE id = ?", [n.id]);
    assert.deepStrictEqual(await read(), [], 'gone after it');
    assert.ok(!await h.db.get('SELECT 1 FROM chat_help_notices WHERE id = ?', [n.id]), 'and out of the table');
    assert.strictEqual((await h.http('POST', doneUrl(channel, n.id), { token: streamer.token })).status, 404);
    h.advance(helpNotice.QUIET_MS);
    await say(w, 'i want to die');
    await settle(host, w);
    const later = notices(host).at(-1);
    assert.strictEqual(await helpNotice.prune(Date.now() + 6 * 24 * 3600 * 1000), 0);
    assert.strictEqual(await helpNotice.prune(Date.now() + 8 * 24 * 3600 * 1000), 1, 'the server\'s loop takes them out too');
    assert.ok(!await h.db.get('SELECT 1 FROM chat_help_notices WHERE id = ?', [later.id]));
    for (const ws of [host, w]) ws.close();
});

t('export and erasure know the notices: an erased writer\'s go at once, a closer\'s id leaves', async () => {
    await fresh5();
    const accountData = require('../server/chat/account-data');
    const [host, w, f] = [await join(streamer, AT()), await join(writer, AT()), await join(fresh, AT())];
    await say(w, 'he hits me when the stream ends');
    await say(f, 'i am going to hurt myself');
    await settle(host, w, f);
    const [mine, theirs] = ['he hits me when the stream ends', 'i am going to hurt myself'].map((l) => notices(host).find((x) => x.line === l));
    await h.http('POST', doneUrl(channel, theirs.id), { token: chmod.token });
    const ev = (type, payload) => ({ event_id: ids.newId('event'), event_type: type, version: 1, source: 'network', actor: { type: 'user', id: payload.subject },
        timestamp: new Date().toISOString(), visibility: 'internal', subject: { type: 'user', id: payload.subject }, payload });
    const sent = [];
    const send = async (p, body) => { sent.push(body); return { ok: true, status: 200 }; };
    const exportOf = async (u) => {
        sent.length = 0;
        await accountData.apply(ev('network.account.export_requested', { export_id: `exp_${ids.ulid()}`, subject: h.live.users.get(u.id).subject_id,
            requested_at: new Date().toISOString(), deadline: new Date(Date.now() + 1800000).toISOString() }), { send });
        return Object.fromEntries(sent[0].files.map((x) => [x.name, x.content]));
    };
    const wf = await exportOf(writer);
    assert.deepStrictEqual(wf['help_notices_about_you.json'].map((r) => [r.id, r.line, 'done_by' in r]), [[mine.id, mine.line, false]], 'theirs, without who closed it');
    const mf = await exportOf(chmod);
    assert.deepStrictEqual(mf['help_notices_you_closed.json'].map((r) => [r.id, 'line' in r]), [[theirs.id, false]], 'the one they closed, without the other person\'s line');
    for (const u of [writer, chmod]) {
        await accountData.apply(ev('network.account.deleted', { deletion_id: `del_${ids.ulid()}`, subject: h.live.users.get(u.id).subject_id, aliases: [],
            requested_at: new Date().toISOString(), deleted_at: new Date().toISOString() }), { send });
    }
    assert.ok(!await h.db.get('SELECT 1 FROM chat_help_notices WHERE id = ?', [mine.id]), 'the erased writer\'s notice goes, name and line');
    const kept = await h.db.get('SELECT writer_name, done_by, done_at FROM chat_help_notices WHERE id = ?', [theirs.id]);
    assert.ok(kept && kept.done_by === null && kept.done_at, 'another person\'s stays Done, without the erased closer');
    assert.ok(!JSON.stringify((await h.http('GET', NOTICES(), { token: streamer.token })).body).includes('Sam Writer'), 'the name is nowhere');
    for (const ws of [host, w, f]) ws.close();
});

t.run(async () => { require('../server/inbox/notify')._setPush(null); if (h && h.close) await h.close(); });
