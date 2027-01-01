'use strict';
/**
 * One chat everywhere (server/chat/one-chat-out.js, one-chat-routes.js): what is said on OpenVibe in a stream's chat goes
 * to OpenRestream's POST /api/v1/chat/lines (openre.chat-lines-request@1), for a streamer who switched it on.
 *
 *   - the settings: the streamer's switch (and anons), "Keep mine on OpenVibe", and what the route refuses
 *   - a line that may go out is handed over with the writer's name, as 'openvibe:<id>' for the stream's OpenRestream id
 *   - a command, a held line, a line meant to vanish or stay covered, an anon's when the streamer said no anons, and the
 *     line of somebody who keeps theirs on OpenVibe stay home; the server's switch off sends nothing
 *   - a line deleted here afterwards is taken back there, once; so is one its writer edits, and every line of a person
 *     who deletes their account, also when OpenRestream takes the deletion only after the day's rows were pruned
 *   - OpenRestream away does not stop the chat
 */
const assert = require('assert');
const http = require('http');
const { ids } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, suite } = require('./helpers');

const t = suite('one-chat-everywhere');
const SECRET = 'q'.repeat(64);
const STD = `std_${ids.ulid()}`;
let h, out, config, streamer, viewer, quiet, channelId, streamId, openre;
let answer = 202;
const posts = [];
const results = [];   // [{ text, outcome }] of every offer the chat made
const waiters = [];   // offered() calls still waiting for their text

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const sentLines = () => posts.flatMap((p) => p.body.lines || []);
/** The outcome of the chat's offer of this text (it is not awaited by the chat): as soon as the offer ends. */
function offered(text) {
    const r = results.find((x) => x.text === text);
    return r ? Promise.resolve(r.outcome) : new Promise((resolve) => waiters.push({ text, resolve }));
}
function note(text, outcome) {
    results.push({ text, outcome });
    for (const w of waiters.filter((x) => x.text === text)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(outcome); }
}
async function joined(user, ip) {
    const ws = await h.ws({ ip, token: user && user.token, stream: streamId });
    ws.sendJson({ type: 'join', streamId, ...(user ? { token: user.token } : {}) });
    await ws.next((m) => m.type === 'auth');
    return ws;
}
async function say(ws, text, extra = {}) {
    await h.tick(1100);
    ws.sendJson({ type: 'chat', message: text, ...extra });
}

t('boot with One chat everywhere on the server, and the stream\'s session known', async () => {
    openre = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            posts.push({ method: req.method, path: req.url, auth: req.headers.authorization || '', body: JSON.parse(raw || '{}') });
            res.statusCode = answer;
            res.setHeader('Content-Type', answer === 202 ? 'application/json' : 'application/problem+json');
            res.end(JSON.stringify(answer === 202 ? { accepted: 1, ignored: 0, deleted: 0 } : { status: answer, code: 'openre.chat_off', title: 'off' }));
        });
    });
    const port = await listen(openre);
    h = await boot({ env: { CHAT_EVENTS_SECRET: SECRET, CHAT_OPENRE_LINES: 'on', CHAT_OPENRE_OUT: 'on', OV_OPENRE_INTERNAL_URL: `http://127.0.0.1:${port}` } });
    config = require('../server/config');
    out = require('../server/chat/one-chat-out');
    const offer = out.offer;
    out.offer = async (line) => {
        try { const outcome = await offer(line); note(line.text, outcome); return outcome; }
        catch (err) { note(line.text, `error:${err.status || err.message}`); throw err; }
    };
    streamer = h.addUser('ocstreamer', { role: 'streamer', subject: ids.newId('user') });
    viewer = h.addUser('ocviewer', { subject: ids.newId('user') });
    quiet = h.addUser('ocquiet', { subject: ids.newId('user') });
    channelId = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channelId, { managed: { id: 88, slug: 'main', title: 'Main' } });
    await h.ctx.sync();
    const raw = JSON.stringify({ seq: 1, event: { event_id: ids.newId('event'), event_type: 'openre.session.started', version: 1, source: 'openre',
        actor: { type: 'service', id: 'openre' }, timestamp: new Date().toISOString(), priority: 'low', visibility: 'internal',
        subject: { type: 'ingest_session', id: `ses_${ids.ulid()}`, revision: 1 },
        payload: { session_id: `ses_${ids.ulid()}`, stream_id: STD, owner: { type: 'user', id: streamer.subject_id }, external_refs: [{ service: 'live', type: 'managed_stream', id: '88', label: null }] } } });
    const r = await h.http('POST', '/internal/events', { raw, headers: { 'Content-Type': 'application/json', ...signDeliveryHeaders(raw, SECRET) } });
    assert.strictEqual(r.body.outcome, 'noted', r.text);
});

