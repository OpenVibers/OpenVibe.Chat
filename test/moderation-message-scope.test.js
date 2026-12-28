'use strict';
const assert = require('node:assert/strict');
const { boot, suite } = require('./helpers');

const t = suite('moderation-message-scope');
let h, author, creator, channel, stream;
const moderator = () => h.serviceToken(['chat.moderation.write']);
const reader = () => h.serviceToken(['chat.messages.read']);
const request = (path, token, method = 'GET', body) => h.http(method, '/internal/chat/' + path, { token, body });
const scope = (id, token = moderator()) => request('moderation/message-scope?id=' + id, token);
const page = async (query) => {
    const r = await request('messages?' + query, reader());
    assert.equal(r.status, 200, r.text);
    return r.body;
};
const hiddenPoint = { ok: true, messages: [], max_id: null };
async function seed({ user = author.id, username = author.username, owner = creator.id, session = stream,
    filtered = 0, expiry = null, platform = null, deleted = 0, message = 'synthetic ordinary fixture' } = {}) {
    const r = await h.db.run('INSERT INTO chat_messages (user_id, username, channel_user_id, stream_id, message, is_filtered, auto_delete_at, source_platform, is_deleted) VALUES (?,?,?,?,?,?,?,?,?)',
        [user, username, owner, session, message, filtered, expiry, platform, deleted]);
    return Number(r.lastInsertRowid);
}
async function expectedScope(id, expected) {
    const r = await scope(id);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.headers.get('cache-control'), 'private, no-store');
    assert.match(r.headers.get('vary'), /Authorization/i);
    assert.deepEqual(r.body, { ok: true, scope: expected });
}

t('boot and dedicated service capability', async () => {
    h = await boot();
    creator = h.addUser('scope_creator', { role: 'streamer' });
    author = h.addUser('scope_author');
    channel = h.addChannel(creator.id);
    stream = h.addStream(creator.id, channel);
    await h.ctx.sync();
    await h.ctx.ensureUsers([creator.id, author.id]);
    assert.equal((await scope(1, null)).status, 401);
    assert.equal((await scope(1, reader())).status, 403, 'ordinary history scope does not grant moderation scope');
    assert.equal((await scope(1, h.serviceToken(['chat.moderation.write'], { sub: 'svc:network' }))).status, 403);
    assert.equal((await request('moderation/message-scope', moderator())).status, 400);
    assert.equal((await scope(0)).status, 400);
    await expectedScope(9007199254740000, null);
});

t('REST send and editor store the actual filter decision without changing the raw cursor', async () => {
    const send = (message) => h.http('POST', '/api/chat/send', { token: author.token, body: { message } });
    const edit = (id, message) => h.http('PATCH', '/api/chat/messages/' + id, { token: author.token, body: { message } });
    const wordFilter = require('../server/chat/word-filter');
    const oldWords = wordFilter.unsafeWords, oldPatterns = wordFilter.unsafePatterns;
    // A short fixture term leaves a scrubbed line but is not the 10-repeat spam case.
    wordFilter.unsafeWords = new Set([...oldWords, 'maskme']);
    wordFilter.unsafePatterns = [...oldPatterns, /\bmaskme\b/gi];
    try {
        const cleanResponse = await send('clean before the filter');
        assert.equal(cleanResponse.status, 200, cleanResponse.text);
        const maskedResponse = await send('one maskme line');
        assert.equal(maskedResponse.status, 200, maskedResponse.text);
        const rs = await h.db.all('SELECT id, message, is_filtered FROM chat_messages WHERE user_id=? ORDER BY id', [author.id]);
        const clean = Number(rs[0].id), masked = Number(rs[1].id);
        assert.deepEqual(rs.map((r) => [r.message, Number(r.is_filtered)]), [['clean before the filter', 0], ['one ****** line', 1]]);
        const q = 'user_id=' + author.id;
        const ordinary = await page(q);
        assert.deepEqual(ordinary.messages.map((m) => m.id), [clean]);
        assert.equal(ordinary.max_id, masked);
        assert.deepEqual(await page(q + '&tail=1'), { ok: true, messages: [], max_id: masked });
        assert.deepEqual(await page(q + '&after_id=' + clean), { ok: true, messages: [], max_id: masked });
        assert.deepEqual((await page(q + '&before_id=' + masked)).messages.map((m) => m.id), [clean]);
        assert.deepEqual(await page('id=' + masked), hiddenPoint);
        await expectedScope(masked, { id: masked, stream_id: null, channel_user_id: null });

        const changed = await edit(clean, 'another maskme line');
        assert.equal(changed.status, 200, changed.text);
        assert.equal(Number((await h.db.get('SELECT is_filtered FROM chat_messages WHERE id=?', [clean])).is_filtered), 1);
        assert.deepEqual(await page(q), { ok: true, messages: [], max_id: masked });
        assert.deepEqual(await page('id=' + clean), hiddenPoint);
        const repaired = await edit(clean, 'now it is clean');
        assert.equal(repaired.status, 200, repaired.text);
        assert.equal(Number((await h.db.get('SELECT is_filtered FROM chat_messages WHERE id=?', [clean])).is_filtered), 0);
        assert.equal((await page('id=' + clean)).messages[0].message, 'now it is clean');
        assert.equal((await page(q + '&tail=1')).max_id, masked);
    } finally {
        wordFilter.unsafeWords = oldWords;
        wordFilter.unsafePatterns = oldPatterns;
    }
});

