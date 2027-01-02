'use strict';
/**
 * Ban once (server/chat/ban-once.js): a ban, time-out or lift in a stream's room also goes to OpenRestream's
 * POST /api/v1/streams/:id/moderation (openre.chat-moderate-request@1), faked here, for a streamer who switched it on.
 *
 *   - the setting beside One chat everywhere: off by default, refused while the server has the lines of OpenRestream off
 *   - off for the streamer: nothing goes; on: a channel moderator's ban, time-out and lift of an OpenVibe person whose
 *     Kick account wrote here (linked and shown, Network's chatters) go with the streamer named and who acted in the reason
 *   - a relayed Twitch name banned from the channel goes with its platform id; hidden only, nothing
 *   - a relayed name of another platform (Telegram, one only the catalogue knows) is banned here only, and the moderator
 *     is told so quietly, by the platform's name, once
 *   - staff who are not the channel's moderators, a viewer without rights, a person without a link: nothing goes
 *   - a refusal there is told quietly to the moderator, once; OpenRestream away is tried three times; the act stands
 *   - a lift made while the ban is still being tried goes after it, never before
 */
const assert = require('assert');
const http = require('http');
const { ids } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, suite } = require('./helpers');

const t = suite('ban-once');
const SECRET = 'b'.repeat(64);
const STD = `std_${ids.ulid()}`;
const NOT_CONNECTED = 'Kick is not connected. Connect Kick in Go live to moderate there.';
let h, config, banOnce, streamer, mod, staff, viewer, linkedP, plain, channelId, streamId;
let answer = 'ok';
const posts = [];
const outcomes = [];
let waiting = null;

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
/** The next outcome of ban once (it is not awaited by the chat). */
const carried = () => (outcomes.length ? Promise.resolve(outcomes.shift()) : new Promise((r) => { waiting = r; }));
async function joined(user) {
    const ws = await h.ws({ token: user.token, stream: streamId });
    ws.sendJson({ type: 'join', streamId, token: user.token });
    await ws.next((m) => m.type === 'auth');
    return ws;
}
async function command(ws, text, reply) {
    await h.tick(1100);
    ws.sendJson({ type: 'chat', message: text });
    await ws.next((m) => m.type === 'system' && reply.test(m.message));
}
async function lineFrom(platform, name, writerId) {
    const m = await h.db.get('INSERT INTO chat_messages (stream_id, username, message, source_platform) VALUES (?, ?, ?, ?) RETURNING id',
        [streamId, `[${platform === 'kick' ? 'Kick' : 'Twitch'}] ${name}`, 'hello', platform]);
    await h.db.run(`INSERT INTO openre_lines (line_id, stream_id, openre_stream, platform, writer_id, writer_login, message_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [`${platform}:${ids.ulid()}`, streamId, STD, platform, writerId, name.toLowerCase(), m.id, Date.now()]);
}
const relayBan = (by, mode = 'ban', platform = 'twitch') => h.http('POST', '/internal/chat/moderation', { token: h.serviceToken(['chat.moderation.write']),
    body: { key: `live:relay:${ids.ulid()}`, action: 'relay-hide', channel_id: channelId, platform, external_username: 'Rude', mode, reason: 'slurs', created_by: by.id } });

t('boot with the lines of OpenRestream on, and the stream\'s session known', async () => {
    const openre = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            posts.push({ path: req.url, subject: req.headers['x-ov-subject'], body: JSON.parse(raw || '{}') });
            res.setHeader('Content-Type', 'application/json');
            if (answer === 'away' || answer === 'once') { if (answer === 'once') answer = 'ok'; res.statusCode = 503; return res.end('{}'); }
            const b = JSON.parse(raw || '{}');
            const places = b.person.map((p) => (answer === 'refused' && p.platform === 'kick'
                ? { platform: 'kick', name: 'Kick', done: false, login: null, why: NOT_CONNECTED }
                : { platform: p.platform, name: p.platform, done: true, login: null, why: null }));
            return res.end(JSON.stringify({ act: b.act, minutes: b.minutes || null, places, suggestions: [], undo: null }));
        });
    });
    h = await boot({ env: { CHAT_EVENTS_SECRET: SECRET, CHAT_OPENRE_LINES: 'on', OV_OPENRE_INTERNAL_URL: `http://127.0.0.1:${await listen(openre)}` } });
    config = require('../server/config');
    banOnce = require('../server/chat/ban-once');
    banOnce.tries.waits = [20, 20];
    const carry = banOnce.carry;
    banOnce.carry = (a) => carry(a).then((o) => { if (waiting) { const w = waiting; waiting = null; w(o); } else outcomes.push(o); return o; });
    streamer = h.addUser('bostreamer', { role: 'streamer', subject: ids.newId('user') });
    mod = h.addUser('bomod', { subject: ids.newId('user') });
    staff = h.addUser('bostaff', { role: 'admin', subject: ids.newId('user') });
    viewer = h.addUser('boviewer', { subject: ids.newId('user') });
    linkedP = h.addUser('bolinked', { subject: ids.newId('user') });
    plain = h.addUser('boplain', { subject: ids.newId('user') });
    channelId = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channelId, { managed: { id: 91, slug: 'main', title: 'Main' } });
    await h.ctx.sync();
    await h.db.addChannelModerator(channelId, mod.id, streamer.id);   // the moderator row is Chat's own (C-04)
    const raw = JSON.stringify({ seq: 1, event: { event_id: ids.newId('event'), event_type: 'openre.session.started', version: 1, source: 'openre',
        actor: { type: 'service', id: 'openre' }, timestamp: new Date().toISOString(), priority: 'low', visibility: 'internal',
        subject: { type: 'ingest_session', id: `ses_${ids.ulid()}`, revision: 1 },
        payload: { session_id: `ses_${ids.ulid()}`, stream_id: STD, owner: { type: 'user', id: streamer.subject_id }, external_refs: [{ service: 'live', type: 'managed_stream', id: '91', label: null }] } } });
    const r = await h.http('POST', '/internal/events', { raw, headers: { 'Content-Type': 'application/json', ...signDeliveryHeaders(raw, SECRET) } });
    assert.strictEqual(r.body.outcome, 'noted', r.text);
    // bolinked's own Kick account wrote here, linked and shown in chats; a relayed Twitch name wrote too.
    await lineFrom('kick', 'BoLinkedKick', '4242');
    await lineFrom('twitch', 'Rude', '777');
    h.netChatters.people.set('kick:4242', linkedP.subject_id);
});

