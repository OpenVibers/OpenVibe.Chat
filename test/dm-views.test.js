'use strict';
/**
 * DMs for participants only (views plan step 5): a conversation's numbers are its opens and its seen messages,
 * visible only to the people in it, never people counts, and never written to room audience or Report.
 * Polish C1 (12-20): the page no longer prints the Opens/Seen line; the numbers stay on the participants-only API.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('dm views');
let h, alice, bob, carol, conv;
const cookie = (u) => ({ cookie: `ov_token=${u.token}` });
const req = async (method, path, { headers = {} } = {}) => {
    const r = await fetch(`${h.base}${path}`, { method, headers, redirect: 'manual' });
    return { status: r.status, headers: r.headers, text: await r.text() };
};
const dmApi = (method, path, u, body) => h.http(method, `/api/dm${path}`, { token: u && u.token, body });

t('boot', async () => {
    h = await boot();
    alice = h.addUser('alice', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    carol = h.addUser('carol', { subject: ids.newId('user') });
    for (const u of [alice, bob, carol]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
});

t('participants only: opens and seen, never people counts', async () => {
    let r = await dmApi('POST', '/conversations', alice, { user_ids: [bob.id] });
    assert.strictEqual(r.status, 200, r.text);
    conv = r.body.conversation.id;
    for (const message of ['hi bob', 'are you there?']) {
        r = await dmApi('POST', `/conversations/${conv}/messages`, alice, { message });
        assert.strictEqual(r.status, 200, r.text);
    }
    let stats = await dmApi('GET', `/conversations/${conv}/stats`, alice);
    assert.strictEqual(stats.status, 200);
    assert.strictEqual(stats.headers.get('cache-control'), 'private, no-store');
    assert.deepStrictEqual(stats.body, { conversation_id: conv, opens: 0, seen: 0 }, 'no opens or read messages yet');

    // A non-participant cannot read the numbers through the API, and the page looks like a missing conversation.
    stats = await dmApi('GET', `/conversations/${conv}/stats`, carol);
    assert.strictEqual(stats.status, 403);
    assert.ok(!stats.text.includes('opens') && !stats.text.includes('seen'));
    const theirs = await req('GET', `/messages/${conv}`, { headers: cookie(carol) });
    const none = await req('GET', '/messages/999999', { headers: cookie(carol) });
    assert.deepStrictEqual([theirs.status, none.status], [404, 404]);
    assert.ok(!theirs.text.includes('oc-dm-stats') && !theirs.text.includes('Opens:'));

    // Bob opens the conversation: one open; both of Alice's messages are seen by him.
    let page = await req('GET', `/messages/${conv}`, { headers: cookie(bob) });
    assert.strictEqual(page.status, 200);
    assert.ok(!page.text.includes('oc-dm-stats') && !page.text.includes('Opens:'), 'the participant page no longer shows the opens line (polish C1, 12-20)');
    stats = await dmApi('GET', `/conversations/${conv}/stats`, bob);
    assert.deepStrictEqual(stats.body, { conversation_id: conv, opens: 1, seen: 2 });
    stats = await dmApi('GET', `/conversations/${conv}/stats`, alice);
    assert.deepStrictEqual(stats.body, { conversation_id: conv, opens: 1, seen: 2 }, 'all participants see the same numbers');

    // Alice opens it: another open, still two seen (Bob has sent nothing yet).
    page = await req('GET', `/messages/${conv}`, { headers: cookie(alice) });
    assert.ok(!page.text.includes('Opens:'), 'still no opens line on the page');
    // Bob sends one; it is not seen until Alice opens again.
    r = await dmApi('POST', `/conversations/${conv}/messages`, bob, { message: 'yes' });
    assert.strictEqual(r.status, 200, r.text);
    stats = await dmApi('GET', `/conversations/${conv}/stats`, bob);
    assert.deepStrictEqual(stats.body, { conversation_id: conv, opens: 2, seen: 2 }, 'the sender auto-reads their own line but it is not seen by the other person yet');
    page = await req('GET', `/messages/${conv}`, { headers: cookie(alice) });
    assert.ok(!page.text.includes('Opens:'), 'opening still counts (asserted through the stats API), it is just not printed on the page');

    // No people counts or actor ids are stored: only the conversation counter row.
    const row = await h.db.get('SELECT * FROM dm_view_counts WHERE conversation_id = ?', [conv]);
    assert.deepStrictEqual(Object.keys(row).sort(), ['conversation_id', 'opens', 'updated_at']);
    assert.ok(!JSON.stringify(row).includes(String(alice.id)) && !JSON.stringify(row).includes(String(bob.id)), 'no person is stored');
    const audience = await h.db.get('SELECT COUNT(*) AS c FROM room_audience_opens');
    assert.strictEqual(Number(audience.c), 0, 'a DM never writes room audience opens');
});

t('receipts are scoped to delivered ids: a mark-read call and a 50-message page never mark unseen messages seen', async () => {
    const added = await h.db.get(`INSERT INTO dm_messages (conversation_id, sender_id, message, sender_subject_id)
        VALUES (?, ?, 'one new line', ?) RETURNING id`, [conv, bob.id, bob.subject_id]);
    const newId = Number(added.id);
    let stats = await dmApi('GET', `/conversations/${conv}/stats`, alice);
    assert.strictEqual(stats.body.seen, 3, 'the new line starts unseen');
    // A bare mark-read call (no delivered ids) only advances last_read_at, never receipts.
    let r = await dmApi('POST', `/conversations/${conv}/read`, alice, {});
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body, { ok: true }, 'the legacy bare read response stays { ok: true }');
    stats = await dmApi('GET', `/conversations/${conv}/stats`, alice);
    assert.strictEqual(stats.body.seen, 3, 'a mark-read call without delivered ids marks nothing seen');
    // A mark-read call naming the delivered id marks just that message and returns the accepted ids.
    r = await dmApi('POST', `/conversations/${conv}/read`, alice, { message_ids: [newId] });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body, { ok: true, accepted: [newId] }, 'a delivered-id read acknowledges exactly the ids it accepted');
    stats = await dmApi('GET', `/conversations/${conv}/stats`, alice);
    assert.strictEqual(stats.body.seen, 4, 'only the delivered id was marked seen');

    // 51 new messages: opening the page delivers the newest 50, leaving the oldest of the 51 unseen.
    for (let i = 0; i < 51; i++) {
        await h.db.run(`INSERT INTO dm_messages (conversation_id, sender_id, message, sender_subject_id)
            VALUES (?, ?, ?, ?)`, [conv, bob.id, `bulk ${i}`, bob.subject_id]);
    }
    const before = await h.db.get('SELECT COUNT(*) AS n FROM dm_messages WHERE conversation_id = ? AND seen_at IS NULL', [conv]);
    assert.strictEqual(Number(before.n), 51, 'all 51 new messages are unseen before the page');
    const page = await req('GET', `/messages/${conv}`, { headers: cookie(alice) });
    assert.strictEqual(page.status, 200);
    stats = await dmApi('GET', `/conversations/${conv}/stats`, alice);
    assert.strictEqual(stats.body.seen, 54, 'the page marked its 50 delivered messages seen, never the 51st unseen one');
    assert.ok(!page.text.includes('Opens:'), 'no opens line on the page');
    const still = await h.db.all('SELECT id FROM dm_messages WHERE conversation_id = ? AND seen_at IS NULL', [conv]);
    assert.strictEqual(still.length, 1, 'exactly the undelivered oldest message stays unseen');
});

t('message API omits per-message seen_at; receipts stay aggregate in stats', async () => {
    const r = await dmApi('GET', `/conversations/${conv}/messages?limit=100`, alice);
    assert.strictEqual(r.status, 200, r.text);
    assert.ok(r.body.messages.length > 0, 'messages are returned');
    for (const m of r.body.messages) assert.ok(!Object.prototype.hasOwnProperty.call(m, 'seen_at'), 'no per-message seen_at is exposed');
    assert.ok(!r.text.includes('seen_at'), 'the wire response never mentions seen_at');
    const stats = await dmApi('GET', `/conversations/${conv}/stats`, alice);
    assert.ok(stats.body.seen >= 54, 'the aggregate receipt count remains available');
});

t.run(async () => { if (h && h.close) await h.close(); });
