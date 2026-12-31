'use strict';
/**
 * Item 36 (cross-site unread counts and DMs end to end): Shared's dock runs on every site root and reads
 * Chat's /api/dm/unread cross-origin with a Bearer token (dock.js chatCall, credentials omitted). The full
 * cycle — send, cross-origin unread, read, reply, the other side's unread — must work from first-party
 * site origins (live, blog, my; www.live rides the credentialed list) and stay refused for any other origin.
 *
 * Unread is exact per reader (Chat#984, migration 0109): a message is read for a reader when an
 * acknowledgement named it, or when an explicit read (or the previous release's mark-read,
 * during a rollout or after a rollback) saw it. Never by a second-precision
 * timestamp, a cursor, another reader's receipt or the reader's own send. The cases below pin timestamps and ids in SQL where the order matters, so nothing
 * depends on where a request lands inside a real second.
 *
 *   node test/dm-unread-xsite.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('dm unread cross-site');
let h, alice, bob, carol;
const dmApi = (method, p, u, body) => h.http(method, `/api/dm${p}`, { token: u && u.token, body });
const xread = async (u, origin) => {
    const r = await fetch(`${h.base}/api/dm/unread`, { headers: { authorization: `Bearer ${u.token}`, origin } });
    return { status: r.status, acao: r.headers.get('access-control-allow-origin'), body: JSON.parse(await r.text().catch(() => '{}')) };
};
async function conversation(from, others) {
    const r = await dmApi('POST', '/conversations', from, { user_ids: others.map((u) => u.id), ...(others.length > 1 ? { name: 'Group' } : {}) });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    return r.body.conversation.id;
}
async function send(from, conv, text) {
    const r = await dmApi('POST', `/conversations/${conv}/messages`, from, { message: text });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    return Number(r.body.message.id);
}
/** The reader's unread count for one conversation, as their conversation list shows it. */
async function unreadIn(u, conv) {
    const r = await dmApi('GET', '/conversations', u);
    const c = r.body.conversations.find((x) => x.id === conv);
    return Number(c.unread_count);
}
const ack = (u, conv, body) => dmApi('POST', `/conversations/${conv}/read`, u, body);
/** Live's messenger and the legacy REST call: POST …/read with no body at all, an explicit read. */
const readNoBody = (u, conv) => h.http('POST', `/api/dm/conversations/${conv}/read`, { token: u.token });
/** The previous release's mark-read, exactly as it ran: it moved only last_read_at. */
const oldReleaseRead = (u, conv) => h.db.run('UPDATE dm_participants SET last_read_at = ov_now() WHERE conversation_id = ? AND user_id = ?', [conv, u.id]);
/** The previous release's unread reading (rollback): created_at > last_read_at. */
async function oldReleaseUnread(u, conv) {
    const row = await h.db.get(`SELECT COUNT(*) AS c FROM dm_messages m JOIN dm_participants p ON p.conversation_id = m.conversation_id AND p.user_id = ?
        WHERE m.conversation_id = ? AND m.created_at > p.last_read_at AND m.sender_id != ?`, [u.id, conv, u.id]);
    return Number(row.c);
}
const pin = (msgIds, at) => h.db.run(`UPDATE dm_messages SET created_at = ? WHERE id IN (${msgIds.map(() => '?').join(',')})`, [at, ...msgIds]);
const noticesCleared = (u, conv) => h.live.effects.filter((e) => e.name === 'notify/dm-read' && e.body.user_id === u.id && e.body.conversation_id === conv).length;

/** Fresh people for each case (all made at boot): a one-to-one conversation is one per pair, so no case inherits another's. */
const casts = [];
async function cast() { [alice, bob, carol] = casts.shift(); }

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    for (let round = 1; round <= 9; round++) {
        const people = ['alice', 'bob', 'carol'].map((n) => h.addUser(round === 1 ? n : `${n}${round}`, { subject: ids.newId('user') }));
        for (const u of people) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
        casts.push(people);
    }
});

