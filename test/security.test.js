'use strict';
/**
 * Security regressions on the /ws/chat protocol and the client-address rules:
 *   - a moderator in an OFFLINE channel room bans/unbans in that channel, never site-wide;
 *   - command output (/me, /tts, /clear, /slow, ban notices) stays in the sender's room;
 *   - /me and /tts obey the channel's chat rules (followers-only, slur filter, IP approval);
 *   - joining the channel room without the stream id does not skip slow mode or IP approval;
 *   - CF-Connecting-IP / X-Forwarded-For are only believed when the request came from Cloudflare.
 */
const assert = require('assert');
const WebSocket = require('ws');
const { ids: subjectIds } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('security');
let h, streamer, other, mod, alice, bob, chanX, chanY, streamX;

async function joined(opts, join) {
    const ws = await h.ws(opts);
    ws.sendJson({ type: 'join', ...(join || {}), ...(opts.token ? { token: opts.token } : {}) });
    await ws.next((m) => m.type === 'auth');
    return ws;
}

t('boot', async () => {
    h = await boot();
    h.negMs = 20;
    h.refusedMs = 50;
    streamer = h.addUser('xstreamer', { subject: subjectIds.newId('user'), role: 'streamer' });
    other = h.addUser('ystreamer', { subject: subjectIds.newId('user'), role: 'streamer' });
    mod = h.addUser('xmod', { subject: subjectIds.newId('user') });
    alice = h.addUser('alice', { subject: subjectIds.newId('user') });
    bob = h.addUser('bob', { subject: subjectIds.newId('user') });
    chanX = h.addChannel(streamer.id, { moderators: [mod.id] });
    chanY = h.addChannel(other.id);
    streamX = h.addStream(streamer.id, chanX);
    h.addStream(other.id, chanY, { is_live: 0 });
    await h.ctx.sync();
});

t('offline channel room: a streamer\'s /ban and /timeout stay in their channel (never a site ban)', async () => {
    const own = await joined({ ip: '198.51.100.1', token: streamer.token }, { channelUserId: streamer.id });
    own.sendJson({ type: 'chat', message: '/ban bob' });
    await own.next((m) => m.type === 'system' && m.message === 'bob has been banned.');
    const ban = h.live.effects.filter((e) => e.name === 'ban' && e.body.user_id === bob.id).pop();
    assert.strictEqual(ban.body.stream_id, streamX, 'channel-room ban is scoped to the channel\'s stream, not site-wide (null)');
    await h.tick(1100);
    own.sendJson({ type: 'chat', message: '/timeout alice 60' });
    await own.next((m) => m.type === 'system' && /alice timed out/.test(m.message));
    const to = h.live.effects.filter((e) => e.name === 'ban' && e.body.user_id === alice.id).pop();
    assert.strictEqual(to.body.stream_id, streamX);
    // /unban from the channel room must not reach for site-wide rows either.
    await h.tick(1100);
    own.sendJson({ type: 'chat', message: '/unban bob' });
    await own.next((m) => m.type === 'system' && m.message === 'bob has been unbanned.');
    const unban = h.live.effects.filter((e) => e.name === 'ban' && e.body.action === 'unban').pop();
    assert.strictEqual(unban.body.stream_id, streamX);
    const legacy = h.addUser('legacy_viewer');
    await h.ctx.upsertUser(h.live.users.get(legacy.id));
    // Every effect except live-context's batched telemetry, which its own real 2s timer sends whenever it fires (a join's
    // ip-log landing inside this window made the count one higher on a slow runner).
    const BATCHED = new Set(['ip-log', 'viewer-counts', 'viewer-snapshots']);
    const sent = () => h.live.effects.filter((e) => !BATCHED.has(e.name));
    const numEffects = sent().length;
    await h.tick(1100);
    own.sendJson({ type: 'chat', message: '/ban legacy_viewer' });
    await own.next((m) => m.type === 'system' && m.message === 'No verified target found.');
    assert.deepStrictEqual(sent().slice(numEffects), [], 'no moderation effect when the target lacks a subject');
    h.live.clearBans();
    await h.ctx.invalidateBans();
    own.close();
});

