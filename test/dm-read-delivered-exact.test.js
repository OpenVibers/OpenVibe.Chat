'use strict';
/**
 * A delivery acknowledgement reads exactly the messages it names (server/chat/dm.js readDelivered): never the
 * messages above the newest page. The real function on the real database (the harness's PGlite, migrations
 * applied), read back through the real unread query; no stand-in database, no SQL text matched.
 *
 * It is safe only because the Dock every site serves pages older messages (Shared #1455, first in v4.592.0) and
 * acknowledges each older page as it is shown; before that release the Dock showed only the newest 50, and a longer
 * unread run never cleared there. So Chat's own Shared pin must carry that paging.
 *
 *   node test/dm-read-delivered-exact.test.js
 */
const assert = require('assert');
const { ids: contractIds } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');
const pkg = require('../package.json');

const t = suite('dm read delivered exact');
let h, dm;
const people = [];

/** The first Shared release whose Dock loads the page above the newest 50 and reads it once shown. */
const DOCK_PAGING = [4, 592, 0];

t('Chat pins a Shared whose Dock pages older messages', async () => {
    const spec = String((pkg.dependencies || {})['openvibe-shared'] || '');
    const m = /\/v(\d+)\.(\d+)\.(\d+)\.tar\.gz$/.exec(spec);
    assert.ok(m, `openvibe-shared is pinned to a release tag: ${spec}`);
    const pinned = m.slice(1, 4).map(Number);
    const cmp = pinned.map((v, i) => v - DOCK_PAGING[i]).find((d) => d !== 0) || 0;
    assert.ok(cmp >= 0, `openvibe-shared v${pinned.join('.')} predates the paging Dock (v${DOCK_PAGING.join('.')}): older unread messages would never clear there`);
});

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    dm = require('../server/chat/dm');
    for (let i = 0; i < 12; i++) {
        const u = h.addUser(`exact${i}`, { subject: contractIds.newId('user') });
        await h.ctx.upsertUser(h.live.users.get(u.id));
        h.netModules.subjects.add(u.subject_id);
        people.push(u);
    }
});

/** A conversation between a fresh sender and reader, with n messages from the sender; returns their ids, oldest first. */
async function thread(n) {
    const [from, to] = people.splice(0, 2);
    const conv = await dm.createConversation(from.id, [from.id, to.id]);
    const sent = [];
    for (let i = 0; i < n; i++) {
        const r = await h.db.run('INSERT INTO dm_messages (conversation_id, sender_id, message, sender_subject_id) VALUES (?, ?, ?, ?)', [conv, from.id, `m ${i}`, from.subject_id]);
        sent.push(Number(r.lastInsertRowid));
    }
    return { conv, from, to, sent };
}
const readRows = async (conv, u) => (await h.db.all(
    `SELECT r.message_id AS id FROM dm_message_reads r JOIN dm_participants p ON p.id = r.participant_id
     WHERE p.conversation_id = ? AND p.user_id = ? ORDER BY r.message_id`, [conv, u.id])).map((r) => Number(r.id));
const seenRows = async (conv) => (await h.db.all(
    'SELECT id FROM dm_messages WHERE conversation_id = ? AND seen_at IS NOT NULL ORDER BY id', [conv])).map((r) => Number(r.id));
const plain = (v) => JSON.parse(JSON.stringify(v));

t('the newest 50 of 60 read only those 50; the ten above stay unread until their page is named', async () => {
    const { conv, from, to, sent } = await thread(60);
    const newest = sent.slice(10), older = sent.slice(0, 10);
    assert.deepStrictEqual(plain(await dm.readDelivered(conv, to.id, newest)), { accepted: newest, covered: 50 });
    assert.strictEqual(await dm.unreadInConversation(conv, to.id), 10, 'the ten above the page stay unread');
    assert.deepStrictEqual(await readRows(conv, to), newest, 'a read row for each named message, none other');
    assert.deepStrictEqual(await seenRows(conv), newest, 'only the shown messages are seen');
    assert.strictEqual(await dm.unreadInConversation(conv, from.id), 0, 'the sender has nothing unread of their own');

    assert.deepStrictEqual(plain(await dm.readDelivered(conv, to.id, newest)), { accepted: newest, covered: 50 }, 'a retry names the same page');
    assert.strictEqual(await dm.unreadInConversation(conv, to.id), 10);

    assert.deepStrictEqual(plain(await dm.readDelivered(conv, to.id, [])), { accepted: [], covered: 0 }, 'an empty ack names nothing');
    assert.strictEqual(await dm.unreadInConversation(conv, to.id), 10);

    assert.deepStrictEqual(plain(await dm.readDelivered(conv, to.id, older)), { accepted: older, covered: 10 }, 'the older page, once shown');
    assert.strictEqual(await dm.unreadInConversation(conv, to.id), 0);
    assert.deepStrictEqual(await seenRows(conv), sent);
});

t('a sparse, repeated list reads what it names; the sender\'s own ack reads nothing', async () => {
    const { conv, from, to, sent } = await thread(60);
    const [a, b] = [sent[59], sent[57]];
    assert.deepStrictEqual(plain(await dm.readDelivered(conv, to.id, [a, b, b])), { accepted: [a, b], covered: 2 });
    assert.deepStrictEqual(await readRows(conv, to), [b, a].sort((x, y) => x - y));
    assert.strictEqual(await dm.unreadInConversation(conv, to.id), 58);
    assert.deepStrictEqual(plain(await dm.readDelivered(conv, from.id, sent.slice(10))), { accepted: sent.slice(10), covered: 0 }, 'a sender acking their own messages covers none');
    assert.deepStrictEqual(await readRows(conv, from), []);
});

t('at 49, 50 and 51 messages one newest page leaves exactly what it did not show; an explicit read-all reads the rest', async () => {
    for (const total of [49, 50, 51]) {
        const { conv, to, sent } = await thread(total);
        const page = sent.slice(-50);
        assert.deepStrictEqual(plain(await dm.markRead(conv, to.id, page)), page);
        assert.strictEqual(await dm.unreadInConversation(conv, to.id), Math.max(0, total - 50), `${total}: unread above the page`);
        assert.deepStrictEqual(plain(await dm.markRead(conv, to.id)), [], 'an explicit read-all');
        assert.strictEqual(await dm.unreadInConversation(conv, to.id), 0, `${total}: nothing unread after read-all`);
        assert.deepStrictEqual(await seenRows(conv), page, 'read-all marks nothing seen');
    }
});

t.run();
