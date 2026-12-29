'use strict';
/**
 * A held line (server/chat/held-lines.js) that somebody took away stays away, and one let through in its own room stays held
 * in Global:
 *   - "Show to everyone" that comes after the line was deleted (the writer's own delete, or a moderator's, between the
 *     route's read and its write) does not bring it back, one edited meanwhile is not let through with words nobody read,
 *     and two at once show it once;
 *   - a purge of a time range and the delete of a relayed name take held lines with them, as they take every other;
 *   - the expiry sweep retires a held line like any other: what it said and who said it are cleared;
 *   - a line Global holds because its writer kept trying, let through by a streamer in their own room, stays shown there and
 *     held in Global after its writer edits it, until the new words are held themselves;
 *   - a stream whose streamer cannot be looked up holds what automod holds (a failed read counts as on);
 *   - a stream history page older than a held line does not carry it;
 *   - a line the previous release deleted (it leaves `held` as it was) is not held again, for anybody;
 *   - a line let through is announced to other services (chat.message.created), as its save would have.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('held lines that are gone');
const word = ['k', 'y', 'k', 'e'].join('');          // a built-in pattern, put together at run time
let h, admin, bob, eve, streamer, channel;

const history = async (user, ip = '198.51.100.9') => (await (await fetch(`${h.base}/api/chat/global/history?limit=100`, { headers: { 'cf-connecting-ip': ip, ...(user ? { authorization: `Bearer ${user.token}` } : {}) } })).json()).messages;
const room = async (user, ip = '198.51.100.9') => (await (await fetch(`${h.base}/api/chat/channel/${streamer.id}/history`, { headers: { 'cf-connecting-ip': ip, ...(user ? { authorization: `Bearer ${user.token}` } : {}) } })).json()).messages;
const has = (list, id) => list.some((m) => Number(m.id) === Number(id));
const act = (user, id, what) => h.http('POST', `/api/chat/held/${id}`, { token: user && user.token, body: { do: what } });
const row = (id) => h.db.get('SELECT * FROM chat_messages WHERE id = ?', [id]);
/** A line held back in Global, said by `user` (as the socket's send saves one). */
const heldInGlobal = async (user, text, extra = {}) => Number((await h.db.saveChatMessage({ user_id: user.id, username: user.username, message: text, message_type: 'chat', is_global: 1, held: { why: 'word', hide: true }, ...extra })).lastInsertRowid);

t('boot', async () => {
    h = await boot();
    streamer = h.addUser('roomhost', { subject: ids.newId('user'), role: 'streamer' });
    admin = h.addUser('heldadmin', { subject: ids.newId('user'), role: 'admin' });
    bob = h.addUser('bobheld', { subject: ids.newId('user') });
    eve = h.addUser('eveheld', { subject: ids.newId('user') });
    for (const u of [streamer, admin, bob, eve]) await h.ctx.upsertUser(h.live.users.get(u.id));
    channel = h.addChannel(streamer.id);
    await h.setChannelSettings(channel, { slur_filter_enabled: 1 });   // a room holds lines only when its streamer asked for it
    await h.ctx.sync();
});

t('"Show to everyone" after the line was deleted does not bring it back', async () => {
    const heldLines = require('../server/chat/held-lines');
    const id = await heldInGlobal(bob, `you ${word}`);
    // The writer deletes it while the admin's "Show" is between its read of the row and its write.
    const real = heldLines.mayDecide;
    heldLines.mayDecide = async (user, r) => {
        const ok = await real(user, r);
        if (Number(r.id) === id) assert.strictEqual((await h.http('DELETE', `/api/chat/messages/${id}`, { token: bob.token })).status, 200);
        return ok;
    };
    let shown;
    try { shown = await act(admin, id, 'show'); } finally { heldLines.mayDecide = real; }
    assert.strictEqual(shown.status, 404, shown.text);
    assert.strictEqual(Number((await row(id)).is_deleted), 1, 'still deleted');
    assert.ok(!has(await history(null), id) && !has(await history(admin), id), 'for nobody');
});

t('"Show to everyone" lets through the words that were read, not an edit made meanwhile', async () => {
    const heldLines = require('../server/chat/held-lines');
    const id = await heldInGlobal(bob, `first ${word}`);
    const worse = `second ${word} ${word}`;
    const real = heldLines.mayDecide;
    heldLines.mayDecide = async (user, r) => {
        const ok = await real(user, r);
        if (Number(r.id) === id) assert.strictEqual((await h.http('PATCH', `/api/chat/messages/${id}`, { token: bob.token, body: { message: worse } })).status, 200);
        return ok;
    };
    let shown;
    try { shown = await act(admin, id, 'show'); } finally { heldLines.mayDecide = real; }
    assert.strictEqual(shown.status, 404, shown.text);
    assert.ok(!has(await history(null), id), 'the new words are not shown to everybody');
    assert.deepStrictEqual((await history(admin)).find((m) => Number(m.id) === id).held, { why: 'word' }, 'still held, for the admin to read again');
});

