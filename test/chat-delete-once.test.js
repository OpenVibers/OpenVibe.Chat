'use strict';
/**
 * A delete acts once, and a reply never quotes a line that is gone (the recheck of Chat#988).
 *
 * - A channel moderator's delete of a line that is already deleted (a double click, a second
 *   moderator, a line its expiry retired) keeps the first deleter on record, writes no second
 *   moderation log line and announces nothing twice. The answer stays the same 200.
 * - The delete and its moderation log line commit together: a log write that fails undoes the
 *   delete, so the moderator's retry deletes the line and logs it.
 * - A REST reply (POST /api/chat/send) to a line past its expiry carries no quote of it, as the
 *   socket's reply and the history's reply already do, even before the sweep retires the line.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('chat-delete-once');
let h, owner, modA, modB, poster, cid;

const outboxSeq = async () => (await h.db.get('SELECT COALESCE(MAX(id), 0) AS s FROM service_outbox')).s;
const deletionsAfter = async (seq) => Number((await h.db.get(
    "SELECT COUNT(*) AS n FROM service_outbox WHERE envelope->>'event_type' = 'chat.message.deleted' AND id > ?", [seq])).n);
const deleteLogs = async (id) => (await h.db.all(
    "SELECT actor_user_id FROM moderation_actions WHERE action_type = 'channel_message_delete' AND (details::jsonb->>'message_id')::int = ? ORDER BY id", [id]))
    .map((r) => Number(r.actor_user_id));
async function say(message, over = {}) {
    return Number((await h.db.saveChatMessage({ stream_id: null, channel_user_id: owner.id, user_id: poster.id, username: poster.username, message, message_type: 'chat', is_global: 0, ...over })).lastInsertRowid);
}
const modDelete = (who, id) => h.http('POST', `/api/chat/channels/${cid}/moderation/messages/${id}/delete`, { token: who.token });

t('boot', async () => {
    h = await boot({});
    owner = h.addUser('once-owner');
    modA = h.addUser('once-mod-a');
    modB = h.addUser('once-mod-b');
    poster = h.addUser('once-poster');
    cid = h.addChannel(owner.id);
    await h.ctx.sync();
    for (const mod of [modA, modB]) await h.db.addChannelModerator(cid, mod.id, owner.id);   // Chat's own row (C-04)
});

t('a second moderator delete of the same line changes nothing and logs nothing', async () => {
    const id = await say('take this back');
    const seq = await outboxSeq();
    const first = await modDelete(modA, id);
    assert.strictEqual(first.status, 200, first.text);
    assert.deepStrictEqual(first.body, { message: 'Message deleted', ids: [id] });
    const row = await h.db.get('SELECT is_deleted, deleted_by, deleted_at FROM chat_messages WHERE id = ?', [id]);
    assert.strictEqual(Number(row.is_deleted), 1);
    assert.strictEqual(Number(row.deleted_by), modA.id);

    for (const who of [modA, modB]) {
        const again = await modDelete(who, id);
        assert.strictEqual(again.status, 200, again.text);
        assert.deepStrictEqual(again.body, { message: 'Message deleted', ids: [id] }, 'the same answer for a line already gone');
    }
    const after = await h.db.get('SELECT deleted_by, deleted_at FROM chat_messages WHERE id = ?', [id]);
    assert.strictEqual(Number(after.deleted_by), modA.id, 'the first moderator stays the one who deleted it');
    assert.strictEqual(String(after.deleted_at), String(row.deleted_at), 'the delete time is not moved');
    assert.deepStrictEqual(await deleteLogs(id), [modA.id], 'one log line, naming the first moderator');
    assert.strictEqual(await deletionsAfter(seq), 1, 'the delete is announced once');
});

t('a line its expiry retired is not put down to a moderator', async () => {
    const id = await say('gone by itself', { auto_delete_at: new Date(Date.now() - 60_000).toISOString() });
    await h.db.deleteExpiredChatMessages(500);
    assert.strictEqual(Number((await h.db.get('SELECT is_deleted FROM chat_messages WHERE id = ?', [id])).is_deleted), 1);
    const seq = await outboxSeq();
    const r = await modDelete(modB, id);
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual((await h.db.get('SELECT deleted_by FROM chat_messages WHERE id = ?', [id])).deleted_by, null);
    assert.deepStrictEqual(await deleteLogs(id), []);
    assert.strictEqual(await deletionsAfter(seq), 0);
});

t('a delete whose log line failed is undone, so the retry deletes it and logs it', async () => {
    const id = await say('the log must name who took this');
    const seq = await outboxSeq();
    const logAction = h.db.logModerationAction;
    h.db.logModerationAction = async () => { throw new Error('the moderation log is unavailable'); };
    let first;
    try { first = await modDelete(modA, id); } finally { h.db.logModerationAction = logAction; }
    assert.strictEqual(first.status, 500, first.text);
    const kept = await h.db.get('SELECT is_deleted, deleted_by FROM chat_messages WHERE id = ?', [id]);
    assert.deepStrictEqual([Number(kept.is_deleted), kept.deleted_by], [0, null], 'no delete without its log line');
    assert.strictEqual(await deletionsAfter(seq), 0, 'nothing announced for a delete that did not happen');

    const retry = await modDelete(modA, id);
    assert.strictEqual(retry.status, 200, retry.text);
    assert.strictEqual(Number((await h.db.get('SELECT deleted_by FROM chat_messages WHERE id = ?', [id])).deleted_by), modA.id);
    assert.deepStrictEqual(await deleteLogs(id), [modA.id], 'the retry leaves the log line');
    assert.strictEqual(await deletionsAfter(seq), 1, 'announced once');
});

t('a REST reply to a line past its expiry quotes nothing of it', async () => {
    const ws = await h.ws();
    ws.sendJson({ type: 'join' });
    await ws.next((m) => m.type === 'auth');
    // Past its expiry, not yet swept: the row still holds its words (saved live, then its time ran out).
    const gone = Number((await h.db.saveChatMessage({ stream_id: null, user_id: poster.id, username: poster.username, message: 'expired words', message_type: 'chat', is_global: 1, auto_delete_at: new Date(Date.now() + 60_000).toISOString() })).lastInsertRowid);
    await h.db.run('UPDATE chat_messages SET auto_delete_at = ? WHERE id = ?', [new Date(Date.now() - 5_000).toISOString(), gone]);
    const held = await h.db.get('SELECT is_deleted, message FROM chat_messages WHERE id = ?', [gone]);
    assert.deepStrictEqual([Number(held.is_deleted), held.message], [0, 'expired words'], 'the sweep has not retired it yet');
    const live = Number((await h.db.saveChatMessage({ stream_id: null, user_id: poster.id, username: poster.username, message: 'still here', message_type: 'chat', is_global: 1 })).lastInsertRowid);

    let r = await h.http('POST', '/api/chat/send', { token: owner.token, body: { message: 'replying to the gone one', reply_to_id: gone } });
    assert.strictEqual(r.status, 200, r.text);
    const toGone = await ws.next((m) => m.type === 'chat' && m.message === 'replying to the gone one');
    assert.strictEqual(toGone.reply_to, undefined, 'no quote of an expired line');
    assert.ok(!JSON.stringify(toGone).includes('expired words'));

    r = await h.http('POST', '/api/chat/send', { token: owner.token, body: { message: 'replying to the live one', reply_to_id: live } });
    assert.strictEqual(r.status, 200, r.text);
    const toLive = await ws.next((m) => m.type === 'chat' && m.message === 'replying to the live one');
    assert.strictEqual(toLive.reply_to && toLive.reply_to.message, 'still here', 'a visible parent is still quoted');
    ws.close();
});

t.run(async () => { if (h) await h.close(); });
