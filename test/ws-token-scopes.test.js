'use strict';
/**
 * An hbt_ API token on /ws/chat does only what its scopes say (OpenVibe.Live#1880, 12-24): `read` joins and reads,
 * `chat` also sends (lines and commands, room messages), anything else (`control`, `stream`) is refused with one
 * plain error frame and no line. The scopes are asked again before every send, so a token revoked while connected
 * stops at its next line. A person signed in with a session is unchanged.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('ws token scopes');
let h, person, reader, control, chatter, revoked, narrowed;
let ip = 10;
const nextIp = () => `198.51.100.${++ip}`;
const stored = async (message) => Number((await h.db.get('SELECT COUNT(*) AS n FROM chat_messages WHERE message = ?', [message])).n);
const refusal = (ws, type) => ws.next((m) => m.type === 'error' && m.for === type);
// Watches a socket from now on; closed() is the close code the server gave it, or 'open' when it is still open 2s after
// being asked (so a missing close fails the test instead of hanging it).
const closeCode = (ws) => {
    const done = new Promise((resolve) => ws.once('close', (code) => resolve(code)));
    return () => {
        let timer;
        return Promise.race([done, new Promise((resolve) => { timer = setTimeout(() => resolve('open'), 2000); })]).finally(() => clearTimeout(timer));
    };
};

async function joined(token, { bearer = true } = {}) {
    const ws = await h.ws({ ip: nextIp(), ...(bearer ? { bearer: token } : {}) });
    ws.sendJson({ type: 'join', token });
    return ws;
}
async function say(ws, message) {
    await h.tick();
    ws.sendJson({ type: 'chat', message });
    await h.settle(ws);
}
// A line whose socket may be closed for it: wait for its answer frame, not for a barrier on a closing socket.
async function sayOnce(ws, message) {
    await h.tick();
    ws.sendJson({ type: 'chat', message });
    ws._dirty = false;
}

t('boot', async () => {
    h = await boot();
    person = h.addUser('person', { subject: ids.newId('user') });
    reader = h.addUser('readbot', { subject: ids.newId('user'), apiScopes: ['read'] });
    control = h.addUser('controlbot', { subject: ids.newId('user'), apiScopes: ['control'] });
    chatter = h.addUser('chatbot', { subject: ids.newId('user'), apiScopes: ['chat'] });
    revoked = h.addUser('goingbot', { subject: ids.newId('user'), apiScopes: ['chat', 'read'] });
    narrowed = h.addUser('narrowbot', { subject: ids.newId('user'), apiScopes: ['chat', 'read'] });
    for (const u of [person, reader, control, chatter, revoked, narrowed]) await h.ctx.upsertUser(h.live.users.get(u.id));
});

t('a read-only token joins and reads, and cannot send a line or a command', async () => {
    const p = await joined(person.token);
    assert.strictEqual((await p.next((m) => m.type === 'auth')).authenticated, true);
    const r = await joined(reader.token);
    const auth = await r.next((m) => m.type === 'auth');
    assert.deepStrictEqual([auth.authenticated, auth.core_username], [true, 'readbot'], 'read joins');

    await say(p, 'hello from a person');
    await r.next((m) => m.type === 'chat' && m.message === 'hello from a person');
    assert.strictEqual(await stored('hello from a person'), 1, 'a person with a session sends as before');

    for (const line of ['read-only line', '/me waves', '!queue']) {
        await say(r, line);
        const err = await refusal(r, 'chat');
        assert.deepStrictEqual([err.code, err.message], ['token.scope', 'This API token cannot send messages. It needs the chat scope.']);
        assert.ok(await p.quiet((m) => m.core_username === 'readbot' || m.username === 'Readbot'), `nobody sees ${line}`);
    }
    assert.strictEqual(await stored('read-only line'), 0, 'no line is stored');
    assert.ok(await r.quiet((m) => m.type === 'chat' && /waves/.test(m.message || '')), 'the command did not run');

    r.sendJson({ type: 'self-delete-history' });
    assert.strictEqual((await refusal(r, 'self-delete-history')).code, 'token.scope');
    p.close(); r.close();
});

t('a control-only token is refused at connect or at join, and its socket closes', async () => {
    for (const bearer of [true, false]) {
        const c = await h.ws({ ip: nextIp(), ...(bearer ? { bearer: control.token } : {}) });
        const closed = closeCode(c);
        c.sendJson({ type: 'join', token: control.token });
        const err = await refusal(c, bearer ? 'connect' : 'join');
        assert.deepStrictEqual([err.code, err.message], ['token.scope', 'This API token cannot join chat. It needs the read or chat scope.']);
        assert.strictEqual(await closed(), 4003, 'the socket is closed');
        assert.ok(!c.all.some((m) => m.type === 'auth'), 'no auth frame');
    }
});

t('a chat token sends', async () => {
    const c = await joined(chatter.token);
    await c.next((m) => m.type === 'auth');
    await say(c, 'a bot line');
    assert.strictEqual((await c.next((m) => m.type === 'chat' && m.message === 'a bot line')).core_username, 'chatbot');
    assert.strictEqual(await stored('a bot line'), 1);
    c.close();
});

t('a token revoked or narrowed while connected stops at the next line', async () => {
    const realNow = Date.now;
    for (const [u, take] of [[revoked, () => h.live.tokens.delete(revoked.token)], [narrowed, () => { h.live.tokens.get(narrowed.token).apiScopes = ['read']; }]]) {
        const ws = await joined(u.token);
        const closed = closeCode(ws);
        await ws.next((m) => m.type === 'auth');
        await say(ws, `${u.username} before`);
        await ws.next((m) => m.type === 'chat' && m.message === `${u.username} before`);
        take();
        // Live's answer is kept for at most a minute (live-context TTL.auth): move the clock past it.
        Date.now = () => realNow() + 61_000;
        try {
            await sayOnce(ws, `${u.username} after`);
            const err = await refusal(ws, 'chat');
            assert.strictEqual(err.code, u === revoked ? 'token.invalid' : 'token.scope');
        } finally { Date.now = realNow; }
        // A revoked token reads nothing more either; one cut down to `read` still reads.
        if (u === revoked) assert.strictEqual(await closed(), 4003);
        else await h.settle(ws);
        assert.strictEqual(await stored(`${u.username} after`), 0, 'no line after the scope went');
        assert.ok(!ws.all.some((m) => m.type === 'chat' && m.message === `${u.username} after`));
        ws.close();
    }
});

t('rooms: a read-only token joins a room and cannot post; a chat token posts', async () => {
    const rooms = require('../server/rooms/rooms');
    const room = await rooms.create(person, { name: 'Token Room' });
    // Both bots are members, so a refusal here is the token's and not the room's ("Join the room to post").
    for (const u of [reader, chatter]) await rooms.join(room, h.live.users.get(u.id));
    const r = await h.ws({ ip: nextIp(), bearer: reader.token });
    r.sendJson({ type: 'join_room', room: 'token-room' });
    await r.next((m) => m.type === 'room_joined');
    r.sendJson({ type: 'room_message', message: 'read-only room line', ref: 'r1' });
    const err = await refusal(r, 'room_message');
    assert.deepStrictEqual([err.code, err.ref], ['token.scope', 'r1']);
    assert.strictEqual(Number((await h.db.get("SELECT COUNT(*) AS n FROM room_messages WHERE message = 'read-only room line'")).n), 0);

    const c = await h.ws({ ip: nextIp() });
    const closed = closeCode(c);
    c.sendJson({ type: 'join_room', room: 'token-room', token: control.token });
    assert.strictEqual((await refusal(c, 'join_room')).code, 'token.scope');
    assert.strictEqual(await closed(), 4003);
    assert.ok(!c.all.some((m) => m.type === 'room_joined'));

    const w = await h.ws({ ip: nextIp(), bearer: chatter.token });
    w.sendJson({ type: 'join_room', room: 'token-room' });
    await w.next((m) => m.type === 'room_joined');
    w.sendJson({ type: 'room_message', message: 'chat room line', ref: 'w1' });
    await w.next((m) => m.type === 'room_sent' && m.ref === 'w1');
    await r.next((m) => m.type === 'room_message' && m.message.message === 'chat room line');
    r.close(); c.close(); w.close();
});

// The address's ?stream= is a join too (Live's docs/api-tokens.md bot connects with it): a control-only token there was
// put in the stream at connect and kept it after its join was refused, receiving every line and the account's DMs.
t('a token that may not read gets nothing, even with ?stream= in the address', async () => {
    const channelId = h.addChannel(person.id);
    const streamId = h.addStream(person.id, channelId);
    const p = await h.ws({ ip: nextIp(), stream: streamId, bearer: person.token });
    p.sendJson({ type: 'join', streamId, token: person.token });
    await p.next((m) => m.type === 'auth');
    for (const join of [false, true]) {
        const c = await h.ws({ ip: nextIp(), stream: streamId, bearer: control.token });
        const closed = closeCode(c);
        if (join) c.sendJson({ type: 'join', streamId, token: control.token });
        const err = await refusal(c, 'connect');
        assert.deepStrictEqual([err.code, err.message], ['token.scope', 'This API token cannot join chat. It needs the read or chat scope.']);
        assert.strictEqual(await closed(), 4003);
        await say(p, `stream line ${join}`);
        await p.next((m) => m.type === 'chat' && m.message === `stream line ${join}`);
        await h.chatServer.sendDm(control.id, { type: 'dm_message', message: 'private' });
        assert.ok(!c.all.some((m) => m.type === 'chat' || m.type === 'dm_message' || m.type === 'auth'), 'no line, no DM, no auth');
        assert.ok(![...h.chatServer.clients.values()].some((x) => x.user && x.user.id === control.id), 'not a client');
    }
    p.close();
});

// A token found revoked, or cut down to no reading scope, at a send stopped sending but kept reading: its socket kept
// the stream's lines. It is closed now. While Live cannot be reached the send is refused and the socket stays.
t('a token found revoked or cut to control reads nothing more; Live unreachable only refuses', async () => {
    const channelId = h.addChannel(person.id);
    const streamId = h.addStream(person.id, channelId);
    const p = await h.ws({ ip: nextIp(), stream: streamId, bearer: person.token });
    p.sendJson({ type: 'join', streamId, token: person.token });
    await p.next((m) => m.type === 'auth');
    const gone = h.addUser('gonebot', { subject: ids.newId('user'), apiScopes: ['chat', 'read'] });
    const cut = h.addUser('cutbot', { subject: ids.newId('user'), apiScopes: ['chat', 'read'] });
    const away = h.addUser('awaybot', { subject: ids.newId('user'), apiScopes: ['chat', 'read'] });
    for (const u of [gone, cut, away]) await h.ctx.upsertUser(h.live.users.get(u.id));
    const realNow = Date.now;
    const cases = [
        [gone, () => h.live.tokens.delete(gone.token), 'token.invalid', true],
        [cut, () => { h.live.tokens.get(cut.token).apiScopes = ['control']; }, 'token.scope', true],
        [away, () => { h.live.down = true; }, 'token.invalid', false],
    ];
    for (const [u, take, code, closes] of cases) {
        const ws = await h.ws({ ip: nextIp(), stream: streamId, bearer: u.token });
        const closed = closeCode(ws);
        ws.sendJson({ type: 'join', streamId, token: u.token });
        await ws.next((m) => m.type === 'auth');
        take();
        Date.now = () => realNow() + 61_000;
        try {
            await sayOnce(ws, `${u.username} after`);
            assert.strictEqual((await refusal(ws, 'chat')).code, code);
        } finally { Date.now = realNow; h.live.down = false; }
        assert.strictEqual(await stored(`${u.username} after`), 0);
        if (closes) assert.strictEqual(await closed(), 4003, `${u.username}: closed`);
        await say(p, `${u.username} still there?`);
        await p.next((m) => m.type === 'chat' && m.message === `${u.username} still there?`);
        await h.settle();
        const got = ws.all.some((m) => m.type === 'chat' && m.message === `${u.username} still there?`);
        assert.strictEqual(got, !closes, closes ? 'no line after the token went' : 'Live unreachable: the socket keeps reading');
        ws.close();
    }
    p.close();
});