t('the streamer\'s setting: off until they switch it on, and what the route refuses', async () => {
    assert.strictEqual((await h.http('GET', '/api/chat/one-chat')).status, 401);
    assert.strictEqual((await h.http('PUT', '/api/chat/one-chat', { body: { on: true } })).status, 401);
    let r = await h.http('GET', '/api/chat/one-chat', { token: streamer.token });
    assert.deepStrictEqual(r.body, { available: true, on: false, anons: true, keep_mine: false, ban_once: false });
    assert.match(r.headers.get('cache-control'), /private/);
    for (const body of [{}, { on: 'yes' }, { on: true, everywhere: true }, [true], { keep: true }]) {
        r = await h.http('PUT', '/api/chat/one-chat', { token: streamer.token, body });
        assert.strictEqual(r.status, 400, JSON.stringify(body));
        assert.strictEqual(r.body.code, 'one_chat.invalid');
    }
    h.live.tokens.set('hbt_oc_bot', { userId: streamer.id, apiScopes: ['read', 'chat'] });
    assert.strictEqual((await h.http('GET', '/api/chat/one-chat', { token: 'hbt_oc_bot' })).status, 200, 'an API token reads');
    r = await h.http('PUT', '/api/chat/one-chat', { token: 'hbt_oc_bot', body: { on: true } });
    assert.strictEqual(r.status, 403);
    assert.strictEqual(r.body.code, 'one_chat.token_denied');
    config.openre.chatOut = false;
    try {
        r = await h.http('PUT', '/api/chat/one-chat', { token: streamer.token, body: { on: true } });
        assert.strictEqual(r.status, 503, 'not switched on while the server has it off');
        assert.strictEqual(r.body.code, 'one_chat.off');
        assert.strictEqual((await h.http('PUT', '/api/chat/one-chat', { token: streamer.token, body: { on: false } })).status, 200, 'off always works');
        assert.strictEqual((await h.http('GET', '/api/chat/one-chat', { token: streamer.token })).body.available, false);
    } finally { config.openre.chatOut = true; }
    assert.strictEqual(posts.length, 0, 'nothing went out');
});

let room, said;
t('with it off for the streamer a line stays; switched on, it goes out with the writer\'s name', async () => {
    room = await joined(viewer, '198.51.100.31');
    await say(room, 'before the switch');
    assert.strictEqual(await offered('before the switch'), 'off');
    const r = await h.http('PUT', '/api/chat/one-chat', { token: streamer.token, body: { on: true } });
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.body, { available: true, on: true, anons: true, keep_mine: false, ban_once: false });
    await say(room, 'hello everywhere');
    assert.strictEqual(await offered('hello everywhere'), 'offered');
    [said] = await h.db.all('SELECT id FROM chat_messages WHERE message = ?', ['hello everywhere']);
    const post = posts[posts.length - 1];
    assert.strictEqual(post.method, 'POST');
    assert.strictEqual(post.path, '/api/v1/chat/lines');
    assert.match(post.auth, /^Bearer /);
    assert.ok(h.tokenRequests.some((x) => x.audience === 'openvibe.openre' && x.scope === 'openre.chat.write'), 'a service token for openre.chat.write');
    assert.deepStrictEqual(post.body, { lines: [{ id: `openvibe:${said.id}`, stream_id: STD, born_on: 'openvibe', text: 'hello everywhere', may_go_out: true, echo: false,
        writer: { id: null, name: viewer.display_name, bot: false }, emotes: [], reply_to_name: null, picture_url: null }] });
    assert.ok(!sentLines().some((l) => l.text === 'before the switch'));
});