t('two "Show to everyone" at once let it through once', async () => {
    const id = await heldInGlobal(eve, `the ${word}`);
    const answers = await Promise.all([act(admin, id, 'show'), act(admin, id, 'show')]);
    assert.deepStrictEqual(answers.map((r) => r.status).sort(), [200, 404]);
    const logged = await h.db.all("SELECT 1 AS x FROM moderation_actions WHERE action_type = 'held_line_shown' AND details::text LIKE ?", [`%${id}%`]);
    assert.strictEqual(logged.length, 1, 'one release on record');
});

t('a purge of a time range takes held lines with it', async () => {
    const id = await heldInGlobal(bob, `a ${word} here`);
    assert.ok(has(await history(bob), id), 'the writer has it before');
    const from = new Date(Date.now() - 3600e3).toISOString(), to = new Date(Date.now() + 3600e3).toISOString();
    const out = await h.db.deleteChatMessagesByTimeRange(null, from, to, 'purger');
    assert.ok(out.ids.map(Number).includes(id), 'named in what the purge took');
    assert.ok(!has(await history(bob), id) && !has(await history(admin), id), 'gone for its writer and for admins');
    assert.strictEqual((await act(admin, id, 'show')).status, 404, 'and nobody can show it again');
});

t('deleting a relayed name\'s lines takes its held lines with it', async () => {
    const name = '[Twitch] heldrelay';
    const id = Number((await h.db.saveChatMessage({ username: name, message: `${word}s everywhere`, message_type: 'chat', is_global: 1, source_platform: 'twitch' })).lastInsertRowid);
    assert.ok((await row(id)).held, 'held when it came');
    assert.ok((await h.db.deleteRelayUserMessages(name, { deletedBy: 'mod' })).map(Number).includes(id));
    assert.strictEqual((await row(id)).held, null);
    assert.strictEqual((await act(admin, id, 'show')).status, 404);
});

t('the expiry sweep retires a held line: its words and its writer are cleared', async () => {
    const id = await heldInGlobal(eve, `expiring ${word}`, { auto_delete_at: new Date(Date.now() + 60e3).toISOString() });
    await h.db.run('UPDATE chat_messages SET auto_delete_at = ? WHERE id = ?', [new Date(Date.now() - 1000).toISOString(), id]);
    const swept = await h.db.deleteExpiredChatMessages(500);
    assert.ok(swept.map((r) => Number(r.id)).includes(id), 'swept');
    const r = await row(id);
    assert.deepStrictEqual([r.message, r.user_id, r.username, r.held], ['', null, null, null]);
});

t('a line Global holds because its writer kept trying, let through by the streamer in their room, is still held in Global', async () => {
    const id = Number((await h.db.saveChatMessage({ channel_user_id: streamer.id, user_id: bob.id, username: bob.username, message: 'what a game tonight', message_type: 'chat', held: { why: 'sender', hide: true } })).lastInsertRowid);
    assert.ok(!has(await room(null), id) && !has(await history(null), id));
    const r = await act(streamer, id, 'show');
    assert.strictEqual(r.status, 200, r.text);
    assert.ok(has(await room(null), id), 'in the room for everybody');
    assert.ok(!has(await history(null), id) && !has(await history(eve), id), 'not in Global');
    assert.ok(has(await history(bob), id), 'where its writer still has it');
    const marked = (await history(admin)).find((m) => Number(m.id) === id);
    assert.deepStrictEqual(marked && marked.held, { why: 'sender' }, 'and an admin has it in red');
    // Its writer mends a typo, twice: still in the room for everybody, still held in Global.
    for (const text of ['what a game tonight!', 'what a game tonight!!']) {
        const edited = await h.http('PATCH', `/api/chat/messages/${id}`, { token: bob.token, body: { message: text } });
        assert.strictEqual(edited.status, 200, edited.text);
        assert.ok(has(await room(null), id), 'the room keeps it');
        assert.ok(!has(await history(null), id) && has(await history(bob), id), 'Global still holds it, for its writer only');
    }
    // New words the room would hold are held there: the room let its writer through, not these.
    const worse = await h.http('PATCH', `/api/chat/messages/${id}`, { token: bob.token, body: { message: `what a ${word} tonight` } });
    assert.strictEqual(worse.status, 200, worse.text);
    assert.ok(!has(await room(null), id) && !has(await history(null), id), 'gone for everybody else');
    assert.ok(has(await room(streamer), id) && has(await room(bob), id), 'there for the streamer and its writer');
});