t('scope handles filtered, expired, relayed, clean and deleted rows; real delete and audit keep data in Chat', async () => {
    const filtered = await seed({ filtered: 1, message: 'filtered stream fixture' });
    const expired = await seed({ session: null, expiry: new Date(Date.now() - 5000).toISOString() });
    const hidden = await seed({ user: null, username: '[twitch] scopesample', platform: 'twitch' });
    const clean = await seed();
    const deleted = await seed({ deleted: 1 });
    await h.db.run('INSERT INTO hidden_relay_users (channel_id,platform,external_username) VALUES (?, ?, ?)',
        [channel, 'twitch', 'scopesample']);
    for (const id of [filtered, expired, hidden, deleted]) assert.deepEqual(await page('id=' + id), hiddenPoint);
    assert.equal((await page('id=' + clean)).messages[0].id, clean);
    for (const id of [filtered, hidden, clean]) await expectedScope(id, { id, stream_id: stream, channel_user_id: creator.id });
    await expectedScope(expired, { id: expired, stream_id: null, channel_user_id: creator.id });
    await expectedScope(deleted, null);

    for (const id of [filtered, expired, hidden]) {
        const drop = await request('moderation', moderator(), 'POST', {
            key: 'scope-fixture:delete:' + id, action: 'delete-message', id, deleted_by: creator.id,
        });
        assert.equal(drop.status, 200, drop.text);
        assert.deepEqual(drop.body.ids, [id]);
        await expectedScope(id, null);
    }
    const log = await request('moderation', moderator(), 'POST', {
        key: 'scope-fixture:log:' + filtered, action: 'log', action_type: 'message_delete', actor_user_id: creator.id,
        scope_type: 'stream', scope_id: stream, details: { message_id: filtered },
    });
    assert.equal(log.status, 200, log.text);
    assert.equal(Number((await h.db.get('SELECT target_user_id FROM moderation_actions WHERE id=?', [log.body.id])).target_user_id), author.id);
});

t('trusted ingress preserves the same filter flag without changing the scoped page boundary', async () => {
    const token = h.serviceToken(['chat.message.send']);
    const send = (k, filtered) => request('messages', token, 'POST', {
        key: 'scope-fixture:ingress:' + k, stream_id: stream, channel_user_id: creator.id,
        user_id: author.id, username: author.username, message: 'ordinary ingress fixture ' + k,
        frame: { filtered },
    });
    const clean = await send('clean', false);
    const filtered = await send('filtered', true);
    assert.equal(clean.status, 200, clean.text);
    assert.equal(filtered.status, 200, filtered.text);
    const rows = await h.db.all("SELECT id, is_filtered FROM chat_messages WHERE message LIKE 'ordinary ingress fixture %' ORDER BY id");
    assert.deepEqual(rows.map((r) => Number(r.is_filtered)), [0, 1]);
    const last = Number(rows[1].id);
    assert.deepEqual(await page('id=' + last), hiddenPoint);
    assert.equal((await page('stream_id=' + stream + '&tail=1')).max_id, last);
    await expectedScope(last, { id: last, stream_id: stream, channel_user_id: creator.id });
});

t('close', async () => h.close());
t.run();