t('/me, /clear and ban notices from global chat or a channel room stay in that room', async () => {
    const globalWs = await joined({ ip: '198.51.100.10' });
    const roomY = await joined({ ip: '198.51.100.11', token: bob.token }, { channelUserId: other.id });
    const fromGlobal = await joined({ ip: '198.51.100.12', token: alice.token });
    fromGlobal.sendJson({ type: 'chat', message: '/me waves from global' });
    await globalWs.next((m) => m.type === 'chat' && /waves from global/.test(m.message));
    assert.ok(await roomY.quiet((m) => /waves from global/.test(m.message || '')), '/me from global chat leaked into channel Y');

    const roomX = await joined({ ip: '198.51.100.13', token: streamer.token }, { channelUserId: streamer.id });
    const roomXviewer = await joined({ ip: '198.51.100.14', token: alice.token }, { channelUserId: streamer.id });
    await h.tick(1100);
    roomX.sendJson({ type: 'chat', message: '/me says hi in X' });
    await roomXviewer.next((m) => m.type === 'chat' && /says hi in X/.test(m.message));
    assert.ok(await roomY.quiet((m) => /says hi in X/.test(m.message || '')), '/me leaked into channel Y');
    assert.ok(await globalWs.quiet((m) => /says hi in X/.test(m.message || '')), '/me leaked into global chat');
    await h.tick(1100);
    roomX.sendJson({ type: 'chat', message: '/clear' });
    await roomXviewer.next((m) => m.type === 'clear');
    assert.ok(await roomY.quiet((m) => m.type === 'clear'), 'channel X\'s /clear cleared channel Y');
    assert.ok(await globalWs.quiet((m) => m.type === 'clear'), 'channel X\'s /clear cleared global chat');
    await h.tick(1100);
    roomX.sendJson({ type: 'chat', message: '/ban bob' });
    await roomXviewer.next((m) => m.type === 'system' && m.message === 'bob has been banned.');
    assert.ok(await globalWs.quiet((m) => m.message === 'bob has been banned.'), 'ban notice leaked into global chat');
    h.live.clearBans();
    await h.ctx.invalidateBans();
    for (const w of [globalWs, roomY, fromGlobal, roomX, roomXviewer]) w.close();
});

t('/me and /tts obey followers-only and the slur filter', async () => {
    await h.setChannelSettings(chanX, { followers_only: 1, slur_filter_enabled: 1, slur_filter_terms: 'bannedword' });
    const viewer = await joined({ ip: '198.51.100.20', token: streamer.token, stream: streamX }, { streamId: streamX });
    const bobWs = await joined({ ip: '198.51.100.21', token: bob.token, stream: streamX }, { streamId: streamX });
    bobWs.sendJson({ type: 'chat', message: 'plain line' });
    await bobWs.next((m) => m.type === 'system' && /followers-only/.test(m.message));
    await h.tick(1100);
    bobWs.sendJson({ type: 'chat', message: '/me sneaks past followers-only' });
    await h.tick(1100);
    bobWs.sendJson({ type: 'chat', message: '/tts sneaks past followers-only' });
    assert.ok(await viewer.quiet((m) => /sneaks past/.test(m.message || '')), '/me or /tts bypassed followers-only');

    h.live.follows.set(bob.id, [streamer.id]);
    await h.setChannelSettings(chanX, { slur_filter_enabled: 1, slur_filter_terms: 'bannedword' });
    const bob2 = await joined({ ip: '198.51.100.22', token: bob.token, stream: streamX }, { streamId: streamX });
    bob2.sendJson({ type: 'chat', message: '/me says bannedword' });
    await bob2.next((m) => m.type === 'slur-blocked');
    await h.tick(1100);
    bob2.sendJson({ type: 'chat', message: '/tts bannedword' });
    await bob2.next((m) => m.type === 'slur-blocked');
    assert.ok(await viewer.quiet((m) => /bannedword/.test(m.message || '')), 'slur filter bypassed by /me or /tts');
    await h.setChannelSettings(chanX, null);
    for (const w of [viewer, bobWs, bob2]) w.close();
});