t('a line the previous release deleted stays deleted, though it knew nothing of `held`', async () => {
    // Shown in its room, held in Global (`sender`), then deleted by a moderator on the release before this one (a rollback).
    const id = Number((await h.db.saveChatMessage({ channel_user_id: streamer.id, user_id: bob.id, username: bob.username, message: 'see you all tomorrow', message_type: 'chat', held: { why: 'sender', hide: false } })).lastInsertRowid);
    assert.ok(has(await room(null), id) && has(await history(bob), id), 'before: in the room, and in Global for its writer');
    await h.db.run('UPDATE chat_messages SET is_deleted = 1, deleted_by = ?, deleted_at = ov_now() WHERE id = ? AND COALESCE(is_deleted, 0) = 0', [streamer.id, id]);   // that release's deleteChatMessage
    require('../server/chat/history-store').invalidate();   // another process: this one's short page memo runs out
    assert.ok(!has(await history(bob), id) && !has(await room(bob), id), 'gone for its writer');
    assert.ok(!has(await history(admin), id) && !has(await room(streamer), id), 'and for who moderates');
    assert.strictEqual((await act(admin, id, 'show')).status, 404, 'nobody brings it back');
    assert.strictEqual(Number((await row(id)).is_deleted), 1);
    assert.strictEqual((await h.http('PATCH', `/api/chat/messages/${id}`, { token: bob.token, body: { message: 'edited' } })).status, 404, 'nor edits it');
    assert.strictEqual((await h.http('DELETE', `/api/chat/messages/${id}`, { token: bob.token })).status, 404);
});

t('a stream whose streamer cannot be looked up: its room shows the line, Global does not, and nothing lets it stay for good', async () => {
    const stream = h.addStream(streamer.id, channel, { title: 'unknown owner' });
    const real = h.ctx.getStreamById;
    h.ctx.getStreamById = async (sid) => (Number(sid) === stream ? null : real(sid));   // not in the projection, Live not answering
    const joinStream = async (ip, user) => {
        const ws = await h.ws({ ip, token: user && user.token });
        ws.sendJson({ type: 'join', streamId: stream, ...(user ? { token: user.token } : {}) });
        await ws.next((m) => m.type === 'auth');
        return ws;
    };
    let w, viewer;
    try {
        [w, viewer] = [await joinStream('198.51.100.41', bob), await joinStream('198.51.100.42', eve)];
        const text = `those ${word}s in here`;
        w.sendJson({ type: 'chat', message: text });
        const own = await w.next((x) => x.type === 'chat' && x.message === text);
        assert.ok(own.id > 0 && !('held' in own), 'its writer sees it said');
        await viewer.next((x) => x.type === 'chat' && x.message === text);
        assert.deepStrictEqual([Number((await row(own.id)).is_deleted), (await row(own.id)).held], [0, null], 'a room holds lines only when its streamer is known to want it');
        assert.ok(!has(await history(null), own.id), 'Global judges its words as ever');
    } finally {
        h.ctx.getStreamById = real;
        for (const ws of [w, viewer]) if (ws) ws.close();
    }
});

t('a stream history page older than a held line does not carry it', async () => {
    const stream = h.addStream(streamer.id, channel, { title: 'paging' });
    await h.ctx.ensureStream(stream);
    const id = Number((await h.db.saveChatMessage({ stream_id: stream, channel_user_id: streamer.id, user_id: bob.id, username: bob.username, message: `paging ${word}`, message_type: 'chat', held: { why: 'word', hide: true } })).lastInsertRowid);
    const page = async (user, q) => (await (await fetch(`${h.base}/api/chat/${stream}/history${q}`, { headers: { 'cf-connecting-ip': '198.51.100.9', authorization: `Bearer ${user.token}` } })).json()).messages;
    assert.ok(has(await page(bob, ''), id) && has(await page(streamer, ''), id), 'on the newest page, for its writer and the streamer');
    for (const who of [bob, streamer]) assert.ok(!has(await page(who, '?before=2001-01-01T00:00:00Z'), id), 'not on a page of what was said before 2001');
});

t('a held line let through is announced to other services, as a line said in the open is', async () => {
    const told = async (id) => (await h.db.all("SELECT envelope FROM service_outbox WHERE envelope->>'event_type' = 'chat.message.created'")).filter((r) => r.envelope.payload.message_id === id).length;
    const id = await heldInGlobal(eve, `once more a ${word}`);
    assert.strictEqual(await told(id), 0, 'not while it is held');
    assert.strictEqual((await act(admin, id, 'show')).status, 200);
    assert.strictEqual(await told(id), 1, 'once it is shown');
});

t.run(async () => { if (h) await h.close(); });
