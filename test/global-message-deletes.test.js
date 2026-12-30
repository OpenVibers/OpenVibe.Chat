'use strict';
/**
 * A Global line that goes for good takes its files out of Media (server/db/database.js _oweGlobalFiles, the queue in
 * server/media/attachment-deletes.js): its author, a moderator, a purge of a person's or a name's lines, a purge by
 * time, and the expiry sweep. Each owes the files in its own transaction and Media is asked once it commits; a delete
 * that rolls back asks nothing. A line that can still come back keeps its file, a file another line still carries
 * stays, and a send whose file Media would not keep owes what it had.
 */
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('Global lines take their files with them');
let h, db, ann, bob;
const files = new Map();
const asked = [];   // every DELETE Media was sent, by attachment id
let refuseKeep = null;
const count = (id) => asked.filter((a) => a === id).length;

function file(owner) {
    const id = 'att_' + ids.ulid();
    files.set(id, { id, owner: owner.subject_id, kind: 'image', mime: 'image/png', name: 'p.png', size: 3, url: 'https://openvibe.media/a/' + id + '/p.png' });
    return id;
}
async function line(owner, attachments, extra = {}) {
    const res = await db.saveChatMessage({
        user_id: owner.id, username: owner.username, message: 'look', message_type: 'chat', is_global: true, held: null,
        globalFiles: attachments.map((id) => ({ ...files.get(id), owner_subject: owner.subject_id })), ...extra,
    });
    return Number(res.lastInsertRowid);
}
const owed = async () => (await db.all('SELECT attachment_id FROM media_attachment_deletes ORDER BY attachment_id')).map((r) => r.attachment_id);

t('boot with a Media that counts every delete', async () => {
    h = await boot({ env: { CHAT_GLOBAL_ATTACHMENTS: '1', CHAT_WEB_URL: 'https://openvibe.chat' } });
    db = h.db;
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    for (const u of [ann, bob]) await h.ctx.upsertUser(h.live.users.get(u.id));
    require('../server/media/attachments')._setFetch(async (url, opts) => {
        const [, , , , id, keep] = new URL(url).pathname.split('/');
        const f = files.get(id);
        const answer = (status) => ({ ok: status < 400, status, json: async () => (status < 400 ? f || {} : {}) });
        if (opts.method === 'DELETE') asked.push(id);
        if (!f || f.owner !== opts.headers['X-OV-Subject']) return answer(404);
        if (opts.method === 'POST' && keep === 'keep') return answer(refuseKeep === id ? 500 : 200);
        if (opts.method === 'DELETE') { files.delete(id); return answer(204); }
        return answer(200);
    });
});

t('its author deletes it: each file is asked for once, as its uploader', async () => {
    const a = file(ann), b = file(ann);
    const id = await line(ann, [a, b]);
    assert.equal((await h.http('DELETE', '/api/chat/messages/' + id, { token: bob.token })).status, 403);
    assert.deepEqual(asked, [], 'a refused delete asks Media nothing');
    const r = await h.http('DELETE', '/api/chat/messages/' + id, { token: ann.token });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual([count(a), count(b)], [1, 1]);
    assert.ok(!files.has(a) && !files.has(b));
    assert.equal((await h.http('DELETE', '/api/chat/messages/' + id, { token: ann.token })).status, 404);
    assert.deepEqual([count(a), count(b)], [1, 1], 'a second delete asks nothing again');
    assert.deepEqual(await owed(), []);
});

t('a moderator delete that rolls back asks nothing; the one that commits asks once', async () => {
    const a = file(bob);
    const id = await line(bob, [a]);
    await assert.rejects(db.tx(async () => {
        assert.equal((await db.deleteChatMessage(id, ann.id)).changes, 1);
        throw new Error('the moderation log could not be written');
    }), /moderation log/);
    assert.equal(count(a), 0, 'the delete was undone: Media is not asked');
    assert.deepEqual(await owed(), [], 'and nothing is owed');
    assert.equal(Number((await db.get('SELECT is_deleted FROM chat_messages WHERE id = ?', [id])).is_deleted), 0);
    await db.tx(async () => { assert.equal((await db.deleteChatMessage(id, ann.id)).changes, 1); });
    assert.equal(count(a), 1);
});