t('our own copy, read back from the platform by Live\'s relay, is not shown or logged again; anybody else\'s words are', async () => {
    const rows = async () => Number((await h.db.get('SELECT count(*) n FROM chat_messages WHERE stream_id = ?', [streamId])).n);
    const logs = async () => Number((await h.db.get('SELECT count(*) n FROM relay_log')).n);
    const post = (family, body) => h.http('POST', `/internal/chat/${family}`, { body, token: h.serviceToken([family === 'messages' ? 'chat.message.send' : 'chat.moderation.write']) });
    let n = 0;
    const back = async (message, more = {}) => {
        const at = [await rows(), await logs()]; n++;
        const log = await post('moderation', { key: `live:echo:log:${n}`, action: 'relay-log', platform: 'twitch', channel: 'alicechan', channel_name: 'alicechan', username: 'alicechan', message, stream_id: streamId, ...more });
        const line = await post('messages', { key: `live:echo:${n}`, stream_id: streamId, username: '[Twitch] alicechan', message, message_type: 'chat', is_global: false, source_platform: 'twitch', mirror: true, ...more });
        assert.ok(log.status < 300 && line.status < 300, `${log.status} ${log.text} ${line.status} ${line.text}`);
        return [await rows() - at[0], await logs() - at[1]];
    };
    const name = viewer.display_name;
    assert.deepStrictEqual(await back(`${name}: hello everywhere`, { owns_channel: true }), [0, 0], 'as Twitch has it');
    assert.deepStrictEqual(await back(`${name} (OpenVibe): hello everywhere`, { owns_channel: true }), [0, 0], 'as Kick and YouTube have it');
    assert.deepStrictEqual(await back(`2 people: somebody: hi · ${name}: hello everywhere`, { owns_channel: true }), [0, 0], 'gathered with another');
    assert.deepStrictEqual(await back(`${name}: hello everywhere`), [0, 0], 'the platform does not say who owns the room');
    assert.deepStrictEqual(await back(`${name}: hello everywhere`, { owns_channel: false }), [1, 1], 'a viewer there quoting it: theirs');
    assert.deepStrictEqual(await back('hello everywhere, all of you', { owns_channel: true }), [1, 1], 'the streamer\'s own words there');
    assert.deepStrictEqual(await back(`${name}: something never said here`, { owns_channel: true }), [1, 1], 'words nobody said here');
});

t('through OpenRestream\'s lines (Events): a viewer there writing our words is shown and logged; the room\'s owner is not', async () => {
    const rows = async () => Number((await h.db.get('SELECT count(*) n FROM chat_messages WHERE stream_id = ?', [streamId])).n);
    const logs = async () => Number((await h.db.get('SELECT count(*) n FROM relay_log')).n);
    let n = 0;
    const back = async (text, writer, platform = 'twitch') => {
        const at = [await rows(), await logs()]; n++;
        const raw = JSON.stringify({ seq: 100 + n, event: { event_id: ids.newId('event'), event_type: 'openre.chat.message', version: 1, source: 'openre',
            actor: { type: 'service', id: 'openre' }, timestamp: new Date().toISOString(), priority: 'low', visibility: 'internal',
            subject: { type: 'chat_line', id: `${platform}:echo-${n}` },
            payload: { session_id: `ses_${ids.ulid()}`, stream_id: STD, destination_id: `dst_${ids.ulid()}`, platform, room: 'ocstreamer', id: `echo-${n}`,
                text, emotes: [], reply_to: null, born_at: new Date().toISOString(), echo: false,
                writer: { id: `tw-${n}`, color: null, picture: null, badges: [], ...writer } } } });
        const r = await h.http('POST', '/internal/events', { raw, headers: { 'Content-Type': 'application/json', ...signDeliveryHeaders(raw, SECRET) } });
        assert.strictEqual(r.status, 200, r.text);
        return [r.body.outcome, await rows() - at[0], await logs() - at[1]];
    };
    const name = viewer.display_name;
    // OpenRestream says who owns the room (writer.owner, always a boolean): a known false is a viewer, never our copy.
    assert.deepStrictEqual(await back(`${name}: hello everywhere`, { login: 'mimic', name: 'Mimic', owner: false }), ['shown', 1, 1], 'a viewer there: theirs');
    // Our copy OpenRestream did not know as its echo (past its minute): written as the room's owner, it is still left out.
    assert.deepStrictEqual(await back(`${name}: hello everywhere`, { login: 'ocstreamer', name: 'ocstreamer', owner: true }), ['left_out', 0, 0], 'the owner\'s account: ours');
    // The same on every platform OpenRestream reads, by the catalogue's ids.
    for (const platform of ['telegram', 'rumble', 'goodgame', 'owncast', 'peertube', 'zap-stream', 'twitcasting', 'discord']) {
        assert.deepStrictEqual(await back(`${name}: hello everywhere`, { login: 'ocstreamer', name: 'ocstreamer', owner: true }, platform), ['left_out', 0, 0], platform);
    }
});