t('unread → read → reply, read cross-origin from the site roots the dock lives on', async () => {
    await cast();
    const conv = await conversation(alice, [bob]);
    await send(alice, conv, 'hi bob, cross-site');

    let x = await xread(bob, 'https://openvibe.live');
    assert.deepStrictEqual([x.status, x.body.unread, x.acao], [200, 1, 'https://openvibe.live'], 'bob\'s unread reads from Live');
    x = await xread(bob, 'https://openvibe.blog');
    assert.deepStrictEqual([x.status, x.body.unread, x.acao], [200, 1, 'https://openvibe.blog'], 'and from Blog');
    x = await xread(bob, 'https://openvibe.my');
    assert.deepStrictEqual([x.status, x.body.unread, x.acao], [200, 1, 'https://openvibe.my'], 'and from My');
    x = await xread(bob, 'https://www.openvibe.live');
    assert.strictEqual(x.acao, 'https://www.openvibe.live', 'the www form is allowed too');

    const r = await ack(bob, conv, { all: true });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    x = await xread(bob, 'https://openvibe.live');
    assert.strictEqual(x.body.unread, 0, 'reading clears it on the other side too');

    await send(bob, conv, 'hi alice');
    x = await xread(alice, 'https://openvibe.blog');
    assert.strictEqual(x.body.unread, 1, 'alice sees bob\'s reply unread from Blog');
    x = await xread(carol, 'https://openvibe.live');
    assert.strictEqual(x.body.unread, 0, 'a bystander\'s unread is untouched');

    x = await xread(bob, 'https://evil.test');
    assert.strictEqual(x.status, 403, 'an unlisted origin is refused, readable or not');
});

t('the previous release\'s mark-read reads what was there, not what lands in the same second after it', async () => {
    await cast();
    const conv = await conversation(carol, [alice]);
    const m1 = await send(carol, conv, 'legacy one');
    await oldReleaseRead(alice, conv);
    const { last_read_at: at } = await h.db.get('SELECT last_read_at FROM dm_participants WHERE conversation_id = ? AND user_id = ?', [conv, alice.id]);
    await pin([m1], at);
    const m2 = await send(carol, conv, 'legacy two, same second');
    await pin([m2], at);
    assert.strictEqual(await unreadIn(alice, conv), 1, 'the message after the old read counts, though its second equals last_read_at');

    // A delayed acknowledgement of the first message does not take the second with it.
    await ack(alice, conv, { message_ids: [m1] });
    assert.strictEqual(await unreadIn(alice, conv), 1, 'a late ack of m1 leaves m2 unread');
    await ack(alice, conv, { message_ids: [m2] });
    assert.strictEqual(await unreadIn(alice, conv), 0, 'acking m2 reads it');
});

t('a rollback reader never loses an unread sibling of an acknowledged message', async () => {
    await cast();
    const conv = await conversation(carol, [alice]);
    const m1 = await send(carol, conv, 'sibling one');
    const m2 = await send(carol, conv, 'sibling two');
    await pin([m1, m2], '2026-12-20 12:00:00');
    await ack(alice, conv, { message_ids: [m1] });
    assert.strictEqual(await unreadIn(alice, conv), 1, 'this release: m2 unread');
    assert.ok(await oldReleaseUnread(alice, conv) >= 1, 'the previous release still counts m2 (same second as the acknowledged m1)');

    // An explicit read writes last_read_at a second back: a message landing in its second counts after a rollback.
    await readNoBody(alice, conv);
    assert.strictEqual(await unreadIn(alice, conv), 0);
    const { now } = await h.db.get('SELECT ov_now() AS now');
    const m3 = await send(carol, conv, 'right after the read');
    await pin([m3], now);
    assert.strictEqual(await unreadIn(alice, conv), 1, 'this release counts it');
    assert.ok(await oldReleaseUnread(alice, conv) >= 1, 'and so does the previous release');
});