t("a purge of a person's lines, of a name's lines and of a time range takes their files", async () => {
    const mine = [file(ann), file(ann)], theirs = file(bob);
    await line(ann, [mine[0]]);
    await line(ann, [mine[1]]);
    const kept = await line(bob, [theirs]);
    await db.deleteUserChatMessages(ann.id, { deletedBy: 1 });
    assert.deepEqual(mine.map(count), [1, 1]);
    assert.equal(count(theirs), 0, "another person's line keeps its file");
    const named = file(bob);
    await line(bob, [named]);
    await db.deleteRelayUserMessages(bob.username, { deletedBy: 'admin' });
    assert.deepEqual([count(theirs), count(named)], [1, 1]);
    const ranged = file(ann);
    await line(ann, [ranged]);
    const from = new Date(Date.now() - 60_000).toISOString(), to = new Date(Date.now() + 60_000).toISOString();
    const res = await db.deleteChatMessagesByTimeRange(null, from, to, 'admin');
    assert.ok(res.ids.length >= 1 && !res.ids.includes(kept), 'the range reaches only lines still standing');
    assert.equal(count(ranged), 1);
    assert.deepEqual(await owed(), []);
});

t('the expiry sweep takes the files of the lines it retires', async () => {
    const a = file(ann);
    const id = await line(ann, [a]);
    await db.run("UPDATE chat_messages SET auto_delete_at = '2000-01-01T00:00:00.000Z' WHERE id = ?", [id]);
    const retired = await db.deleteExpiredChatMessages(500);
    assert.ok(retired.some((r) => Number(r.id) === id));
    assert.equal(count(a), 1);
    assert.equal(Number((await db.get('SELECT count(*) AS n FROM global_message_attachments WHERE message_id = ?', [id])).n), 0);
    await db.deleteExpiredChatMessages(500);
    assert.equal(count(a), 1, 'once');
});

t('a line that can still come back keeps its file until it goes for good', async () => {
    const a = file(ann);
    const id = await line(ann, [a]);
    await db.holdLines([id], 'word');
    assert.equal(count(a), 0);
    assert.equal(await db.releaseHeldLine(id, 'ok', await db.get('SELECT * FROM chat_messages WHERE id = ?', [id])), true);
    assert.equal(count(a), 0);
    await db.holdLines([id], 'word');
    await db.deleteChatMessage(id, ann.id);
    assert.equal(count(a), 1);
});

t('a file another message still carries stays until the last one goes', async () => {
    const a = file(ann);
    const id = await line(ann, [a]);
    const conv = (await db.get('INSERT INTO dm_conversations (created_by) VALUES (?) RETURNING id', [ann.id])).id;
    const dmId = (await db.get('INSERT INTO dm_messages (conversation_id, sender_id, message) VALUES (?, ?, ?) RETURNING id', [conv, ann.id, 'same picture'])).id;
    await db.run("INSERT INTO dm_message_attachments (message_id, attachment_id, owner_subject, name, mime, kind, url) VALUES (?, ?, ?, 'p.png', 'image/png', 'image', ?)",
        [dmId, a, ann.subject_id, files.get(a).url]);
    await db.deleteChatMessage(id, ann.id);
    assert.equal(count(a), 0, 'the direct message still carries it');
    assert.deepEqual(await owed(), []);
    assert.equal(await require('../server/chat/dm').deleteMessage(dmId, ann.id), true);
    assert.equal(count(a), 1, 'the last one takes it');
});

t('a send whose file Media will not keep owes every file it had', async () => {
    const first = file(ann), second = file(ann);
    refuseKeep = second;
    await assert.rejects(line(ann, [first, second]), (err) => err.status === 502);
    refuseKeep = null;
    assert.deepEqual([count(first), count(second)], [1, 1]);
    assert.equal(Number((await db.get('SELECT count(*) AS n FROM global_message_attachments WHERE attachment_id = ANY(?)', [[first, second]])).n), 0);
    assert.deepEqual(await owed(), []);
});

t.run(async () => { if (h) await h.close(); });