t('what may not go out stays home: a command, a held line, a vanishing or covered line, a person who keeps theirs here', async () => {
    await h.setChannelSettings(channelId, { slur_filter_enabled: 1, slur_filter_terms: 'pineapple' });
    await say(room, '!queue');
    await say(room, 'my pineapple');
    await say(room, 'gone soon', { auto_delete_minutes: 5 });
    assert.strictEqual(await offered('gone soon'), 'stays');
    await say(room, '/spoiler the ending');
    assert.strictEqual(await offered('||the ending||'), 'stays');
    // "Keep mine on OpenVibe": refused to an anon, then this person's lines stay, until they change their mind.
    assert.strictEqual((await h.http('PUT', '/api/chat/one-chat/keep-mine', { body: { keep: true } })).status, 401);
    assert.strictEqual((await h.http('PUT', '/api/chat/one-chat/keep-mine', { token: quiet.token, body: { keep: 'yes' } })).status, 400);
    const keep = await h.http('PUT', '/api/chat/one-chat/keep-mine', { token: quiet.token, body: { keep: true } });
    assert.strictEqual(keep.body.keep_mine, true, keep.text);
    const q = await joined(quiet, '198.51.100.32');
    await say(q, 'only here please');
    assert.strictEqual(await offered('only here please'), 'kept');
    await h.http('PUT', '/api/chat/one-chat/keep-mine', { token: quiet.token, body: { keep: false } });
    await say(q, 'now everywhere');
    assert.strictEqual(await offered('now everywhere'), 'offered');
    const texts = sentLines().map((l) => l.text);
    for (const x of ['!queue', 'my pineapple', 'gone soon', '||the ending||', 'only here please']) assert.ok(!texts.includes(x), x);
    assert.ok(!results.some((x) => x.text === '!queue' || x.text === 'my pineapple'), 'a command and a held line are never offered');
    await h.setChannelSettings(channelId, null);
    q.close();
});

t('an anon\'s line goes out unless the streamer says no anons', async () => {
    const anon = await joined(null, '198.51.100.33');
    await say(anon, 'anon says hi');
    assert.strictEqual(await offered('anon says hi'), 'offered');
    const line = sentLines().find((l) => l.text === 'anon says hi');
    assert.ok(line.writer.name, 'with the name the room shows');
    assert.strictEqual((await h.http('PUT', '/api/chat/one-chat', { token: streamer.token, body: { anons: false } })).body.anons, false);
    await say(anon, 'anon again');
    assert.strictEqual(await offered('anon again'), 'anon');
    await h.http('PUT', '/api/chat/one-chat', { token: streamer.token, body: { anons: true } });
    anon.close();
});

