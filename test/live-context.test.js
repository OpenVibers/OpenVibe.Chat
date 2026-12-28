'use strict';
/**
 * The Live adapter's promises: a chat message makes no read call to Live (only its one effect),
 * warm caches answer while Live is slow or down (stale values, no gaps on invalidation), and ban
 * evaluation matches Live's SQL, except that a ban ends at its expires_at instant: Live's TEXT
 * comparison kept an ISO timeout ('…T…Z') active until the end of that UTC day.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('live-context');
let h, streamer, alice, mod, channelId, streamId, aliceWs, watcher;

t('boot', async () => {
    h = await boot();
    h.chatServer.DEFAULT_RATE_LIMIT_MS = 0;   // the per-second limit is its own test
    streamer = h.addUser('streamer', { role: 'streamer' });
    alice = h.addUser('alice');
    mod = h.addUser('moddy');
    channelId = h.addChannel(streamer.id, { moderators: [mod.id], settings: { max_message_length: 60 } });
    // The settings and moderator rows are Chat's own (C-04 done); seed them here.
    await h.setChannelSettings(channelId, { max_message_length: 60 });
    await h.db.addChannelModerator(channelId, mod.id, streamer.id);
    streamId = h.addStream(streamer.id, channelId);
    h.live.follows.set(alice.id, [streamer.id]);
    await h.ctx.sync();
});

t('no read call to Live per chat message (only the one effect)', async () => {
    aliceWs = await h.ws({ ip: '198.51.100.70', token: alice.token, stream: streamId });
    aliceWs.sendJson({ type: 'join', streamId, token: alice.token });
    await aliceWs.next((m) => m.type === 'auth');
    watcher = await h.ws({ ip: '198.51.100.71', stream: streamId });
    watcher.sendJson({ type: 'join', streamId });
    await watcher.next((m) => m.type === 'auth');
    await h.settle();
    const mark = h.live.requests.length;
    for (let i = 0; i < 3; i++) {
        aliceWs.sendJson({ type: 'chat', message: `msg ${i}` });
        await watcher.next((m) => m.type === 'chat' && m.message === `msg ${i}`);
    }
    await h.settle();
    const during = h.live.requests.slice(mark);
    const reads = during.filter((p) => p.startsWith('/internal/chat-context/') && !/\/(streams|users|managed-streams|channels|bans|settings)(\/active)?$/.test(p.replace(/\?.*$/, '')));
    assert.deepStrictEqual(reads, [], `per-message reads: ${JSON.stringify(reads)}`);
    assert.strictEqual(during.filter((p) => p === '/internal/chat-effects/chat-message').length, 3, 'one effect per message');
});

t('channel rules come from the local settings row: message length', async () => {
    aliceWs.sendJson({ type: 'chat', message: 'x'.repeat(61) });
    await aliceWs.next((m) => m.type === 'system' && m.message === 'Message too long. Max 60 characters.');
});

t('Live down: chat keeps flowing from caches; new tokens fall back to anonymous', async () => {
    h.live.down = true;
    aliceWs.sendJson({ type: 'chat', message: 'while Live is down' });
    await watcher.next((m) => m.type === 'chat' && m.message === 'while Live is down');
    const late = h.addUser('late');
    const ws = await h.ws({ ip: '198.51.100.72', token: late.token });
    ws.sendJson({ type: 'join', token: late.token });
    const auth = await ws.next((m) => m.type === 'auth', 8000);
    assert.strictEqual(auth.authenticated, false);
    assert.match(auth.username, /^anon9\d{8}$/, 'a temporary anon number while Live cannot allocate one');
    ws.close();
    h.live.down = false;
});

t('invalidation never leaves a gap: a moderator stays a moderator while the policy reloads', async () => {
    await h.ctx.invalidateChannel(channelId);
    assert.strictEqual(await h.ctx.isChannelModerator(mod.id, channelId), true);
    // A moderator removed from Chat's own row loses the power.
    await h.db.removeChannelModerator(channelId, mod.id);
    assert.strictEqual(await h.ctx.isChannelModerator(mod.id, channelId), false);
});

t('bans: user/stream/site scope, CIDR, and expires_at read as an instant (ISO or SQLite format)', async () => {
    const past = h.sqliteNow(-60e3);
    const future = h.sqliteNow(3600e3);
    h.live.addBan({ user_id: alice.id, stream_id: streamId, expires_at: future });
    h.live.addBan({ user_id: mod.id, expires_at: past });
    h.live.addBan({ ip_address: '2001:db8:1::/48' });
    // A timeout written as ISO (what /timeout stores) a minute AGO sorts after today's
    // 'YYYY-MM-DD HH:MM:SS' ('T' > ' '), so Live's TEXT comparison kept it active until the day
    // ended. Chat reads the instant: it is over. One ending in a minute is still on.
    const isoPast = new Date(Date.now() - 60e3).toISOString();
    const other = h.addUser('other');
    h.live.addBan({ user_id: other.id, expires_at: isoPast });
    const third = h.addUser('third');
    h.live.addBan({ user_id: third.id, expires_at: new Date(Date.now() + 60e3).toISOString() });
    const weird = h.addUser('weird');
    h.live.addBan({ user_id: weird.id, expires_at: 'not a date' });
    await h.ctx.invalidateBans();
    assert.strictEqual(h.ctx.isUserBanned(alice.id, streamId), true);
    assert.strictEqual(h.ctx.isUserBanned(alice.id, 999), false, 'stream ban stays in its stream');
    assert.strictEqual(h.ctx.isUserBanned(mod.id, streamId), false, 'expired');
    assert.strictEqual(h.ctx.isIpBanned('2001:db8:1:ffff::1', null), true);
    assert.strictEqual(h.ctx.isIpBanned('::ffff:10.0.0.1', null), false);
    assert.strictEqual(h.ctx.isUserBanned(other.id, null), false, 'an ISO timeout that ended a minute ago is over (Live kept it until midnight UTC)');
    assert.strictEqual(h.ctx.isUserBanned(third.id, null), true, 'an ISO timeout ending in a minute is on');
    assert.strictEqual(h.ctx.isUserBanned(weird.id, null), true, 'a value that is not a date keeps Live’s TEXT comparison');
    h.live.clearBans();
    await h.ctx.invalidateBans();
    assert.strictEqual(h.ctx.isUserBanned(alice.id, streamId), false);
});

t('a ban written through Live is in Chat’s cache when the effect answers, even with a refresh in flight', async () => {
    const target = h.addUser('target');
    const inFlight = h.ctx.refreshBans();   // left before the ban is written: it cannot have it
    await h.ctx.effects.ban({ action: 'ban', user_id: target.id, stream_id: streamId, actor_user_id: mod.id, moderation_stream_id: streamId, reason: 'test', banned_by: mod.id });
    assert.strictEqual(h.ctx.isUserBanned(target.id, streamId), true, 'in effect by the time the moderator is answered');
    await inFlight;
    h.live.clearBans();
    await h.ctx.invalidateBans();
    assert.strictEqual(h.ctx.isUserBanned(target.id, streamId), false);
});

t('a robot command names the watched stream to Live only when there is one (plan card 84)', async () => {
    const before = h.live.effects.length;
    await h.ctx.effects.hardwareCommand(streamer.id, 'forward', 'Alice', { userId: alice.id, streamId });
    await h.ctx.effects.hardwareCommand(streamer.id, 'forward', 'Alice', { userId: alice.id, streamId: null });
    await h.ctx.effects.hardwareCommand(streamer.id, 'forward', 'Alice', { userId: alice.id, streamId: 'nope' });
    await h.ctx.effects.hardwareCommand(streamer.id, 'forward', 'Alice', { userId: alice.id });
    const sent = h.live.effects.slice(before).filter((e) => e.name === 'hardware').map((e) => e.body);
    assert.deepStrictEqual(sent.map((b) => b.stream_id), [streamId, undefined, undefined, undefined]);
    assert.ok(sent.slice(1).every((b) => !('stream_id' in b)), 'no stream, no stream_id field: Live keeps the channel robot');
    assert.ok(sent.every((b) => b.streamer_user_id === streamer.id && b.from_user_id === alice.id));
});

t('followers-only uses the viewer’s warm follow list', async () => {
    await h.setChannelSettings(channelId, { followers_only: 1 });
    const stranger = h.addUser('stranger');
    await h.ctx.sync();
    const ws = await h.ws({ ip: '198.51.100.73', token: stranger.token, stream: streamId });
    ws.sendJson({ type: 'join', streamId, token: stranger.token });
    await ws.next((m) => m.type === 'auth');
    ws.sendJson({ type: 'chat', message: 'let me talk' });
    await ws.next((m) => m.type === 'system' && m.message === 'This chat is currently followers-only.');
    aliceWs.sendJson({ type: 'chat', message: 'I follow' });
    await watcher.next((m) => m.type === 'chat' && m.message === 'I follow');
    ws.close();
});

t.run(async () => { for (const w of [aliceWs, watcher]) { try { w.close(); } catch { /* */ } } if (h) await h.close(); });