t('global chat holds the built-in slurs back, /me included, without telling their writer; an offline channel room keeps its streamer\'s choice', async () => {
    const slur = ['k', 'y', 'k', 'e'].join('');   // one of the built-in antisemitic patterns, spelled out at run time
    const reader = await joined({ ip: '198.51.100.40', token: streamer.token }, {});
    const bobG = await joined({ ip: '198.51.100.41', token: bob.token }, {});
    bobG.sendJson({ type: 'chat', message: `you ${slur}` });
    const own = await bobG.next((m) => m.type === 'chat' && m.message === `you ${slur}`);
    assert.ok(own.id && !('held' in own), 'its writer sees it as any other line');
    await h.tick(1100);
    bobG.sendJson({ type: 'chat', message: `/me says ${slur}` });
    await bobG.next((m) => new RegExp(slur).test(m.message || '') && /says/.test(m.message));
    assert.ok(await reader.quiet((m) => new RegExp(slur).test(m.message || '')), 'a slur reached global chat');
    await h.tick(1100);
    bobG.sendJson({ type: 'chat', message: 'a perfectly ordinary line' });
    await reader.next((m) => m.type === 'chat' && m.message === 'a perfectly ordinary line');
    // An offline channel's room is the streamer's own: no global rule there (their Anti-Slur Nudge is off).
    const room = await joined({ ip: '198.51.100.42', token: bob.token }, { channelUserId: other.id });
    room.sendJson({ type: 'chat', message: `quoting ${slur} in a channel room` });
    await room.next((m) => m.type === 'chat' && m.message === `quoting ${slur} in a channel room`);
    for (const w of [reader, bobG, room]) w.close();
});

t('the global feed does not mirror a slur spelled a letter a line, a wall or a line of symbols from a channel room; in global chat such a run is held and a wall refused', async () => {
    // 2026-10-24: walls of block characters, then a slur one letter per line in goosely's offline channel, all on
    // openvibe.chat's front page. The lines stay in their own room (the streamer's rules); the global room has OpenVibe's.
    const letters = ['k', 'y', 'k', 'e'];   // a built-in pattern, spelled out at run time as above
    const reader = await joined({ ip: '198.51.100.43', token: streamer.token }, {});
    const theirs = (await h.ctx.getChannelByUserId(other.id)).id;
    await h.setChannelSettings(theirs, { slur_filter_enabled: 1 });   // the word rules are the streamer's own (global-held-lines.test.js); walls go for every room
    const own = await joined({ ip: '198.51.100.44', token: bob.token }, { channelUserId: other.id });
    const said = async (ws, line) => { ws.sendJson({ type: 'chat', message: line }); await h.tick(1100); };
    const wall = '\u2591\u2592\u2593'.repeat(60);
    await said(own, wall);
    await said(own, '%%%%%%');
    await reader._barrier();
    assert.ok(own.all.some((m) => m.type === 'chat' && m.message === wall), 'the wall stays in its own room');
    assert.ok(reader.all.every((m) => m.message !== wall && m.message !== '%%%%%%'), 'a wall or a line of symbols reached the global feed');
    for (const l of letters.slice(0, -1)) await said(own, l);
    await reader._barrier();
    const mirrored = reader.all.filter((m) => m.type === 'chat' && letters.includes(m.message)).map((m) => m.id);
    assert.strictEqual(mirrored.length, 3, 'single letters on their own are mirrored');
    own.sendJson({ type: 'chat', message: letters[letters.length - 1] });
    const gone = await reader.next((m) => m.type === 'delete-messages');
    assert.deepStrictEqual(gone.ids.map(Number).sort(), mirrored.map(Number).sort(), 'the run is taken off the global feed');
    await h.settle(reader);
    assert.strictEqual(reader.all.filter((m) => m.type === 'chat' && letters.includes(m.message)).length, 3, 'the last letter is not mirrored');

    // Global chat itself: the run is held like a slur said whole, and its earlier lines go for everybody else.
    await h.tick(1100);
    const bobG = await joined({ ip: '198.51.100.45', token: bob.token }, {});
    for (const l of letters.slice(0, -1)) await said(bobG, l);
    bobG.sendJson({ type: 'chat', message: letters[letters.length - 1] });
    await bobG.next((m) => m.type === 'chat' && m.message === letters[letters.length - 1]);
    const deleted = await reader.next((m) => m.type === 'delete-messages' && m.ids.length === 3);
    for (const id of deleted.ids) assert.strictEqual(Number((await h.db.get('SELECT is_deleted FROM chat_messages WHERE id = ?', [id])).is_deleted), 1);

    // A wall typed in global chat itself is refused at send time; one short piece repeated is a wall too (10-24 16:27).
    await h.tick(1100);
    const repeated = '[8]'.repeat(167);
    bobG.sendJson({ type: 'chat', message: repeated });
    await bobG.next((m) => m.type === 'system' && /global chat does not allow walls/.test(m.message));
    assert.ok(await reader.quiet((m) => m.message === repeated), 'a repeated wall reached global chat');
    await said(own, repeated);
    assert.ok(await reader.quiet((m) => m.message === repeated), 'a repeated wall was mirrored to the global feed');

    // The history the front page and every site's global feed read: none of it.
    const hist = await (await fetch(`${h.base}/api/chat/global/history?limit=200`)).json();
    const lines = hist.messages.map((m) => m.message);
    assert.ok(!lines.includes(wall) && !lines.includes('%%%%%%'), 'history shows the wall');
    assert.ok(!hist.messages.some((m) => letters.includes(m.message)), 'history shows the spelled run');
    const page = await (await fetch(`${h.base}/`)).text();
    assert.ok(!page.includes('\u2591\u2592\u2593\u2591'), 'the front page shows the wall');
    for (const w of [reader, own, bobG]) w.close();
});