t('a line deleted here is taken back there, once', async () => {
    assert.strictEqual((await h.db.deleteChatMessage(Number(said.id), streamer.id)).changes, 1);
    const before = posts.length;
    assert.strictEqual(await out.flush(), 1);
    assert.deepStrictEqual(posts[before].body, { deleted: [`openvibe:${said.id}`] });
    assert.strictEqual(await out.flush(), 0, 'told once');
    assert.strictEqual(posts.length, before + 1);
});

t('an edit takes the old words back there: the platforms cannot change a line, the corrected one stays here', async () => {
    await say(room, 'see http://wrong.example');
    assert.strictEqual(await offered('see http://wrong.example'), 'offered');
    const [line] = await h.db.all('SELECT id FROM chat_messages WHERE message = ?', ['see http://wrong.example']);
    const r = await h.http('PATCH', `/api/chat/messages/${line.id}`, { token: viewer.token, body: { message: 'see https://right.example' } });
    assert.strictEqual(r.status, 200, r.text);
    const before = posts.length;
    assert.strictEqual(await out.flush(), 1, 'the copy with the old words is taken back');
    assert.deepStrictEqual(posts[before].body, { deleted: [`openvibe:${line.id}`] });
    assert.strictEqual(await out.flush(), 0, 'told once');
    assert.ok(!sentLines().some((l) => l.text === 'see https://right.example'), 'the corrected words are not sent as a new line');
});

t('a person who deletes their account: their lines are taken back there, and the deletion waits for OpenRestream past the day', async () => {
    const accountData = require('../server/chat/account-data');
    const leaving = h.addUser('ocleaving', { subject: ids.newId('user') });
    await h.ctx.sync();
    const ws = await joined(leaving, '198.51.100.35');
    await say(ws, 'my name on every platform');
    assert.strictEqual(await offered('my name on every platform'), 'offered');
    ws.close();
    const [line] = await h.db.all('SELECT id FROM chat_messages WHERE message = ?', ['my name on every platform']);
    // Handed out 23 hours before the account goes.
    await h.db.run('UPDATE one_chat_out SET at = ? WHERE message_id = ?', [Date.now() - 23 * 3600_000, Number(line.id)]);
    const del = { event_id: ids.newId('event'), event_type: 'network.account.deleted', version: 1, source: 'network', actor: { type: 'user', id: leaving.subject_id },
        timestamp: new Date().toISOString(), visibility: 'internal', subject: { type: 'user', id: leaving.subject_id },
        payload: { deletion_id: `del_${ids.ulid()}`, subject: leaving.subject_id, requested_at: new Date().toISOString(), deleted_at: new Date().toISOString() } };
    assert.strictEqual(await accountData.apply(del, { send: async () => ({ ok: true, status: 200 }) }), 'erased');
    assert.strictEqual((await h.db.all('SELECT id FROM chat_messages WHERE id = ?', [Number(line.id)])).length, 0, 'erased here');
    // OpenRestream takes it only two hours later: the rows of the day are pruned, the deletion still owed is not.
    const before = posts.length;
    assert.strictEqual(await out.flush({ now: Date.now() + 2 * 3600_000 }), 1);
    assert.deepStrictEqual(posts[before].body, { deleted: [`openvibe:${line.id}`] });
    assert.strictEqual(await out.flush(), 0, 'told once');
});

t('OpenRestream refusing does not stop the chat; the server\'s switch off sends nothing', async () => {
    answer = 503;
    try {
        await say(room, 'openre is away');
        await room.next((m) => m.type === 'chat' && m.message === 'openre is away');
        assert.strictEqual(await offered('openre is away'), 'error:503');
    } finally { answer = 202; }
    config.openre.chatOut = false;
    try {
        await say(room, 'server switch off');
        assert.strictEqual(await offered('server switch off'), 'off');
        assert.strictEqual(await out.flush(), 0);
    } finally { config.openre.chatOut = true; }
    assert.ok(!sentLines().some((l) => l.text === 'server switch off'));
});

t('shutdown', async () => { room.close(); await h.close(); openre.close(); });