t('the setting: off until the streamer switches it on, and not while the server has it off', async () => {
    let r = await h.http('GET', '/api/chat/one-chat', { token: streamer.token });
    assert.strictEqual(r.body.ban_once, false);
    for (const body of [{ ban_once: 'yes' }, { ban_once: true, all: true }]) {
        assert.strictEqual((await h.http('PUT', '/api/chat/one-chat', { token: streamer.token, body })).status, 400, JSON.stringify(body));
    }
    config.events.openreLines = false;
    try {
        r = await h.http('PUT', '/api/chat/one-chat', { token: streamer.token, body: { ban_once: true } });
        assert.strictEqual(r.status, 503);
        assert.strictEqual(r.body.code, 'one_chat.ban_once_off');
        assert.strictEqual((await h.http('PUT', '/api/chat/one-chat', { token: streamer.token, body: { ban_once: false } })).status, 200, 'off always works');
    } finally { config.events.openreLines = true; }
});

let modWs;
t('off for the streamer: a moderator\'s ban stays here', async () => {
    modWs = await joined(mod);
    await command(modWs, '/ban bolinked spam', /bolinked has been banned/);
    assert.strictEqual(await carried(), 'off');
    assert.strictEqual(posts.length, 0);
    await command(modWs, '/unban bolinked', /has been unbanned/);
    assert.strictEqual(await carried(), 'off');
});

t('on: a moderator\'s ban, time-out and lift of a linked person go to Kick, naming the streamer and who acted', async () => {
    const r = await h.http('PUT', '/api/chat/one-chat', { token: streamer.token, body: { ban_once: true } });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.ban_once, true);
    assert.strictEqual(r.body.on, false, 'One chat everywhere itself stays as it was');
    await command(modWs, '/ban bolinked spam in chat', /bolinked has been banned/);
    assert.strictEqual(await carried(), 'carried');
    assert.ok(h.live.effects.some((e) => e.name === 'ban' && e.body.user_id === linkedP.id && e.body.action === 'ban'), 'the ban here');
    const p = posts.pop();
    assert.strictEqual(p.path, `/api/v1/streams/${STD}/moderation`);
    assert.strictEqual(p.subject, streamer.subject_id);
    assert.deepStrictEqual(p.body, { act: 'ban', person: [{ platform: 'kick', id: '4242' }], reason: 'By Bomod on OpenVibe: spam in chat' });
    assert.ok(h.tokenRequests.some((x) => x.audience === 'openvibe.openre' && x.scope === 'openre.chat.moderate'));
    assert.ok(h.netChatters.calls.some((c) => c.platform === 'kick' && c.ids.includes('4242')));
    await command(modWs, '/timeout bolinked 600 calm down', /timed out for 600s/);
    assert.strictEqual(await carried(), 'carried');
    assert.deepStrictEqual(posts.pop().body, { act: 'timeout', minutes: 10, person: [{ platform: 'kick', id: '4242' }], reason: 'By Bomod on OpenVibe: calm down' });
    await command(modWs, '/unban bolinked', /has been unbanned/);
    assert.strictEqual(await carried(), 'carried');
    assert.deepStrictEqual(posts.pop().body, { act: 'lift', person: [{ platform: 'kick', id: '4242' }], reason: 'By Bomod on OpenVibe' });
});

