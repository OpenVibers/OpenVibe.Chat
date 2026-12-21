'use strict';
/**
 * Item 36 (cross-site unread counts and DMs end to end): Shared's dock runs on every site root and reads
 * Chat's /api/dm/unread cross-origin with a Bearer token (dock.js chatCall, credentials omitted). The full
 * cycle — send, cross-origin unread, read, reply, the other side's unread — must work from first-party
 * site origins (live, blog, my; www.live rides the credentialed list) and stay refused for any other origin.
 * The reply lands in the same second as alice's send auto-mark: unread compares message ids, not the
 * one-second-precision last_read_at text, so a fast reply still counts.
 *
 *   node test/dm-unread-xsite.test.js
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('dm unread cross-site');
let h, alice, bob, carol;
const dmApi = (method, path, u, body) => h.http(method, `/api/dm${path}`, { token: u && u.token, body });
const xread = async (u, origin) => {
    const r = await fetch(`${h.base}/api/dm/unread`, { headers: { authorization: `Bearer ${u.token}`, origin } });
    return { status: r.status, acao: r.headers.get('access-control-allow-origin'), body: JSON.parse(await r.text().catch(() => '{}')) };
};

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    alice = h.addUser('alice', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    carol = h.addUser('carol', { subject: ids.newId('user') });
    for (const u of [alice, bob, carol]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
});

t('unread → read → reply, read cross-origin from the site roots the dock lives on', async () => {
    let r = await dmApi('POST', '/conversations', alice, { user_ids: [bob.id] });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const conv = r.body.conversation.id;
    r = await dmApi('POST', `/conversations/${conv}/messages`, alice, { message: 'hi bob, cross-site' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));

    let x = await xread(bob, 'https://openvibe.live');
    assert.deepStrictEqual([x.status, x.body.unread, x.acao], [200, 1, 'https://openvibe.live'], 'bob\'s unread reads from Live');
    x = await xread(bob, 'https://openvibe.blog');
    assert.deepStrictEqual([x.status, x.body.unread, x.acao], [200, 1, 'https://openvibe.blog'], 'and from Blog');
    x = await xread(bob, 'https://openvibe.my');
    assert.deepStrictEqual([x.status, x.body.unread, x.acao], [200, 1, 'https://openvibe.my'], 'and from My');
    x = await xread(bob, 'https://www.openvibe.live');
    assert.strictEqual(x.acao, 'https://www.openvibe.live', 'the www form is allowed too');

    r = await dmApi('POST', `/conversations/${conv}/read`, bob, { all: true });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    x = await xread(bob, 'https://openvibe.live');
    assert.strictEqual(x.body.unread, 0, 'reading clears it on the other side too');

    r = await dmApi('POST', `/conversations/${conv}/messages`, bob, { message: 'hi alice' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    x = await xread(alice, 'https://openvibe.blog');
    assert.strictEqual(x.body.unread, 1, 'alice sees bob\'s reply unread from Blog');
    x = await xread(carol, 'https://openvibe.live');
    assert.strictEqual(x.body.unread, 0, 'a bystander\'s unread is untouched');

    x = await xread(bob, 'https://evil.test');
    assert.strictEqual(x.status, 403, 'an unlisted origin is refused, readable or not');
});

t('pinned clock: same-second ties, partial acks bound to delivered ids, old-version reads reconcile', async () => {
    // Every timestamp the unread logic compares is pinned to one second via SQL (the DB clock behind
    // ov_now() is wall time; pinning the stored values is what makes the tie deterministic — no
    // dependence on where the HTTP calls land inside a real second).
    const PIN = '2026-12-20 12:00:00';
    const base = (await xread(alice, 'https://openvibe.live')).body.unread; // bob's still-unread reply from the cycle above
    let r = await dmApi('POST', '/conversations', carol, { user_ids: [alice.id] });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const conv2 = r.body.conversation.id;
    await dmApi('POST', `/conversations/${conv2}/messages`, carol, { message: 'pinned one' });
    await dmApi('POST', `/conversations/${conv2}/messages`, carol, { message: 'pinned two' });
    await h.db.run('UPDATE dm_messages SET created_at = ? WHERE conversation_id = ?', [PIN, conv2]);
    const ids = (await h.db.all('SELECT id FROM dm_messages WHERE conversation_id = ? ORDER BY id', [conv2])).map((m) => m.id);
    assert.strictEqual(ids.length, 2);

    let x = await xread(alice, 'https://openvibe.live');
    assert.strictEqual(x.body.unread, base + 2, 'same-second pair both count unread under the id cursor');

    // Partial ack (delayed: composed for message 1, lands after message 2 exists): only message 1 clears.
    r = await dmApi('POST', `/conversations/${conv2}/read`, alice, { message_ids: [ids[0]] });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    x = await xread(alice, 'https://openvibe.live');
    assert.strictEqual(x.body.unread, base + 1, 'partial ack clears only the delivered message');
    r = await dmApi('POST', `/conversations/${conv2}/read`, alice, { message_ids: [ids[0]] });
    assert.strictEqual(r.status, 200);
    x = await xread(alice, 'https://openvibe.live');
    assert.strictEqual(x.body.unread, base + 1, 'a retried partial ack neither regresses nor over-clears');

    // Dock-poll shape: message 3 arrives after the fetched page; a bare ack must not clear it (or m2).
    await dmApi('POST', `/conversations/${conv2}/messages`, carol, { message: 'pinned three' });
    await h.db.run('UPDATE dm_messages SET created_at = ? WHERE conversation_id = ?', [PIN, conv2]);
    r = await dmApi('POST', `/conversations/${conv2}/read`, alice, {});
    assert.strictEqual(r.status, 200);
    x = await xread(alice, 'https://openvibe.live');
    assert.strictEqual(x.body.unread, base + 2, 'a bare poll ack clears nothing it never rendered');
    r = await dmApi('POST', `/conversations/${conv2}/read`, alice, { last_id: ids[1] });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    x = await xread(alice, 'https://openvibe.live');
    assert.strictEqual(x.body.unread, base + 1, 'a last_id ack clears only up to the rendered bound');

    // Explicit mark-all still clears everything, and a later stale partial ack cannot resurrect unread.
    r = await dmApi('POST', `/conversations/${conv2}/read`, alice, { all: true });
    assert.strictEqual(r.status, 200);
    x = await xread(alice, 'https://openvibe.live');
    assert.strictEqual(x.body.unread, base, 'mark-all clears all');
    await dmApi('POST', `/conversations/${conv2}/read`, alice, { message_ids: [ids[0]] });
    x = await xread(alice, 'https://openvibe.live');
    assert.strictEqual(x.body.unread, base, 'a stale partial ack after mark-all does not regress the cursor');

    // Old-version read (timestamp advanced, id cursor left stale by a pre-cursor writer): reconciles.
    // Same-second legacy mark-all: second-precision timestamp at the stamp's own second still credits.
    await h.db.run("UPDATE dm_participants SET last_read_at = ?, last_read_message_id = 0, read_cursor_at = '2026-12-20T12:00:00.000Z' WHERE conversation_id = ? AND user_id = ?", [PIN, conv2, alice.id]);
    x = await xread(alice, 'https://openvibe.live');
    assert.strictEqual(x.body.unread, base, 'a same-second old-version read reconciles to nothing unread');
    // A delayed partial ack landing after that old-version read resurrects nothing it cleared.
    await dmApi('POST', `/conversations/${conv2}/read`, alice, { message_ids: [ids[0]] });
    x = await xread(alice, 'https://openvibe.live');
    assert.strictEqual(x.body.unread, base, 'delayed partial ack after an old-version read resurrects nothing');
});

t('partial ack of the latest page never jumps an undelivered older message', async () => {
    const base = (await xread(alice, 'https://openvibe.live')).body.unread;
    let r = await dmApi('POST', '/conversations', carol, { user_ids: [alice.id] });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const conv3 = r.body.conversation.id;
    for (const text of ['gap one', 'gap two unseen', 'gap three']) {
        r = await dmApi('POST', `/conversations/${conv3}/messages`, carol, { message: text });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    }
    const mids = (await h.db.all("SELECT id FROM dm_messages WHERE conversation_id = ? AND message LIKE 'gap%' ORDER BY id", [conv3])).map((m) => m.id);
    assert.strictEqual(mids.length, 3);
    let x = await xread(alice, 'https://openvibe.live');
    assert.strictEqual(x.body.unread, base + 3, 'all three count unread first');

    // Ack the latest page skipping the middle message (never rendered): the cursor must
    // stop before it, not jump to the newest acked id.
    r = await dmApi('POST', `/conversations/${conv3}/read`, alice, { message_ids: [mids[0], mids[2]] });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    x = await xread(alice, 'https://openvibe.live');
    // Single-cursor semantics: the cursor stops before the gap, so the rendered newest
    // message stays counted until the gap is acked too — conservative, never clears unseen.
    assert.strictEqual(x.body.unread, base + 2, 'the skipped middle message (and the blocked newest) stay unread');

    // Acking the gap completes the run: the earlier ack of the newest message now counts too.
    r = await dmApi('POST', `/conversations/${conv3}/read`, alice, { message_ids: [mids[1]] });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    x = await xread(alice, 'https://openvibe.live');
    assert.strictEqual(x.body.unread, base, 'acking the gap advances through the previously acked newest message');
});

t.run(async () => { if (h && h.close) await h.close(); });