t('acks are exact per reader: gaps, other readers, repeats, reverse order, parallel', async () => {
    await cast();
    // A page that skips an older message, and has not reached the newest, reads exactly what it names.
    const conv = await conversation(carol, [alice]);
    const [g1, g2, g3, g4] = [await send(carol, conv, 'gap one'), await send(carol, conv, 'gap two'), await send(carol, conv, 'gap three'), await send(carol, conv, 'gap four')];
    await ack(alice, conv, { message_ids: [g1, g3] });
    assert.strictEqual(await unreadIn(alice, conv), 2, 'the skipped middle message and the newest stay unread');
    await ack(alice, conv, { message_ids: [g3, g1] });
    assert.strictEqual(await unreadIn(alice, conv), 2, 'a repeat changes nothing');
    await ack(alice, conv, { message_ids: [g2] });
    assert.strictEqual(await unreadIn(alice, conv), 1, 'acking the gap reads it');
    await ack(alice, conv, { message_ids: [g4] });
    assert.strictEqual(await unreadIn(alice, conv), 0, 'and the newest completes it');

    // In a group, another reader's ack (which marks the message seen) reads nothing for alice.
    const group = await conversation(carol, [alice, bob]);
    const [a, b] = [await send(carol, group, 'group one'), await send(carol, group, 'group two')];
    await ack(bob, group, { message_ids: [a, b] });
    assert.strictEqual(await unreadIn(alice, group), 2, 'bob\'s receipt reads nothing for alice');
    await ack(alice, group, { message_ids: [a] });
    assert.strictEqual(await unreadIn(alice, group), 1, 'alice\'s own ack reads what it names');
    assert.strictEqual(await unreadIn(bob, group), 0);

    // Reverse order, then parallel disjoint acks: all read either way.
    const conv2 = await conversation(bob, [alice]);
    const p = [];
    for (let i = 0; i < 6; i++) p.push(await send(bob, conv2, `p${i}`));
    await ack(alice, conv2, { message_ids: [p[1]] });
    await ack(alice, conv2, { message_ids: [p[0]] });
    assert.strictEqual(await unreadIn(alice, conv2), 4, 'reverse order reads both');
    await Promise.all([ack(alice, conv2, { message_ids: [p[2], p[3]] }), ack(alice, conv2, { message_ids: [p[4]] }), ack(alice, conv2, { message_ids: [p[5]] })]);
    assert.strictEqual(await unreadIn(alice, conv2), 0, 'parallel disjoint acks leave nothing unread');

    // An explicit read keeps every earlier receipt, and a stale ack after it unreads nothing.
    const q = await send(bob, conv2, 'after');
    await ack(alice, conv2, { all: true });
    await ack(alice, conv2, { message_ids: [p[0]] });
    assert.strictEqual(await unreadIn(alice, conv2), 0);
    assert.ok(q > 0);
});

t('reading the newest page of a long conversation reads only that page, on Chat\'s page and in the dock', async () => {
    await cast();
    const bulk = async (conv, n) => { for (let i = 0; i < n; i++) await h.db.run('INSERT INTO dm_messages (conversation_id, sender_id, message, sender_subject_id) VALUES (?, ?, ?, ?)', [conv, carol.id, `bulk ${i}`, carol.subject_id]); };
    // Chat's page renders the newest 50 and acknowledges them.
    const conv = await conversation(carol, [alice]);
    await bulk(conv, 51);
    assert.strictEqual(await unreadIn(alice, conv), 51);
    const page = await h.http('GET', `/messages/${conv}`, { headers: { cookie: `ov_token=${alice.token}` } });
    assert.strictEqual(page.status, 200);
    assert.strictEqual(await unreadIn(alice, conv), 1, 'the oldest message above the page stays unread');

    // The paging Dock: each shown page names its own ids, and older unread rows keep the notice until shown.
    const dock = await conversation(carol, [bob]);
    await bulk(dock, 60);
    const got = await dmApi('GET', `/conversations/${dock}/messages?limit=50`, bob);
    const r = await ack(bob, dock, { message_ids: got.body.messages.map((m) => Number(m.id)) });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(await unreadIn(bob, dock), 10, 'the newest 50 leaves ten older messages unread');
    assert.strictEqual((await xread(bob, 'https://openvibe.blog')).body.unread, 10, 'the badge still says ten');
    assert.strictEqual(noticesCleared(bob, dock), 0, 'the notice stays until the older page is read');
    const first = Math.min(...got.body.messages.map(m => Number(m.id)));
    const older = await dmApi('GET', `/conversations/${dock}/messages?limit=50&before=${first}`, bob);
    assert.strictEqual(older.body.messages.length, 10);
    await ack(bob, dock, { message_ids: older.body.messages.map(m => Number(m.id)) });
    assert.strictEqual(await unreadIn(bob, dock), 0, 'the older page has now been named');
    assert.strictEqual((await xread(bob, 'https://openvibe.blog')).body.unread, 0, 'and the badge says so');
    assert.strictEqual(noticesCleared(bob, dock), 1, 'and the notice goes');

    // Still exact: an ack that does not reach the newest message reads only what it names.
    const [n1, n2] = [await send(carol, dock, 'newer one'), await send(carol, dock, 'newer two')];
    await ack(bob, dock, { message_ids: [n1] });
    assert.strictEqual(await unreadIn(bob, dock), 1, 'n2 was not shown: it stays unread');
    await ack(bob, dock, { message_ids: [n2] });
    assert.strictEqual(await unreadIn(bob, dock), 0);
});

