'use strict';
/**
 * A declined archive removal request may be asked again with another reason (server/archive/removal.js, migration 0131):
 * one open request per message, each reason at most once per message, the declined request and its evidence unchanged,
 * and never a new request once the message was removed. Before 0102's one-row-per-message index is dropped (the release
 * before this one still inserts with ON CONFLICT (ref)), a second reason is answered "already reviewed" and nothing fails.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('archive-removal-reopen');
let h, db, removal;
let ip = 10;
const form = async (ref, reason, note = '') => {
    // Each post comes from its own address: the form allows 10 a minute per address.
    const r = await fetch(`${h.base}/logs/m/${ref}/request-removal`, {
        method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': `192.0.2.${ip++}` },
        body: new URLSearchParams({ reason, note }).toString(),
    });
    return { status: r.status, loc: r.headers.get('location') || '' };
};
const decide = async (key, id, decision) => {
    const r = await h.http('POST', '/internal/chat/moderation', {
        token: h.serviceToken(['chat.moderation.write']),
        body: { key, action: 'archive-removal-decide', id, decision, decided_by: 'mod1' },
    });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
};
const rows = (ref) => db.all('SELECT id, reason, note, status, decided_by FROM archive_removal_requests WHERE ref = ? ORDER BY id', [ref]);
const openOf = async (ref) => (await rows(ref)).filter((r) => r.status === 'open');

t('boot', async () => {
    h = await boot({ env: { CHAT_ARCHIVE_PAGES: '1' } });
    db = require('../server/db/database');
    removal = require('../server/archive/removal').createRemovalRequests({ database: db });
    const line = (id, text) => db.run(`INSERT INTO chat_messages (id, username, anon_id, message, message_type, is_global, timestamp)
        VALUES (?, 'reopenguest', 'anon-reopen', ?, 'chat', 1, ?)`, [id, text, `2026-10-26T11:0${id % 10}:00.000Z`]);
    await line(9301, 'reopen orchid one');
    await line(9302, 'reopen orchid two');
    await line(9303, 'reopen orchid three');
});

t('while the old index stands, another reason is answered "already reviewed" and nothing new is stored', async () => {
    assert.strictEqual((await form('c9301', 'mine', 'first')).loc, '/logs/m/c9301?removal=requested#request-removal');
    await decide('reopen-old-1', Number((await openOf('c9301'))[0].id), 'decline');
    const again = await form('c9301', 'private', 'my address is in it');
    assert.strictEqual(again.status, 303);
    assert.strictEqual(again.loc, '/logs/m/c9301?removal=reviewed#request-removal');
    assert.deepStrictEqual((await rows('c9301')).map((r) => [r.reason, r.status]), [['mine', 'declined']]);
});

t('the contract migration (dropping idx_archive_removal_ref) lets a new reason in', async () => {
    // What the later contract migration does; this release must already work against that schema.
    await db.run('DROP INDEX idx_archive_removal_ref');
    const again = await form('c9301', 'private', 'my address is in it');
    assert.strictEqual(again.loc, '/logs/m/c9301?removal=requested#request-removal', 'a new reason is queued');
    const all = await rows('c9301');
    assert.deepStrictEqual(all.map((r) => [r.reason, r.note, r.status]),
        [['mine', 'first', 'declined'], ['private', 'my address is in it', 'open']], 'the decline and its evidence stay unchanged');
    assert.strictEqual(all[0].decided_by, 'mod1');
    const queue = await h.http('GET', '/internal/chat/moderation/archive-removal-requests', { token: h.serviceToken(['chat.moderation.queue.read']) });
    assert.ok(queue.body.requests.some((r) => r.ref === 'c9301' && r.reason === 'private' && r.status === 'open'), 'the moderator sees it in the open queue');
});

t('one open request per message: another reason while one is open joins the open one', async () => {
    const open = (await openOf('c9301'))[0];
    const out = await removal.request({ ref: 'c9301', reason: 'illegal', note: 'later' });
    assert.deepStrictEqual([out.ok, out.duplicate, out.status, out.id], [true, true, 'open', Number(open.id)]);
    assert.strictEqual((await form('c9301', 'about_me')).loc, '/logs/m/c9301?removal=requested#request-removal');
    assert.strictEqual((await rows('c9301')).length, 2);
});

t('a reason already declined for the message is not asked again', async () => {
    await decide('reopen-2', Number((await openOf('c9301'))[0].id), 'decline');
    for (const reason of ['mine', 'private']) {
        assert.strictEqual((await form('c9301', reason, 'once more')).loc, '/logs/m/c9301?removal=reviewed#request-removal', reason);
    }
    const out = await removal.request({ ref: 'C009301', reason: 'private' });
    assert.deepStrictEqual([out.duplicate, out.status, out.ref], [true, 'declined', 'c9301'], 'a spelling of the ref is the same message');
    assert.strictEqual((await rows('c9301')).length, 2);
    assert.strictEqual((await openOf('c9301')).length, 0);
});

t('two new reasons sent at once store one open request', async () => {
    assert.strictEqual((await form('c9302', 'mine')).status, 303);
    await decide('reopen-3', Number((await openOf('c9302'))[0].id), 'decline');
    const outs = await Promise.all([
        removal.request({ ref: 'c9302', reason: 'private' }),
        removal.request({ ref: 'c9302', reason: 'illegal' }),
        removal.request({ ref: 'c9302', reason: 'about_me' }),
    ]);
    assert.ok(outs.every((o) => o.ok), JSON.stringify(outs));
    const open = await openOf('c9302');
    assert.strictEqual(open.length, 1, 'only one open request');
    assert.ok(outs.every((o) => o.id === Number(open[0].id)), 'every sender is answered with the open request');
    // The same reason twice at once: one row.
    assert.strictEqual((await form('c9303', 'about_me')).status, 303);
    await decide('reopen-4', Number((await openOf('c9303'))[0].id), 'decline');
    await Promise.all([removal.request({ ref: 'c9303', reason: 'mine' }), removal.request({ ref: 'c9303', reason: 'mine' })]);
    assert.deepStrictEqual((await rows('c9303')).map((r) => [r.reason, r.status]), [['about_me', 'declined'], ['mine', 'open']]);
});

t('once a reopened request removes the message, no further request is stored', async () => {
    await decide('reopen-5', Number((await openOf('c9302'))[0].id), 'remove');
    assert.strictEqual((await form('c9302', 'about_me')).status, 404, 'the removed message has no form');
    // Even if the message read as present (a page opened before the removal), the insert refuses a removed message.
    const stale = require('../server/archive/removal').createRemovalRequests({
        database: db, archive: { message: async () => ({ message: { ref: 'c9302' } }) },
    });
    for (const reason of ['mine', 'private', 'illegal', 'about_me']) {
        const out = await stale.request({ ref: 'c9302', reason });
        assert.ok(out.ok && out.duplicate, reason);
    }
    assert.strictEqual((await openOf('c9302')).length, 0, 'no open request for a removed message');
    assert.strictEqual((await rows('c9302')).filter((r) => r.status === 'removed').length, 1);
});

t.run(async () => { if (h && h.close) await h.close(); });