t('joining the channel room without the stream id does not skip slow mode or IP approval', async () => {
    const own = await joined({ ip: '198.51.100.30', token: streamer.token, stream: streamX }, { streamId: streamX });
    own.sendJson({ type: 'chat', message: '/slow 30' });
    await own.next((m) => m.type === 'slowmode');
    const sneaky = await joined({ ip: '198.51.100.31', token: alice.token }, { channelUserId: streamer.id });
    sneaky.sendJson({ type: 'chat', message: 'first' });
    await own.next((m) => m.type === 'chat' && m.message === 'first');
    await h.tick(1100);
    sneaky.sendJson({ type: 'chat', message: 'second within slow mode' });
    await sneaky.next((m) => m.type === 'system' && /too fast/.test(m.message));
    assert.ok(await own.quiet((m) => m.message === 'second within slow mode'), 'slow mode bypassed from the channel room');
    // (/slow 30 is the channel's saved setting now; the policy set below replaces it)

    await h.setChannelSettings(chanX, { ip_approval_mode: 1 });
    const fresh = await joined({ ip: '198.51.100.32' }, { channelUserId: streamer.id });
    fresh.sendJson({ type: 'chat', message: 'unapproved hello' });
    await fresh.next((m) => m.type === 'system' && /IP approval mode/.test(m.message));
    assert.ok(await own.quiet((m) => m.message === 'unapproved hello'), 'IP approval bypassed from the channel room');
    assert.ok(await h.db.get("SELECT 1 FROM pending_ip_messages WHERE message = 'unapproved hello'"), 'held for review');
    await h.tick(1100);
    fresh.sendJson({ type: 'chat', message: '/me unapproved action' });
    assert.ok(await own.quiet((m) => /unapproved action/.test(m.message || '')), '/me bypassed IP approval');
    await h.setChannelSettings(chanX, null);
    for (const w of [own, sneaky, fresh]) w.close();
});

t('a catastrophic custom slur regex cannot freeze the chat server', async () => {
    await h.setChannelSettings(chanX, { slur_filter_enabled: 1, slur_filter_use_builtin: 0, slur_filter_regexes: '^(a|a)*$' });
    const viewer = await joined({ ip: '198.51.100.40', token: streamer.token, stream: streamX }, { streamId: streamX });
    const bobWs = await joined({ ip: '198.51.100.41', token: bob.token, stream: streamX }, { streamId: streamX });
    const line = 'a'.repeat(30) + 'b';
    const started = Date.now();
    bobWs.sendJson({ type: 'chat', message: line });
    await viewer.next((m) => m.type === 'chat' && m.message === line, 20000);
    assert.ok(Date.now() - started < 1500, `chat blocked for ${Date.now() - started}ms by a streamer regex`);
    await h.setChannelSettings(chanX, null);
    for (const w of [viewer, bobWs]) w.close();
});