t('reading the newest page never reads a message it did not show: one that committed late, after the page', async () => {
    await cast();
    // Carol's send takes its id first and commits after the next one, after the dock fetched its page and before its
    // ack. The dock's next poll starts above the newest id, so the dock never shows it: it must stay unread.
    const lateCommit = async (conv) => {
        const { id } = await h.db.get("SELECT nextval(pg_get_serial_sequence('dm_messages', 'id')) AS id");
        await send(carol, conv, 'committed first');
        const got = await dmApi('GET', `/conversations/${conv}/messages?limit=50`, bob);
        const shown = got.body.messages.map((m) => Number(m.id));
        await h.db.run('INSERT INTO dm_messages (id, conversation_id, sender_id, message, sender_subject_id) VALUES (?, ?, ?, ?, ?)', [Number(id), conv, carol.id, 'late commit', carol.subject_id]);
        assert.ok(!shown.includes(Number(id)), 'the page did not show it');
        assert.strictEqual((await ack(bob, conv, { message_ids: shown })).status, 200);
        const next = await dmApi('GET', `/conversations/${conv}/messages?limit=50&after=${Math.max(...shown)}`, bob);
        assert.strictEqual(next.body.messages.length, 0, 'and the next poll does not bring it');
        return Number(id);
    };
    const short = await conversation(carol, [bob]);
    for (let i = 0; i < 3; i++) await send(carol, short, `short ${i}`);
    const late = await lateCommit(short);
    assert.strictEqual(await unreadIn(bob, short), 1, 'the late message stays unread');
    assert.strictEqual(noticesCleared(bob, short), 0, 'and keeps its notice');
    await ack(bob, short, { message_ids: [late] });
    assert.strictEqual(await unreadIn(bob, short), 0, 'until it is shown');

    // A long run: the older rows and the late message remain unread until named.
    const long = await conversation(carol, [bob, alice]);
    for (let i = 0; i < 60; i++) await h.db.run('INSERT INTO dm_messages (conversation_id, sender_id, message, sender_subject_id) VALUES (?, ?, ?, ?)', [long, carol.id, `long ${i}`, carol.subject_id]);
    await lateCommit(long);
    assert.strictEqual(await unreadIn(bob, long), 12, 'the older rows and late message are unread');
    assert.strictEqual(await unreadIn(alice, long), 62, 'and nothing is read for another reader');

    // Shown messages deleted before the ack cannot affect the older unread rows.
    const gone = await conversation(carol, [alice]);
    for (let i = 0; i < 60; i++) await h.db.run('INSERT INTO dm_messages (conversation_id, sender_id, message, sender_subject_id) VALUES (?, ?, ?, ?)', [gone, carol.id, `gone ${i}`, carol.subject_id]);
    const page = (await dmApi('GET', `/conversations/${gone}/messages?limit=50`, alice)).body.messages.map((m) => Number(m.id)).sort((a, b) => b - a);
    for (const id of [page[0], page[20]]) assert.strictEqual((await dmApi('DELETE', `/conversations/${gone}/messages/${id}`, carol)).status, 200);
    await ack(alice, gone, { message_ids: page });
    assert.strictEqual(await unreadIn(alice, gone), 10, 'the older unread rows stay unread when shown rows are deleted');
});

t('sending reads nothing: a message committing late with a lower id stays unread, nothing read comes back', async () => {
    await cast();
    const conv = await conversation(carol, [alice]);
    // Carol's send takes its id first but commits after the next message, alice's ack and alice's reply
    // (overlapping transactions).
    const { id: lateId } = await h.db.get("SELECT nextval(pg_get_serial_sequence('dm_messages', 'id')) AS id");
    const first = await send(carol, conv, 'before');
    await ack(alice, conv, { message_ids: [first] });
    const mine = await send(alice, conv, 'my reply');
    assert.ok(mine > Number(lateId));
    await h.db.run('INSERT INTO dm_messages (id, conversation_id, sender_id, message, sender_subject_id) VALUES (?, ?, ?, ?, ?)', [Number(lateId), conv, carol.id, 'late commit', carol.subject_id]);
    assert.strictEqual(await unreadIn(alice, conv), 1, 'the late message is unread for alice');
    await ack(alice, conv, { message_ids: [Number(lateId)] });
    await send(alice, conv, 'another reply');
    assert.strictEqual(await unreadIn(alice, conv), 0, 'a later send revives nothing');
});

