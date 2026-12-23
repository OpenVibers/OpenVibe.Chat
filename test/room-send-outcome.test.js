'use strict';
/**
 * A room send over the socket is answered as one of three (CHAT-UX-01, the review of #1010): accepted
 * (`room_sent` with the sender's ref and the stored id), refused (`room_error`, outcome 'refused': a rule of the
 * room said no and nothing is stored, so the box may offer the words again) or unknown (`room_error`, outcome
 * 'unknown': it may be stored, so the box must not offer it as unsent). A read that fails after the message is
 * stored used to come back as a plain refusal, and the box put back words the room already had.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('room send outcome');
let h, db, owner, writer, ws;
const api = (method, path, u, body) => h.http(method, `/api/chat/rooms${path}`, { token: u && u.token, body });
const stored = async (text) => Number((await h.db.get('SELECT COUNT(*) AS c FROM room_messages WHERE user_id = ? AND message = ?', [writer.id, text])).c);

t('boot: a room, a member on its socket', async () => {
    h = await boot();
    db = require('../server/db/database');
    owner = h.addUser('outcomeowner', { subject: ids.newId('user') });
    writer = h.addUser('outcomewriter', { subject: ids.newId('user') });
    for (const u of [owner, writer]) await h.ctx.upsertUser(h.live.users.get(u.id));
    const made = await api('POST', '/', owner, { name: 'Outcome Hall' }); assert.strictEqual(made.status, 201, made.text);
    assert.strictEqual((await api('POST', '/outcome-hall/join', writer)).body.role, 'member');
    ws = await h.ws({ token: writer.token });
    ws.sendJson({ type: 'join_room', room: 'outcome-hall' });
    await ws.next((m) => m.type === 'room_joined');
});

t('accepted: the sender hears room_sent with its ref and the id', async () => {
    ws.sendJson({ type: 'room_message', message: 'plain hello', ref: 'ok1' });
    const sent = await ws.next((m) => m.type === 'room_sent' || m.type === 'room_error');
    assert.strictEqual(sent.type, 'room_sent', JSON.stringify(sent));
    assert.strictEqual(sent.ref, 'ok1');
    const msg = await ws.next((m) => m.type === 'room_message' && m.message.message === 'plain hello');
    assert.strictEqual(sent.id, msg.message.id);
});

t('a read failing after the message is stored is accepted, never a refusal', async () => {
    const get = db.get;
    let armed = true;
    db.get = async function (sql, ...rest) {
        if (armed && /WHERE m\.id = \?/.test(String(sql))) { armed = false; throw new Error('the read after the insert failed'); }
        return get.call(this, sql, ...rest);
    };
    try {
        ws.sendJson({ type: 'room_message', message: 'stored then unread', ref: 'late1' });
        const answer = await ws.next((m) => (m.type === 'room_sent' || m.type === 'room_error') && m.ref === 'late1');
        assert.strictEqual(armed, false, 'the read failed once');
        assert.strictEqual(answer.type, 'room_sent', `a stored message is not refused: ${JSON.stringify(answer)}`);
        assert.strictEqual(await stored('stored then unread'), 1, 'stored once');
        const row = await h.db.get('SELECT id FROM room_messages WHERE user_id = ? AND message = ?', [writer.id, 'stored then unread']);
        assert.strictEqual(answer.id, Number(row.id));
        // The room still gets it: the server reads it again (a read, not a second send).
        await ws.next((m) => m.type === 'room_message' && m.message.message === 'stored then unread');
    } finally { db.get = get; }
});

t('a failure that may have stored it is unknown, with its ref, and leaks nothing', async () => {
    const tx = db.tx;
    let armed = true;
    db.tx = async function (fn, opts) {
        const out = await tx.call(this, fn, opts);
        if (armed) { armed = false; throw new Error('connection dropped at commit (internal detail)'); }
        return out;
    };
    try {
        ws.sendJson({ type: 'room_message', message: 'maybe stored', ref: 'unk1' });
        const answer = await ws.next((m) => (m.type === 'room_sent' || m.type === 'room_error') && m.ref === 'unk1');
        assert.strictEqual(answer.type, 'room_error', JSON.stringify(answer));
        assert.strictEqual(answer.outcome, 'unknown', `not a definite refusal: ${JSON.stringify(answer)}`);
        assert.strictEqual(answer.code, 'rooms.unconfirmed');
        assert.ok(!/internal detail/.test(answer.message), 'the error text stays on the server');
        assert.strictEqual(await stored('maybe stored'), 1, 'it was in fact stored: the client must not offer it as unsent');
    } finally { db.tx = tx; }
});

// The review of 3e499af (2): a read before anything is written used to throw out of the socket's handler with no
// answer at all, so the sender's words (already gone from the box) waited unseen for an answer that never came.
t('the room failing to read before anything is written is answered, refused, with its ref', async () => {
    const rooms = require('../server/rooms/rooms');
    const bySlug = rooms.bySlug;
    let armed = true;
    rooms.bySlug = async function (...args) {
        if (armed) { armed = false; throw new Error('the room lookup failed (internal detail)'); }
        return bySlug.apply(this, args);
    };
    try {
        ws.sendJson({ type: 'room_message', message: 'lookup lost', ref: 'look1' });
        const answer = await ws.next((m) => (m.type === 'room_sent' || m.type === 'room_error') && m.ref === 'look1');
        assert.strictEqual(armed, false, 'the lookup failed once');
        assert.deepStrictEqual([answer.type, answer.code, answer.outcome], ['room_error', 'rooms.not_sent', 'refused'], JSON.stringify(answer));
        assert.ok(!/internal detail/.test(answer.message), 'the error text stays on the server');
        assert.strictEqual(await stored('lookup lost'), 0);
    } finally { rooms.bySlug = bySlug; }
});

t('a lookup inside the send that fails before the insert is refused (nothing stored), not unknown', async () => {
    const refs = require('../server/chat/references');
    const bind = refs.bind;
    let armed = true;
    refs.bind = async function (...args) {
        if (armed) { armed = false; throw new Error('the names could not be read'); }
        return bind.apply(this, args);
    };
    try {
        ws.sendJson({ type: 'room_message', message: 'names unread', ref: 'bind1' });
        const answer = await ws.next((m) => (m.type === 'room_sent' || m.type === 'room_error') && m.ref === 'bind1');
        assert.strictEqual(armed, false, 'the lookup failed once');
        assert.deepStrictEqual([answer.type, answer.code, answer.outcome], ['room_error', 'rooms.not_sent', 'refused'], JSON.stringify(answer));
        assert.strictEqual(await stored('names unread'), 0, 'nothing was written, so the words may go back in the box');
    } finally { refs.bind = bind; }
});

// The review of 3e499af (4): the recovery after a failed read re-read the row with no regard for deletion, so a
// message deleted in the meantime went out to the whole room again.
t('a stored message deleted before its recovery read is not sent out to the room', async () => {
    const get = db.get;
    let armed = true;
    db.get = async function (sql, ...rest) {
        if (armed && /WHERE m\.id = \?/.test(String(sql))) {
            armed = false;
            const id = rest[0] && rest[0][0];
            await h.db.run('UPDATE room_messages SET is_deleted = 1, deleted_by = ? WHERE id = ?', [owner.id, id]);
            throw new Error('the read after the insert failed');
        }
        return get.call(this, sql, ...rest);
    };
    try {
        ws.sendJson({ type: 'room_message', message: 'deleted before recovery', ref: 'del1' });
        const answer = await ws.next((m) => (m.type === 'room_sent' || m.type === 'room_error') && m.ref === 'del1');
        assert.strictEqual(armed, false, 'the read failed once');
        assert.strictEqual(answer.type, 'room_sent', `it was stored, so it is not refused: ${JSON.stringify(answer)}`);
        assert.ok(await ws.quiet((m) => m.type === 'room_message' && m.message && m.message.message === 'deleted before recovery'), 'a deleted message is never broadcast');
    } finally { db.get = get; }
});

// The twin of the recovery check: the ordinary path. A moderator who loaded the room reads the stored message and
// deletes it while the send is still finishing (the read after the insert, the activity): the room has already been
// told it is deleted, so the send's own broadcast must not show it to everyone again. Every path that posts and
// then broadcasts (socket, HTTP, the form, a slash command) goes through broadcastToRoom.
t('a message deleted while its send is still finishing is never sent out after the deletion', async () => {
    const get = db.get;
    let armed = true, deleted = null;
    db.get = async function (sql, ...rest) {
        const out = await get.call(this, sql, ...rest);
        if (armed && /WHERE m\.id = \?/.test(String(sql))) {
            armed = false;
            deleted = await api('DELETE', `/outcome-hall/messages/${rest[0][0]}`, owner);
        }
        return out;
    };
    // Its own sender, so this send is not held to the writer's pace; the writer's socket watches the room.
    const racer = h.addUser('outcomeracer', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(racer.id));
    assert.strictEqual((await api('POST', '/outcome-hall/join', racer)).body.role, 'member');
    const rs = await h.ws({ token: racer.token });
    rs.sendJson({ type: 'join_room', room: 'outcome-hall' });
    await rs.next((m) => m.type === 'room_joined');
    try {
        rs.sendJson({ type: 'room_message', message: 'deleted while sending', ref: 'race1' });
        const answer = await rs.next((m) => (m.type === 'room_sent' || m.type === 'room_error') && m.ref === 'race1');
        assert.strictEqual(armed, false, 'the delete ran inside the send');
        assert.strictEqual(deleted.status, 200, deleted.text);
        assert.strictEqual(answer.type, 'room_sent', `it was stored: ${JSON.stringify(answer)}`);
        const at = ws.all.findIndex((m) => m.type === 'room_message_deleted' && Number(m.id) === Number(answer.id));
        assert.ok(at >= 0, 'the room was told it is deleted');
        assert.ok(await ws.quiet((m) => m.type === 'room_message' && m.message && m.message.message === 'deleted while sending'),
            `a deleted message is never broadcast after its deletion: ${JSON.stringify(ws.all.slice(at).map((m) => m.type))}`);
        assert.ok(await rs.quiet((m) => m.type === 'room_message' && m.message && m.message.message === 'deleted while sending'), 'nor to its sender');
    } finally { db.get = get; rs.close(); }
});

t('a rule of the room is a definite refusal, and nothing is stored', async () => {
    assert.strictEqual((await api('PATCH', '/outcome-hall', owner, { slow_seconds: 600 })).status, 200);
    ws.sendJson({ type: 'room_message', message: 'too soon', ref: 'slow1' });
    const answer = await ws.next((m) => (m.type === 'room_sent' || m.type === 'room_error') && m.ref === 'slow1');
    assert.deepStrictEqual([answer.type, answer.code, answer.outcome], ['room_error', 'rooms.slow_mode', 'refused']);
    assert.strictEqual(await stored('too soon'), 0);
    ws.close();
});

t.run(() => h && h.close());