function rawWs(headers) {
    return new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${h.port}/ws/chat`, { headers: { origin: 'https://openvibe.live', ...headers } });
        ws.on('open', () => resolve({ ws, open: ws.readyState === WebSocket.OPEN }));
        ws.on('close', () => resolve({ ws, open: false }));
        ws.on('error', () => resolve({ ws, open: false }));
    });
}

t('CF-Connecting-IP / X-Forwarded-For are believed only from Cloudflare', async () => {
    // The attacker reaches nginx directly (a DNS-only host such as ingest.openvibe.live): nginx
    // sets X-Real-IP / appends X-Forwarded-For with the real peer; CF-Connecting-IP is forged.
    h.live.addBan({ ip_address: '192.0.2.66' });
    await h.ctx.invalidateBans();
    const direct = await rawWs({ 'x-real-ip': '192.0.2.66', 'x-forwarded-for': '203.0.113.200, 192.0.2.66', 'cf-connecting-ip': '203.0.113.200' });
    assert.strictEqual(direct.open, false, 'banned address evaded the ban with a forged CF-Connecting-IP');
    // Through Cloudflare (peer in Cloudflare's ranges) the header is the visitor.
    const viaCf = await rawWs({ 'x-real-ip': '104.16.0.9', 'x-forwarded-for': '203.0.113.201, 104.16.0.9', 'cf-connecting-ip': '203.0.113.201' });
    assert.strictEqual(viaCf.open, true);
    await h.waitFor(() => [...h.chatServer.clients.values()].some((c) => c.ip === '203.0.113.201'), 'registered Cloudflare visitor');
    const ips = [...h.chatServer.clients.values()].map((c) => c.ip);
    assert.ok(ips.includes('203.0.113.201'), `Cloudflare visitor address used (${ips})`);
    viaCf.ws.close();
    // REST: the ban middleware and the rate limiter key on the same rule.
    const r = await h.http('GET', '/api/chat/filters/friendly', { headers: { 'X-Forwarded-For': '203.0.113.200, 192.0.2.66', 'X-Real-IP': '192.0.2.66' } });
    assert.strictEqual(r.status, 403, 'REST IP ban evaded with a forged X-Forwarded-For');
    const ok = await h.http('GET', '/api/chat/filters/friendly', { headers: { 'X-Forwarded-For': '203.0.113.202, 104.16.0.9', 'X-Real-IP': '104.16.0.9' } });
    assert.strictEqual(ok.status, 200);
    h.live.clearBans();
    await h.ctx.invalidateBans();
});

t('/spoiler sends the message hidden as ||text||, on the ordinary path; with no text it answers how to use it', async () => {
    const viewer = await joined({ ip: '198.51.100.30' });
    const sender = await joined({ ip: '198.51.100.31' });   // signed out: alice's slow-mode state belongs to a later case
    sender.sendJson({ type: 'chat', message: '/spoiler the ghost was ||Bob' });
    const got = await viewer.next((m) => m.type === 'chat' && /ghost/.test(m.message || ''));
    assert.strictEqual(got.message, '||the ghost was Bob||', 'one spoiler: markers inside are dropped');
    assert.ok(!got.is_action, 'an ordinary message, not a /me action');
    await h.tick(1100);
    sender.sendJson({ type: 'chat', message: '/SPOILER   ' });
    await sender.next((m) => m.type === 'system' && /^Usage: \/spoiler <text>/.test(m.message));
    assert.ok(await viewer.quiet((m) => m.type === 'chat' && /^\|\|/.test(m.message || '') && m !== got), 'nothing sent');
    sender.close();
    viewer.close();
});

t.run(() => h && h.close());