t('read shapes: explicit reads clear and clear the notice; polls and empty acks are harmless', async () => {
    await cast();
    const conv = await conversation(carol, [alice]);
    const m1 = await send(carol, conv, 'shape one');
    const m2 = await send(carol, conv, 'shape two');
    let r = await ack(alice, conv, {});
    assert.deepStrictEqual([r.status, r.body], [200, { ok: true }], 'the legacy response shape');
    r = await ack(alice, conv, { message_ids: [] });
    assert.deepStrictEqual([r.status, r.body], [200, { ok: true, accepted: [] }]);
    r = await ack(alice, conv, { last_id: m2 });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(await unreadIn(alice, conv), 2, 'an empty body, an empty ack and a last_id read nothing');
    assert.strictEqual(noticesCleared(alice, conv), 0, 'and clear no notice');

    // A partial ack keeps the notice of what is still unread; ids of another conversation, or one's own, cover nothing.
    r = await ack(alice, conv, { message_ids: [m1] });
    assert.deepStrictEqual(r.body, { ok: true, accepted: [m1] });
    assert.strictEqual(noticesCleared(alice, conv), 0, 'm2 is still unread: the notice stays');
    r = await ack(alice, conv, { message_ids: [m2] });
    assert.strictEqual(await unreadIn(alice, conv), 0);
    assert.strictEqual(noticesCleared(alice, conv), 1, 'the ack that covers the last unread message clears it');

    const other = await conversation(bob, [carol]);
    const foreign = await send(bob, other, 'not alice\'s');
    const own = await send(alice, conv, 'mine');
    for (const body of [{}, { message_ids: [] }, { message_ids: [foreign] }, { message_ids: [own] }]) await ack(alice, conv, body);
    assert.strictEqual(noticesCleared(alice, conv), 1, 'polls, empty acks, foreign or own ids clear nothing, even with nothing unread');
    assert.strictEqual(await unreadIn(carol, other), 1, 'and read nothing elsewhere');
    r = await ack(carol, conv, { message_ids: [foreign] });
    assert.strictEqual(await unreadIn(carol, other), 1, 'an ack in one conversation never reads another');

    // The explicit reads: no body at all (Live's messenger, the legacy REST call) and { all: true }.
    await send(carol, conv, 'shape three');
    r = await readNoBody(alice, conv);
    assert.deepStrictEqual([r.status, r.body], [200, { ok: true }]);
    assert.strictEqual(await unreadIn(alice, conv), 0, 'a read with no body reads everything');
    assert.strictEqual(noticesCleared(alice, conv), 2);
    await send(carol, conv, 'shape four');
    await ack(alice, conv, { all: true });
    assert.strictEqual(await unreadIn(alice, conv), 0);
    assert.strictEqual(noticesCleared(alice, conv), 3);

    // Not a participant: refused, nothing read, no notice.
    r = await ack(bob, conv, { all: true });
    assert.strictEqual(r.status, 403);
    assert.strictEqual(noticesCleared(bob, conv), 0);
});

t('the migration backfill keeps every read position the previous release had', async () => {
    await cast();
    const conv = await conversation(carol, [alice]);
    const m = [];
    for (let i = 0; i < 4; i++) m.push(await send(carol, conv, `backfill ${i}`));
    await pin([m[0], m[2]], '2026-12-20 10:00:00');
    await pin([m[1], m[3]], '2026-12-20 11:00:00');   // ids and seconds out of order, as late commits leave them
    await h.db.run("UPDATE dm_participants SET last_read_at = '2026-12-20 10:30:00' WHERE conversation_id = ? AND user_id = ?", [conv, alice.id]);
    // The database as the previous release left it: no baseline, no read rows. Then the migration's backfill (DML only).
    const pid = (await h.db.get('SELECT id FROM dm_participants WHERE conversation_id = ? AND user_id = ?', [conv, alice.id])).id;
    await h.db.run('DELETE FROM dm_message_reads WHERE participant_id = ?', [pid]);
    await h.db.run('UPDATE dm_participants SET last_read_message_id = 0 WHERE id = ?', [pid]);
    const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '0109_dm_message_reads.sql'), 'utf8');
    const backfill = sql.slice(sql.indexOf('UPDATE dm_participants p SET last_read_message_id'), sql.indexOf('CREATE OR REPLACE FUNCTION'));
    for (const statement of backfill.split(';').map((s) => s.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean)) await h.db.run(statement, []);
    assert.strictEqual(await oldReleaseUnread(alice, conv), 2);
    assert.strictEqual(await unreadIn(alice, conv), 2, 'the same two messages are unread after the backfill');
    await ack(alice, conv, { message_ids: [m[1], m[3]] });
    assert.strictEqual(await unreadIn(alice, conv), 0, 'and they are the 11:00 ones');
});

t.run(async () => { if (h && h.close) await h.close(); });
