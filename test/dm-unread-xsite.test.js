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

    r = await dmApi('POST', `/conversations/${conv}/read`, bob, {});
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

t.run(async () => { if (h && h.close) await h.close(); });