t('a relayed Twitch name banned from the channel goes with its id; hidden only, nothing', async () => {
    let r = await relayBan(mod);
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(await carried(), 'carried');
    assert.deepStrictEqual(posts.pop().body, { act: 'ban', person: [{ platform: 'twitch', id: '777' }], reason: 'By Bomod on OpenVibe: slurs' });
    r = await relayBan(mod, 'hide');
    assert.strictEqual(r.status, 200, r.text);
    r = await relayBan(viewer);
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(await carried(), 'no_right', 'a person without rights in the channel');
    assert.strictEqual(posts.length, 0);
});

t('a relayed name of another platform is banned here only: the moderator is told so quietly, once', async () => {
    const other = await joined(viewer);
    // Telegram is on Chat's list; Vaughn Live only in OpenRestream's catalogue (its lines are kept as 'vaughnlive').
    for (const [platform, name] of [['telegram', 'Telegram'], ['vaughnlive', 'Vaughn Live']]) {
        const r = await relayBan(mod, 'ban', platform);
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(await carried(), 'elsewhere', platform);
        const told = await modWs.next((m) => m.type === 'system' && m.kind === 'ban_once');
        assert.strictEqual(told.message, `Done here, not on ${name}: Ban once counts only on Twitch and Kick.`);
    }
    assert.strictEqual(posts.length, 0, 'nothing goes to OpenRestream');
    assert.ok(await other.quiet((m) => m.kind === 'ban_once'), 'nobody else hears it');
    await relayBan(mod, 'ban', 'telegram');
    assert.strictEqual(await carried(), 'elsewhere');
    assert.ok(await modWs.quiet((m) => m.kind === 'ban_once' && !m.__taken), 'told once');
    other.close();
});

t('staff acting for the platform, a viewer without rights, a person without a link: nothing goes', async () => {
    const staffWs = await joined(staff);
    await command(staffWs, '/ban bolinked', /bolinked has been banned/);
    assert.strictEqual(await carried(), 'no_right');
    await command(staffWs, '/unban bolinked', /has been unbanned/);
    assert.strictEqual(await carried(), 'no_right');
    const viewerWs = await joined(viewer);
    await command(viewerWs, '/ban bolinked', /You do not have permission/);
    await command(modWs, '/ban boplain', /boplain has been banned/);
    assert.strictEqual(await carried(), 'unknown');
    await command(modWs, '/unban boplain', /has been unbanned/);
    assert.strictEqual(await carried(), 'unknown');
    assert.strictEqual(posts.length, 0);
    assert.strictEqual(outcomes.length, 0, 'the viewer\'s refused /ban carried nothing');
    staffWs.close(); viewerWs.close();
});

t('a refusal there is told quietly to the moderator, once; the act stands', async () => {
    answer = 'refused';
    const other = await joined(viewer);
    await command(modWs, '/ban bolinked', /bolinked has been banned/);
    const told = await modWs.next((m) => m.type === 'system' && m.kind === 'ban_once');
    assert.strictEqual(told.message, `Done here, not on Kick: ${NOT_CONNECTED}`);
    assert.strictEqual(await carried(), 'refused');
    assert.ok(await other.quiet((m) => m.kind === 'ban_once'), 'nobody else hears it');
    await command(modWs, '/unban bolinked', /has been unbanned/);
    assert.strictEqual(await carried(), 'carried', 'the same refusal is not told again');
    assert.ok(await modWs.quiet((m) => m.kind === 'ban_once' && !m.__taken), 'told once');
    posts.length = 0;
    other.close();
});

t('OpenRestream away: tried three times, the act here stands', async () => {
    answer = 'away';
    await command(modWs, '/ban bolinked', /bolinked has been banned/);
    assert.strictEqual(await carried(), 'away');
    assert.strictEqual(posts.length, 3);
    assert.ok(h.live.effects.some((e) => e.name === 'ban' && e.body.user_id === linkedP.id && e.body.action === 'ban'));
    answer = 'ok';
});

t('a lift made while the ban is still being tried goes after it', async () => {
    posts.length = 0;
    banOnce.tries.waits = [400, 20];
    answer = 'once';   // the ban's first try finds OpenRestream away
    try {
        await command(modWs, '/ban bolinked', /bolinked has been banned/);
        await command(modWs, '/unban bolinked', /has been unbanned/);
        assert.deepStrictEqual([await carried(), await carried()], ['carried', 'carried']);
        assert.deepStrictEqual(posts.map((p) => p.body.act), ['ban', 'ban', 'lift']);
    } finally { banOnce.tries.waits = [20, 20]; answer = 'ok'; }
    modWs.close();
});
