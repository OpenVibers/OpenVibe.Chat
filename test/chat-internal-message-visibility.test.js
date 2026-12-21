'use strict';
/**
 * Internal message read visibility (GET /internal/chat/messages, chat.messages.read):
 * fresh reads never return moderation-filtered (is_filtered), expired (auto_delete_at <= now) or
 * deleted rows; hidden relay identities are dropped in SQL with relay-visibility.js's prefixes,
 * platform normalization and channel/owner/Global scopes (failing closed for relays on a policy
 * outage while keeping native chat). max_id is an opaque raw matching-id high-water boundary for
 * scoped filters, monotonic across hide/unhide, expiry, filtering, deletion and cold starts, so
 * Live's tail baseline and forward cursor survive visibility changes and fully masked pages. Every
 * page/tail read stays within a constant, small number of SQL calls, even behind 1,200+ hidden rows.
 */

const assert = require('assert');
const { validate } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('chat-internal-message-visibility');
let h, streamer, viewer, other, channelId, streamId, otherChannelId, otherStreamId;
let token;
const ids = {};
const T = '2026-01-01 12:00:00';
const MAX_READ_SQL = 8;

async function insert(name, {
    stream = streamId, channel = streamer.id, user = viewer.id, username = viewer.username,
    type = 'chat', platform = null, deleted = 0, filtered = 0, autoDelete = null, timestamp = T,
} = {}) {
    const r = await h.db.run(
        `INSERT INTO chat_messages (stream_id, channel_user_id, user_id, username, message, message_type, source_platform, is_deleted, is_filtered, auto_delete_at, timestamp)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [stream, channel, user, username, `line ${name}`, type, platform, deleted, filtered, autoDelete, timestamp]);
    ids[name] = Number(r.lastInsertRowid);
    return ids[name];
}

async function hideRule(channel, platform, external, action = 'hide') {
    await h.db.run(
        `INSERT INTO hidden_relay_users (channel_id, platform, external_username, action, reason, created_by, created_at)
         VALUES (?, ?, ?, ?, 'test', ?, ?)`,
        [channel, platform, external, action, streamer.id, T]);
}

async function read(path, status = 200) {
    const r = await h.http('GET', `/internal/chat${path}`, { token });
    assert.strictEqual(r.status, status, `${path}: ${r.text}`);
    if (status === 200) {
        const v = validate('chat.messages-page@1', r.body);
        assert.ok(v.valid, `chat.messages-page@1 invalid: ${JSON.stringify(v.errors)} (${JSON.stringify(r.body)})`);
    }
    return r.body;
}

/** Read with every database call counted; the route must stay under a fixed SQL-call bound. */
async function countedRead(path) {
    const calls = [];
    const original = { all: h.db.all, get: h.db.get, run: h.db.run };
    h.db.all = async (sql, params) => { calls.push(String(sql)); return original.all(sql, params); };
    h.db.get = async (sql, params) => { calls.push(String(sql)); return original.get(sql, params); };
    h.db.run = async (sql, params) => { calls.push(String(sql)); return original.run(sql, params); };
    try {
        const body = await read(path);
        return { body, calls };
    } finally {
        h.db.all = original.all;
        h.db.get = original.get;
        h.db.run = original.run;
    }
}

function assertBounded(result, label) {
    assert.ok(result.calls.length <= MAX_READ_SQL,
        `${label}: ${result.calls.length} SQL calls exceeds ${MAX_READ_SQL} (${result.calls.map((s) => s.slice(0, 80)).join(' | ')})`);
}

const sortedIds = (messages) => messages.map((m) => m.id).sort((a, b) => a - b);

t('boot', async () => {
    h = await boot();
    streamer = h.addUser('vis-streamer', { role: 'streamer' });
    viewer = h.addUser('vis-viewer');
    other = h.addUser('vis-other');
    channelId = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channelId);
    otherChannelId = h.addChannel(other.id);
    otherStreamId = h.addStream(other.id, otherChannelId);
    await h.ctx.sync();
    await h.ctx.ensureUsers([streamer.id, viewer.id, other.id]);
    h.ctx.stop();   // no background projection refresh during the manual syncs and SQL-count checks below
    token = h.serviceToken(['chat.messages.read']);

    await insert('v1');
    await insert('deleted', { deleted: 1 });
    await insert('v2');
    await insert('filtered', { filtered: 1 });
    await insert('expired_past', { autoDelete: '2000-01-01 00:00:00' });
    await insert('expired_future', { autoDelete: '2999-01-01 00:00:00' });
    await insert('null_filtered', { filtered: null });
    await insert('v3');
    // Newest row is a hidden relay identity: page omits it, and max_id is the opaque raw boundary.
    await hideRule(channelId, 'twitch', 'spammer');
    await insert('relay_hidden', { user: null, username: 'twitch:spammer', platform: 'twitch' });
    await insert('other_stream', { stream: otherStreamId, channel: otherChannelId, user: other.id, username: other.username });
});

t('messages omits deleted, expired, filtered and hidden relay rows and returns visible rows', async () => {
    const visibleNewest = [ids.v3, ids.null_filtered, ids.expired_future, ids.v2, ids.v1];
    const page = await read(`/messages?stream_id=${streamId}`);
    assert.deepStrictEqual(page.messages.map((m) => m.id), visibleNewest, 'only visible rows, newest first');
    assert.strictEqual(page.max_id, ids.relay_hidden, 'max_id is the scoped raw high-water boundary, even when newest row is hidden');
    assert.ok(!JSON.stringify(page.messages).includes('spammer'), 'hidden relay content/handle never leaves messages');
    assert.strictEqual(page.messages[0].message, 'line v3');
    assert.strictEqual(page.messages.find((m) => m.id === ids.expired_future).message, 'line expired_future', 'future auto_delete_at stays visible');

    assert.deepStrictEqual((await read(`/messages?channel_user_id=${streamer.id}`)).messages.map((m) => m.id), visibleNewest);
    assert.deepStrictEqual(await read(`/messages?stream_id=${streamId}&tail=1`), { ok: true, messages: [], max_id: ids.relay_hidden });
    assert.deepStrictEqual((await read(`/messages?stream_id=${streamId}&types=chat`)).messages.map((m) => m.id), visibleNewest);

    // Cursors page only over visible rows; the continuation remains the scoped raw boundary.
    assert.deepStrictEqual(
        (await read(`/messages?stream_id=${streamId}&after_id=${ids.v2}`)).messages.map((m) => m.id),
        [ids.expired_future, ids.null_filtered, ids.v3],
        'after_id skips hidden/deleted/filtered/expired rows between visible rows');
    assert.deepStrictEqual(
        (await read(`/messages?stream_id=${streamId}&before_id=${ids.v3}`)).messages.map((m) => m.id),
        [ids.null_filtered, ids.expired_future, ids.v2, ids.v1],
        'before_id pages backward over visible rows only');

    // Point reads of hidden rows return nothing and no max_id (a point lookup is not a continuation).
    for (const hidden of ['deleted', 'filtered', 'expired_past', 'relay_hidden']) {
        assert.deepStrictEqual(await read(`/messages?id=${ids[hidden]}`), { ok: true, messages: [], max_id: null }, `hidden row ${hidden}`);
    }
    const hiddenUsername = await read(`/messages?username=twitch%3Aspammer`);
    assert.deepStrictEqual(hiddenUsername.messages, [], 'hidden relay username filter is empty');
    assert.strictEqual(hiddenUsername.max_id, ids.relay_hidden, 'hidden relay username filter keeps its opaque scoped boundary');
    const pointVisible = await read(`/messages?id=${ids.v3}`);
    assert.deepStrictEqual(pointVisible.messages.map((m) => m.message), ['line v3']);
    assert.strictEqual(pointVisible.max_id, ids.v3);

    // Another stream's row remains visible and its own max_id is unaffected.
    const otherPage = await read(`/messages?stream_id=${otherStreamId}`);
    assert.deepStrictEqual(otherPage.messages.map((m) => m.id), [ids.other_stream]);
    assert.strictEqual(otherPage.max_id, ids.other_stream);
});

t('continuation survives cold starts, hide/unhide, expiry, filtering and fully masked histories', async () => {
    const contOwner = h.addUser('vis-cont-owner', { role: 'streamer' });
    const contChannel = h.addChannel(contOwner.id);
    const contStream = h.addStream(contOwner.id, contChannel);
    const maskedStream = h.addStream(contOwner.id, contChannel);
    await h.ctx.sync();
    await hideRule(contChannel, 'twitch', 'ghost');

    await insert('cont_v1', { stream: contStream, channel: contOwner.id });
    await insert('cont_hidden', {
        stream: contStream, channel: contOwner.id, user: null, username: '[Twitch] Ghost',
    });

    // Cold-start tail baseline reports a numeric raw boundary even when the newest row is hidden.
    const baseline = await read(`/messages?stream_id=${contStream}&tail=1&types=chat,donation`);
    assert.deepStrictEqual(baseline, { ok: true, messages: [], max_id: ids.cont_hidden });
    const hiddenPage = await read(`/messages?stream_id=${contStream}&types=chat,donation`);
    assert.deepStrictEqual(hiddenPage.messages.map((m) => m.id), [ids.cont_v1]);
    assert.strictEqual(hiddenPage.max_id, baseline.max_id);
    assert.ok(!JSON.stringify(hiddenPage.messages).includes('Ghost'));
    assert.deepStrictEqual(await read(`/messages?stream_id=${contStream}&types=chat,donation&after_id=${baseline.max_id}`),
        { ok: true, messages: [], max_id: baseline.max_id }, 'no visible row beyond the masked boundary');

    // Unhide: the row's id is <= the old boundary, so a forward cursor does not replay it; fresh
    // pages see it and max_id stays put (never moves backward).
    await h.db.run("DELETE FROM hidden_relay_users WHERE channel_id = ? AND platform = 'twitch' AND external_username = 'ghost'", [contChannel]);
    const unhidden = await read(`/messages?stream_id=${contStream}&types=chat,donation`);
    assert.deepStrictEqual(unhidden.messages.map((m) => m.id), [ids.cont_hidden, ids.cont_v1]);
    assert.strictEqual(unhidden.max_id, baseline.max_id);
    assert.deepStrictEqual(await read(`/messages?stream_id=${contStream}&types=chat,donation&after_id=${baseline.max_id}`),
        { ok: true, messages: [], max_id: baseline.max_id }, 'unhiding a row at/below the baseline boundary never replays old chat');
    assert.deepStrictEqual((await read(`/messages?stream_id=${contStream}&types=chat,donation&after_id=${ids.cont_v1}`)).messages.map((m) => m.id),
        [ids.cont_hidden], 'a row above an earlier cursor is delivered');

    // Hide again: boundary stays at the hidden row, messages drop it.
    await hideRule(contChannel, 'twitch', 'ghost');
    const rehidden = await read(`/messages?stream_id=${contStream}&types=chat,donation`);
    assert.deepStrictEqual(rehidden.messages.map((m) => m.id), [ids.cont_v1]);
    assert.strictEqual(rehidden.max_id, baseline.max_id);

    // Expiry cycle: a newer visible row becomes expired without moving max_id backward.
    await insert('cont_v2', { stream: contStream, channel: contOwner.id, autoDelete: '2999-01-01 00:00:00' });
    const beforeExpiry = await read(`/messages?stream_id=${contStream}&types=chat,donation`);
    assert.deepStrictEqual(beforeExpiry.messages.map((m) => m.id), [ids.cont_v2, ids.cont_v1]);
    assert.strictEqual(beforeExpiry.max_id, ids.cont_v2);
    await h.db.run(`UPDATE chat_messages SET auto_delete_at = '2000-01-01 00:00:00' WHERE id = ?`, [ids.cont_v2]);
    const expired = await read(`/messages?stream_id=${contStream}&types=chat,donation`);
    assert.deepStrictEqual(expired.messages.map((m) => m.id), [ids.cont_v1]);
    assert.strictEqual(expired.max_id, ids.cont_v2, 'expiry masks the row but keeps the boundary');
    assert.deepStrictEqual(await read(`/messages?stream_id=${contStream}&tail=1&types=chat,donation`),
        { ok: true, messages: [], max_id: ids.cont_v2 });

    // New visible chat advances the boundary and is delivered after the previous boundary.
    await insert('cont_v3', { stream: contStream, channel: contOwner.id });
    const advanced = await read(`/messages?stream_id=${contStream}&types=chat,donation&after_id=${ids.cont_v2}`);
    assert.deepStrictEqual(advanced.messages.map((m) => m.id), [ids.cont_v3]);
    assert.strictEqual(advanced.max_id, ids.cont_v3);
    assert.deepStrictEqual(await read(`/messages?stream_id=${contStream}&tail=1&types=chat,donation`),
        { ok: true, messages: [], max_id: ids.cont_v3 });

    // Soft delete and moderation filter cycles never rewind the boundary either.
    await h.db.run('UPDATE chat_messages SET is_deleted = 1 WHERE id = ?', [ids.cont_v3]);
    const deletedNewest = await read(`/messages?stream_id=${contStream}&types=chat,donation&after_id=${ids.cont_v2}`);
    assert.deepStrictEqual(deletedNewest, { ok: true, messages: [], max_id: ids.cont_v3 });
    await insert('cont_v4', { stream: contStream, channel: contOwner.id, filtered: 1 });
    const filteredNewest = await read(`/messages?stream_id=${contStream}&types=chat,donation`);
    assert.deepStrictEqual(filteredNewest.messages.map((m) => m.id), [ids.cont_v1]);
    assert.strictEqual(filteredNewest.max_id, ids.cont_v4);
    assert.deepStrictEqual(await read(`/messages?stream_id=${contStream}&types=chat,donation&after_id=${ids.cont_v3}`),
        { ok: true, messages: [], max_id: ids.cont_v4 }, 'filtered row above the cursor is not delivered');
    await h.db.run('UPDATE chat_messages SET is_filtered = 0 WHERE id = ?', [ids.cont_v4]);
    const unfiltered = await read(`/messages?stream_id=${contStream}&types=chat,donation`);
    assert.deepStrictEqual(unfiltered.messages.map((m) => m.id), [ids.cont_v4, ids.cont_v1]);
    assert.strictEqual(unfiltered.max_id, ids.cont_v4, 'unfiltering does not move the boundary backward');
    assert.deepStrictEqual(await read(`/messages?stream_id=${contStream}&types=chat,donation&after_id=${ids.cont_v4}`),
        { ok: true, messages: [], max_id: ids.cont_v4 }, 'unfiltering a row at the boundary does not replay old chat');

    // Fully masked history: deleted + filtered + expired + hidden relay rows, no visible rows.
    await insert('mask_deleted', { stream: maskedStream, channel: contOwner.id, deleted: 1 });
    await insert('mask_filtered', { stream: maskedStream, channel: contOwner.id, filtered: 1 });
    await insert('mask_expired', { stream: maskedStream, channel: contOwner.id, autoDelete: '2000-01-01 00:00:00' });
    await insert('mask_relay', {
        stream: maskedStream, channel: contOwner.id, user: null, username: 'twitch:ghost', platform: 'twitch',
    });
    const maskedTail = await read(`/messages?stream_id=${maskedStream}&tail=1&types=chat,donation`);
    assert.deepStrictEqual(maskedTail, { ok: true, messages: [], max_id: ids.mask_relay });
    const maskedPage = await read(`/messages?stream_id=${maskedStream}&types=chat,donation`);
    assert.deepStrictEqual(maskedPage, { ok: true, messages: [], max_id: ids.mask_relay });
    const maskedForward = await read(`/messages?stream_id=${maskedStream}&types=chat,donation&after_id=${ids.mask_expired}`);
    assert.deepStrictEqual(maskedForward, { ok: true, messages: [], max_id: ids.mask_relay },
        'a fully masked forward page still returns a numeric continuation');

    // Unhiding a fully masked history row at/below its baseline does not replay it; a new row above does.
    await h.db.run("DELETE FROM hidden_relay_users WHERE channel_id = ? AND platform = 'twitch' AND external_username = 'ghost'", [contChannel]);
    assert.deepStrictEqual(await read(`/messages?stream_id=${maskedStream}&types=chat,donation&after_id=${maskedTail.max_id}`),
        { ok: true, messages: [], max_id: maskedTail.max_id }, 'no replay after unhiding an at-boundary masked row');
    const maskedNowVisible = await read(`/messages?stream_id=${maskedStream}&types=chat,donation`);
    assert.deepStrictEqual(maskedNowVisible.messages.map((m) => m.id), [ids.mask_relay]);
    assert.strictEqual(maskedNowVisible.max_id, maskedTail.max_id);
    await insert('mask_new', { stream: maskedStream, channel: contOwner.id });
    const maskedAdvanced = await read(`/messages?stream_id=${maskedStream}&types=chat,donation&after_id=${maskedTail.max_id}`);
    assert.deepStrictEqual(maskedAdvanced.messages.map((m) => m.id), [ids.mask_new]);
    assert.strictEqual(maskedAdvanced.max_id, ids.mask_new);

    // A newer row of another type does not move a typed boundary.
    await insert('cont_system', { stream: contStream, channel: contOwner.id, type: 'system' });
    assert.deepStrictEqual(await read(`/messages?stream_id=${contStream}&tail=1&types=chat,donation`),
        { ok: true, messages: [], max_id: ids.cont_v4 }, 'max_id is scoped by the types filter');
    assert.deepStrictEqual(await read(`/messages?stream_id=${contStream}&tail=1`),
        { ok: true, messages: [], max_id: ids.cont_system });

    // Scoped boundaries do not leak across streams.
    assert.strictEqual((await read(`/messages?stream_id=${contStream}&tail=1&types=chat,donation`)).max_id, ids.cont_v4,
        'another stream\'s newer rows do not move this stream\'s boundary');
    assert.strictEqual((await read(`/messages?stream_id=${maskedStream}&tail=1&types=chat,donation`)).max_id, ids.mask_new);
});

t('relay masking in SQL matches prefixes, platform aliases, owner fallback and fail-closed scopes', async () => {
    const relayOwner = h.addUser('vis-relay-owner', { role: 'streamer' });
    const orphanOwner = h.addUser('vis-orphan-owner');
    const relayChannel = h.addChannel(relayOwner.id);
    const relayStream = h.addStream(relayOwner.id, relayChannel);
    const fallbackStream = h.addStream(relayOwner.id, relayChannel);
    const orphanStream = h.addStream(orphanOwner.id, relayChannel);
    // No stream channel: one falls back to the owner's channel (known scope), the other has no channel row (unknown scope).
    h.live.streams.get(fallbackStream).channel_id = null;
    h.live.streams.get(orphanStream).channel_id = null;
    await h.ctx.sync();

    await hideRule(relayChannel, ' Twitch ', ' GHOST ');
    await hideRule(relayChannel, 'kick', 'RUDE');
    await hideRule(null, 'youtube', 'globalban');
    await hideRule(relayChannel, 'youtube', 'AliasFan');
    await hideRule(otherChannelId, 'twitch', 'Keep');

    const row = (name, username, platform = null, stream = relayStream, channel = relayOwner.id, user = null) =>
        insert(name, { stream, channel, user, username, platform });

    await insert('relay_native', { stream: relayStream, channel: relayOwner.id });
    await row('relay_bracket_ghost', '[Twitch] Ghost');
    await row('relay_colon_rude', 'kick:rude');
    await row('relay_global_ban', '[YouTube] GlobalBan');
    await row('relay_alias_yt', 'aliasfan', 'yt');
    await row('relay_source_mismatch', '[Twitch] Ghost', 'kick');
    await row('relay_keep', '[Twitch] Keep', 'twitch');
    await row('relay_unknown_prefix', '[Unknown] Tagged');
    await row('relay_colon_tail', 'twitch:');
    await row('relay_hidden_last', 'twitch:ghost', 'twitch');
    // Truly Global (no stream or channel): scoped channel rules do not hide it; site rules still do.
    await insert('relay_global_visible', {
        stream: null, channel: null, user: null, username: 'twitch:globalvisible', platform: 'twitch',
    });
    await insert('relay_global_ban_other', {
        stream: null, channel: null, user: null, username: '[YouTube] GlobalBan', platform: 'youtube',
    });

    // Owner-channel fallback hides the channel's rule; unknown policy hides relays even without a matching rule.
    await insert('fallback_native', { stream: fallbackStream, channel: relayOwner.id });
    await row('fallback_hidden', 'twitch:ghost', 'twitch', fallbackStream, relayOwner.id);
    await insert('orphan_native', { stream: orphanStream, channel: orphanOwner.id });
    await row('orphan_relay', 'twitch:nobody', 'twitch', orphanStream, orphanOwner.id);

    const expectedRelay = ['relay_native', 'relay_source_mismatch', 'relay_keep', 'relay_unknown_prefix', 'relay_colon_tail']
        .map((k) => ids[k]).sort((a, b) => a - b);
    const relayPage = await read(`/messages?stream_id=${relayStream}&limit=100`);
    assert.deepStrictEqual(sortedIds(relayPage.messages), expectedRelay, 'hidden relays masked, visible relays and native chat kept');
    assert.strictEqual(relayPage.max_id, ids.relay_hidden_last, 'hidden newest relay sets the opaque boundary');
    const relayJson = JSON.stringify(relayPage.messages);
    for (const hidden of ['relay_bracket_ghost', 'relay_colon_rude', 'relay_global_ban', 'relay_alias_yt', 'relay_hidden_last']) {
        assert.ok(!relayJson.includes(`line ${hidden}`), `hidden relay row ${hidden} never leaks`);
        assert.ok(!relayPage.messages.some((m) => m.id === ids[hidden]), `hidden relay id ${hidden} never leaks`);
    }
    assert.ok(!relayJson.includes('kick:rude') && !relayJson.includes('GlobalBan') && !relayJson.includes('aliasfan'),
        'hidden relay handles never leak in messages');
    const fallbackPage = await read(`/messages?stream_id=${fallbackStream}&limit=100`);
    assert.deepStrictEqual(fallbackPage.messages.map((m) => m.id), [ids.fallback_native],
        'owner fallback scope applies channel rules');
    assert.strictEqual(fallbackPage.max_id, ids.fallback_hidden);
    const orphanPage = await read(`/messages?stream_id=${orphanStream}&limit=100`);
    assert.deepStrictEqual(orphanPage.messages.map((m) => m.id), [ids.orphan_native],
        'unknown relay policy fails closed but keeps native chat');
    assert.strictEqual(orphanPage.max_id, ids.orphan_relay);
    const globalVisible = await read('/messages?username=twitch%3Aglobalvisible');
    assert.deepStrictEqual(globalVisible.messages.map((m) => m.id), [ids.relay_global_visible],
        'a truly Global relay line is not hidden by scoped channel rules');
    assert.deepStrictEqual(await read(`/messages?id=${ids.relay_global_ban_other}`),
        { ok: true, messages: [], max_id: null }, 'a Global relay line matching a site rule is hidden');
});

t('a hidden_relay_users outage fails closed for relays and keeps native chat', async () => {
    const relayOwner = h.addUser('vis-outage-owner', { role: 'streamer' });
    const relayChannel = h.addChannel(relayOwner.id);
    const relayStream = h.addStream(relayOwner.id, relayChannel);
    await h.ctx.sync();
    await hideRule(relayChannel, 'twitch', 'ghost');
    await insert('outage_native', { stream: relayStream, channel: relayOwner.id });
    await insert('outage_relay_visible', {
        stream: relayStream, channel: relayOwner.id, user: null, username: 'twitch:visible', platform: 'twitch',
    });
    await insert('outage_relay_hidden', {
        stream: relayStream, channel: relayOwner.id, user: null, username: '[Twitch] Ghost', platform: 'twitch',
    });
    const originalAll = h.db.all;
    let policyErrors = 0;
    h.db.all = async (sql, params) => {
        if (/hidden_relay_users/i.test(String(sql))) { policyErrors++; throw new Error('policy db down'); }
        return originalAll(sql, params);
    };
    try {
        const page = await read(`/messages?stream_id=${relayStream}&limit=100`);
        assert.deepStrictEqual(page.messages.map((m) => m.id), [ids.outage_native],
            'relay policy outage suppresses every relay identity and keeps native lines');
        assert.strictEqual(page.max_id, ids.outage_relay_hidden, 'opaque raw boundary still answers during a policy outage');
        assert.deepStrictEqual(await read(`/messages?id=${ids.outage_relay_visible}`),
            { ok: true, messages: [], max_id: null }, 'a relay point read fails closed during a policy outage');
        const nativePoint = await read(`/messages?id=${ids.outage_native}`);
        assert.deepStrictEqual(nativePoint.messages.map((m) => m.message), ['line outage_native']);
        assert.strictEqual(nativePoint.max_id, ids.outage_native);
        assert.ok(policyErrors >= 3, 'the hidden_relay_users query failed and the fail-closed path answered');
    } finally {
        h.db.all = originalAll;
    }
    const back = await read(`/messages?stream_id=${relayStream}&limit=100`);
    assert.deepStrictEqual(back.messages.map((m) => m.id), [ids.outage_relay_visible, ids.outage_native],
        'once the policy table answers again, visible relay rows return');
    assert.strictEqual(back.max_id, ids.outage_relay_hidden);
});

t('masked-history and sparse forward pages stay within constant SQL reads and fill LIMIT', async () => {
    const bulkOwner = h.addUser('vis-bulk-owner', { role: 'streamer' });
    const bulkChannel = h.addChannel(bulkOwner.id);
    const bulkStream = h.addStream(bulkOwner.id, bulkChannel);
    await h.ctx.sync();
    await hideRule(bulkChannel, 'twitch', 'bulkfan');

    const bulkHidden = (count) => h.db.run(
        `INSERT INTO chat_messages (stream_id, channel_user_id, user_id, username, message, message_type, source_platform, is_deleted, is_filtered, timestamp)
         SELECT ?, ?, NULL, 'twitch:bulkfan', 'hidden bulk ' || g, 'chat', 'twitch', 0, 0, ?
         FROM generate_series(1, ?) AS g`,
        [bulkStream, bulkOwner.id, T, count]);

    // One stream with visible A, 1,200 hidden relay rows, and a visible B that starts filtered:
    // raw max is B; visible LIMIT pages must jump the hidden run without a loop or stall. Unfiltering
    // B tests sparse forward pages; filtering A and B afterwards makes the whole 1,200-row history
    // fully masked, where tail/page/forward still answer with the numeric continuation.
    await insert('bulk_a', { stream: bulkStream, channel: bulkOwner.id });
    await bulkHidden(1200);
    await insert('bulk_b', { stream: bulkStream, channel: bulkOwner.id, filtered: 1 });

    let r = await countedRead(`/messages?stream_id=${bulkStream}&tail=1&types=chat,donation`);
    assert.deepStrictEqual(r.body, { ok: true, messages: [], max_id: ids.bulk_b },
        'tail scans no hidden rows: one aggregate read returns the raw high-water boundary');
    assertBounded(r, '1,200 hidden tail');

    r = await countedRead(`/messages?stream_id=${bulkStream}&types=chat,donation&limit=100`);
    assert.deepStrictEqual(r.body.messages.map((m) => m.id), [ids.bulk_a],
        'newest page skips the 1,200 hidden rows and the filtered row and fills with visible rows');
    assert.strictEqual(r.body.max_id, ids.bulk_b);
    assert.ok(!JSON.stringify(r.body.messages).includes('bulkfan'));
    assertBounded(r, '1,200 hidden page');

    r = await countedRead(`/messages?stream_id=${bulkStream}&types=chat,donation&limit=1`);
    assert.deepStrictEqual(r.body.messages.map((m) => m.id), [ids.bulk_a],
        'one-row newest page finds the visible row behind 1,200 hidden rows');
    assert.strictEqual(r.body.max_id, ids.bulk_b);
    assertBounded(r, '1,200 hidden one-row page');

    await h.db.run('UPDATE chat_messages SET is_filtered = 0 WHERE id = ?', [ids.bulk_b]);
    r = await countedRead(`/messages?stream_id=${bulkStream}&types=chat,donation&limit=100`);
    assert.deepStrictEqual(r.body.messages.map((m) => m.id), [ids.bulk_b, ids.bulk_a],
        'a newest-first page returns every visible row before the old hidden rows instead of stopping at SQL LIMIT');
    assert.strictEqual(r.body.max_id, ids.bulk_b);
    assertBounded(r, 'mixed hidden/visible page');

    r = await countedRead(`/messages?stream_id=${bulkStream}&types=chat,donation&after_id=${ids.bulk_a}&limit=1`);
    assert.deepStrictEqual(r.body.messages.map((m) => m.id), [ids.bulk_b],
        'one-row forward page skips 1,200 hidden rows instead of stalling empty');
    assert.strictEqual(r.body.max_id, ids.bulk_b);
    assertBounded(r, '1,200 hidden sparse forward page');

    r = await countedRead(`/messages?stream_id=${bulkStream}&types=chat,donation&after_id=${ids.bulk_a}&limit=100`);
    assert.deepStrictEqual(r.body.messages.map((m) => m.id), [ids.bulk_b],
        'full forward page reaches the visible row after the hidden run');
    assertBounded(r, '1,200 hidden forward page');

    r = await countedRead(`/messages?stream_id=${bulkStream}&types=chat,donation&before_id=${ids.bulk_b}&limit=1`);
    assert.deepStrictEqual(r.body.messages.map((m) => m.id), [ids.bulk_a],
        'backward page skips the hidden run between visible rows');
    assertBounded(r, '1,200 hidden backward page');

    await h.db.run('UPDATE chat_messages SET is_filtered = 1 WHERE id = ANY(?::bigint[])', [[ids.bulk_a, ids.bulk_b]]);
    r = await countedRead(`/messages?stream_id=${bulkStream}&tail=1&types=chat,donation`);
    assert.deepStrictEqual(r.body, { ok: true, messages: [], max_id: ids.bulk_b },
        'fully masked tail returns a numeric continuation');
    assertBounded(r, 'fully masked 1,200 hidden tail');

    r = await countedRead(`/messages?stream_id=${bulkStream}&types=chat,donation&limit=100`);
    assert.deepStrictEqual(r.body, { ok: true, messages: [], max_id: ids.bulk_b },
        'fully masked page returns empty messages with the numeric continuation');
    assertBounded(r, 'fully masked 1,200 hidden page');

    r = await countedRead(`/messages?stream_id=${bulkStream}&types=chat,donation&after_id=${ids.bulk_a}&limit=1`);
    assert.deepStrictEqual(r.body, { ok: true, messages: [], max_id: ids.bulk_b },
        'fully masked forward page returns the numeric continuation too');
    assertBounded(r, 'fully masked 1,200 hidden forward page');
});

t('a failed database read answers 503 and the next fresh read returns current visible rows', async () => {
    const originalAll = h.db.all;
    const originalError = console.error;
    console.error = () => {};
    try {
        h.db.all = async () => { throw new Error('db down'); };
        const r = await h.http('GET', `/internal/chat/messages?stream_id=${streamId}`, { token });
        assert.strictEqual(r.status, 503, r.text);
        assert.deepStrictEqual(r.body, { ok: false, error: 'Chat read unavailable' });
    } finally {
        h.db.all = originalAll;
        console.error = originalError;
    }
    const after = await read(`/messages?stream_id=${streamId}`);
    assert.deepStrictEqual(after.messages.map((m) => m.id), [ids.v3, ids.null_filtered, ids.expired_future, ids.v2, ids.v1]);
    assert.strictEqual(after.max_id, ids.relay_hidden);
});

t.run(async () => { if (h) await h.close(); });
