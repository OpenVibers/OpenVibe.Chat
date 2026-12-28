'use strict';
/**
 * Internal message read visibility (GET /internal/chat/messages, chat.messages.read):
 * fresh reads never return moderation-filtered (is_filtered), expired (auto_delete_at <= now) or
 * deleted rows; hidden relay identities are dropped in SQL with relay-visibility.js's Unicode
 * folding, prefixes, platform normalization and channel/owner/Global scopes (failing closed for
 * relays on a policy outage while keeping native chat), with rules looked up only for the row's
 * scope. max_id is an opaque raw matching-id high-water boundary for scoped filters, monotonic
 * across hide/unhide, expiry, filtering, deletion and cold starts, so Live's tail baseline and
 * forward cursor survive visibility changes and fully masked pages. Watermark, visibility, rules
 * and page rows share one snapshot statement; every page/tail/point read stays within a constant,
 * small number of SQL calls and bound parameters, even behind 1,200+ hidden rows and many rules.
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

/** Read while recording every SQL statement and its bound parameters. */
async function tracedRead(path) {
    const calls = [];
    const original = { all: h.db.all, get: h.db.get, run: h.db.run };
    const wrap = (name) => async (sql, params) => {
        calls.push({ method: name, sql: String(sql), params: params == null ? [] : Array.isArray(params) ? params : [params] });
        return original[name](sql, params);
    };
    h.db.all = wrap('all'); h.db.get = wrap('get'); h.db.run = wrap('run');
    try {
        const body = await read(path);
        return { body, calls };
    } finally {
        h.db.all = original.all; h.db.get = original.get; h.db.run = original.run;
    }
}

/**
 * Run a read while a mutation commits just before or just after the first SQL statement the request
 * issues. Against separate statements (the old watermark/rules/page reads) an after-first mutation
 * splits those reads across snapshots; against one combined statement the whole answer is either
 * the before or the after state.
 */
async function interleavedRead(path, mutate, { phase = 'after' } = {}) {
    const original = { all: h.db.all, get: h.db.get, run: h.db.run };
    let applied = false;
    const calls = [];
    const wrap = (name) => async (sql, params) => {
        if (!applied && phase === 'before') {
            applied = true;
            calls.push({ method: name, sql: String(sql), params });
            await mutate(String(sql), params);
        }
        const res = await original[name](sql, params);
        if (!applied) {
            applied = true;
            calls.push({ method: name, sql: String(sql), params });
            await mutate(String(sql), params);
        }
        return res;
    };
    h.db.all = wrap('all'); h.db.get = wrap('get'); h.db.run = wrap('run');
    let body;
    try { body = await read(path); }
    finally { h.db.all = original.all; h.db.get = original.get; h.db.run = original.run; }
    return { body, calls, applied };
}

function snapshotIds(body) {
    return { ids: body.messages.map((m) => m.id), max_id: body.max_id };
}

function assertCoherentSnapshot(actual, before, after, label) {
    const snap = snapshotIds(actual);
    const ok = [before, after].some((expected) =>
        expected.max_id === snap.max_id && JSON.stringify(expected.ids) === JSON.stringify(snap.ids));
    assert.ok(ok, `${label}: ${JSON.stringify(snap)} must be one consistent snapshot, before ${JSON.stringify(before)} or after ${JSON.stringify(after)}`);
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

t('relay masking folds Unicode handles like relay-visibility.js for YouTube display names', async () => {
    const owner = h.addUser('vis-unicode-owner', { role: 'streamer' });
    const channel = h.addChannel(owner.id);
    const stream = h.addStream(owner.id, channel);
    await h.ctx.sync();

    // Rules and rows vary case/script on both sides: accented Latin, Cyrillic, Greek with final
    // sigma, Turkish dotted/dotless I, German sharp S, and platform aliases/prefixes.
    await hideRule(channel, ' YouTube ', ' \u00c9LODIE ');
    await hideRule(channel, 'yt', '\u00dcMIT');
    await hideRule(channel, 'youtube', '\u041f\u0420\u0418\u0412\u0415\u0422');
    await hideRule(channel, 'youtube', '\u039f\u0394\u039f\u03a3');
    await hideRule(channel, 'youtube', '\u0130STANBUL');
    await hideRule(channel, 'youtube', '\u0131');
    await hideRule(channel, 'youtube', '\u1e9e');

    const hiddenRows = [
        ['uni_e_upper', '\u00c9LODIE', 'youtube'],
        ['uni_e_mixed', '\u00c9lodie', 'yt'],
        ['uni_e_bracket', '[YouTube] \u00c9LODIE', null],
        ['uni_e_colon', 'YT:\u00e9lodie', null],
        ['uni_umit_lower', '\u00fcmit', 'youtube'],
        ['uni_umit_bracket', '[YT] \u00dcMIT', null],
        ['uni_cyr_lower', '\u043f\u0440\u0438\u0432\u0435\u0442', 'youtube'],
        ['uni_cyr_title', '[YouTube] \u041f\u0440\u0438\u0432\u0435\u0442', null],
        ['uni_greek_upper', '\u039f\u0394\u039f\u03a3', 'youtube'],
        ['uni_greek_final_lower', '\u03bf\u03b4\u03bf\u03c2', 'youtube'],
        ['uni_turkish_upper', '\u0130STANBUL', 'youtube'],
        ['uni_turkish_dotted_lower', 'i\u0307stanbul', 'youtube'],
        ['uni_dotless', '\u0131', 'youtube'],
        ['uni_sharp_cap', '\u1e9e', 'youtube'],
        ['uni_sharp_lower', '\u00df', 'youtube'],
    ];
    const visibleRows = [
        ['uni_native', '\u00c9LODIE', null, viewer.id],
        ['uni_e_other_accent', '\u00c9LODI\u00c9', 'youtube'],
        ['uni_e_ascii', 'Elodie', 'youtube'],
        ['uni_umit_dotted_upper', '\u00dcM\u0130T', 'youtube'],
        ['uni_cyr_yo', '\u041f\u0440\u0438\u0432\u0451\u0442', 'youtube'],
        ['uni_greek_normal_sigma', '\u03bf\u03b4\u03bf\u03c3', 'youtube'],
        ['uni_turkish_ascii_i', 'istanbul', 'youtube'],
        ['uni_dotless_ascii_I', 'I', 'youtube'],
        ['uni_source_mismatch', '[YouTube] \u00c9LODIE', 'kick'],
        ['uni_unknown_tag', '[Unknown] \u00c9LODIE', 'youtube'],
        ['uni_ss_ascii', 'SS', 'youtube'],
    ];
    const meta = [];
    for (const [name, username, platform] of hiddenRows) {
        await insert(name, { stream, channel: owner.id, user: null, username, platform });
        meta.push({ id: ids[name], username, source_platform: platform });
    }
    for (const [name, username, platform, user] of visibleRows) {
        await insert(name, { stream, channel: owner.id, user: user == null ? null : user, username, platform });
        meta.push({ id: ids[name], username, source_platform: platform });
    }

    const page = await read(`/messages?stream_id=${stream}&limit=100`);
    const expectedVisible = visibleRows.map(([name]) => ids[name]).sort((a, b) => a - b);
    assert.deepStrictEqual(sortedIds(page.messages), expectedVisible,
        'Unicode relay identities hidden by folded rules; distinct handles and native chat stay visible');
    assert.strictEqual(page.max_id, Math.max(...meta.map((r) => r.id)), 'watermark stays the raw scoped boundary');
    const pageJson = JSON.stringify(page.messages);
    assert.ok(!pageJson.includes('uni_e_upper') && !pageJson.includes('uni_cyr_lower') && !pageJson.includes('uni_turkish_upper'),
        'hidden Unicode relay content never leaves messages');
    assert.deepStrictEqual(await read(`/messages?id=${ids.uni_e_upper}`), { ok: true, messages: [], max_id: null },
        'a hidden Unicode relay point read is invisible');
    assert.deepStrictEqual((await read(`/messages?id=${ids.uni_e_other_accent}`)).messages.map((m) => m.id), [ids.uni_e_other_accent],
        'a distinct accented YouTube handle remains point-readable');

    const relayVisibility = require('../server/chat/relay-visibility');
    const rows = meta.map((r) => ({
        id: r.id, stream_id: stream, channel_user_id: owner.id,
        username: r.username, source_platform: r.source_platform,
    }));
    const filtered = await relayVisibility.filter(rows, { scoped: true, stream: { channel_id: channel } });
    assert.deepStrictEqual(sortedIds(page.messages), sortedIds(filtered),
        'SQL masking matches relay-visibility.filter for Unicode handles, prefixes and aliases');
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

t('messages reads one consistent snapshot under concurrent insert, hide/unhide, expiry and fully masked pages', async () => {
    const owner = h.addUser('vis-race-owner', { role: 'streamer' });
    const channel = h.addChannel(owner.id);
    const streams = {};
    for (const name of ['firstAfter', 'firstBefore', 'hideAfter', 'hideBefore', 'unhideAfter', 'unhideBefore', 'expireAfter', 'expireBefore', 'maskedAfter']) {
        streams[name] = h.addStream(owner.id, channel, { title: name });
    }
    await h.ctx.sync();

    // First insert race: a new ordinary row committed while the read is in flight. If the answer
    // includes the row, max_id must be numeric and >= its id (Live #1654 discards max_id:null).
    const firstAfterPath = `/messages?stream_id=${streams.firstAfter}&types=chat,donation`;
    let insertedAfter = null;
    const firstAfter = await interleavedRead(firstAfterPath, async () => {
        insertedAfter = await insert('race_first_after', { stream: streams.firstAfter, channel: owner.id });
    }, { phase: 'after' });
    assert.ok(firstAfter.applied);
    assertCoherentSnapshot(firstAfter.body,
        { ids: [], max_id: null },
        { ids: [insertedAfter], max_id: insertedAfter },
        'first insert concurrent with the read');
    if (firstAfter.body.messages.some((m) => m.id === insertedAfter)) {
        assert.ok(Number.isSafeInteger(firstAfter.body.max_id) && firstAfter.body.max_id >= insertedAfter,
            `Live #1654 requires numeric max_id >= the inserted id, got ${JSON.stringify(firstAfter.body)}`);
    }
    assert.deepStrictEqual(snapshotIds(await read(firstAfterPath)), { ids: [insertedAfter], max_id: insertedAfter },
        'the next fresh read sees the first inserted row with its numeric boundary');

    const firstBeforePath = `/messages?stream_id=${streams.firstBefore}&types=chat,donation`;
    let insertedBefore = null;
    const firstBefore = await interleavedRead(firstBeforePath, async () => {
        insertedBefore = await insert('race_first_before', { stream: streams.firstBefore, channel: owner.id });
    }, { phase: 'before' });
    assertCoherentSnapshot(firstBefore.body,
        { ids: [], max_id: null },
        { ids: [insertedBefore], max_id: insertedBefore },
        'first insert committed before the read statement');
    assert.ok(firstBefore.body.messages.some((m) => m.id === insertedBefore) && firstBefore.body.max_id === insertedBefore,
        'a first insert committed before the statement is returned with a numeric max_id');

    // Hide race: hide rule and a new visible line commit while the read is in flight.
    const hideTarget = await insert('race_hide_target', {
        stream: streams.hideAfter, channel: owner.id, user: null, username: 'twitch:hide-target', platform: 'twitch',
    });
    let hideNew = null;
    const hideAfter = await interleavedRead(`/messages?stream_id=${streams.hideAfter}`, async () => {
        await hideRule(channel, 'twitch', 'hide-target');
        hideNew = await insert('race_hide_new', { stream: streams.hideAfter, channel: owner.id });
    }, { phase: 'after' });
    assertCoherentSnapshot(hideAfter.body,
        { ids: [hideTarget], max_id: hideTarget },
        { ids: [hideNew], max_id: hideNew },
        'hide applied concurrently with the read');

    const hideBeforeTarget = await insert('race_hide_before_target', {
        stream: streams.hideBefore, channel: owner.id, user: null, username: 'twitch:hide-before-target', platform: 'twitch',
    });
    let hideBeforeNew = null;
    const hideBefore = await interleavedRead(`/messages?stream_id=${streams.hideBefore}`, async () => {
        await hideRule(channel, 'twitch', 'hide-before-target');
        hideBeforeNew = await insert('race_hide_before_new', { stream: streams.hideBefore, channel: owner.id });
    }, { phase: 'before' });
    assert.deepStrictEqual(snapshotIds(hideBefore.body), { ids: [hideBeforeNew], max_id: hideBeforeNew },
        'hide committed before the read snapshot masks the row and advances max_id/page consistently');
    assert.ok(!hideBefore.body.messages.some((m) => m.id === hideBeforeTarget), 'the newly hidden target is never returned');

    // Unhide race: removing the rule and inserting a visible line while the read is in flight.
    await hideRule(channel, 'twitch', 'unhide-ghost');
    const unhideKeep = await insert('race_unhide_keep', { stream: streams.unhideAfter, channel: owner.id });
    const unhideHidden = await insert('race_unhide_hidden', {
        stream: streams.unhideAfter, channel: owner.id, user: null, username: 'twitch:unhide-ghost', platform: 'twitch',
    });
    let unhideNew = null;
    const unhideAfter = await interleavedRead(`/messages?stream_id=${streams.unhideAfter}`, async () => {
        await h.db.run("DELETE FROM hidden_relay_users WHERE channel_id = ? AND platform = 'twitch' AND external_username = 'unhide-ghost'", [channel]);
        unhideNew = await insert('race_unhide_new', { stream: streams.unhideAfter, channel: owner.id });
    }, { phase: 'after' });
    assertCoherentSnapshot(unhideAfter.body,
        { ids: [unhideKeep], max_id: unhideHidden },
        { ids: [unhideNew, unhideHidden, unhideKeep], max_id: unhideNew },
        'unhide applied concurrently with the read');

    await hideRule(channel, 'twitch', 'unhide-before-ghost');
    const unhideBeforeKeep = await insert('race_unhide_before_keep', { stream: streams.unhideBefore, channel: owner.id });
    const unhideBeforeHidden = await insert('race_unhide_before_hidden', {
        stream: streams.unhideBefore, channel: owner.id, user: null, username: 'twitch:unhide-before-ghost', platform: 'twitch',
    });
    let unhideBeforeNew = null;
    const unhideBefore = await interleavedRead(`/messages?stream_id=${streams.unhideBefore}`, async () => {
        await h.db.run("DELETE FROM hidden_relay_users WHERE channel_id = ? AND platform = 'twitch' AND external_username = 'unhide-before-ghost'", [channel]);
        unhideBeforeNew = await insert('race_unhide_before_new', { stream: streams.unhideBefore, channel: owner.id });
    }, { phase: 'before' });
    assert.deepStrictEqual(snapshotIds(unhideBefore.body),
        { ids: [unhideBeforeNew, unhideBeforeHidden, unhideBeforeKeep], max_id: unhideBeforeNew },
        'unhide committed before the read snapshot reveals the row with consistent max_id/page');

    // Expiry race: a visible row expires and a new visible line commits alongside the read.
    const expireTarget = await insert('race_expire_target', {
        stream: streams.expireAfter, channel: owner.id, autoDelete: '2999-01-01 00:00:00',
    });
    let expireNew = null;
    const expireAfter = await interleavedRead(`/messages?stream_id=${streams.expireAfter}`, async () => {
        await h.db.run("UPDATE chat_messages SET auto_delete_at = '2000-01-01 00:00:00' WHERE id = ?", [expireTarget]);
        expireNew = await insert('race_expire_new', { stream: streams.expireAfter, channel: owner.id });
    }, { phase: 'after' });
    assertCoherentSnapshot(expireAfter.body,
        { ids: [expireTarget], max_id: expireTarget },
        { ids: [expireNew], max_id: expireNew },
        'expiry applied concurrently with the read');

    const expireBeforeTarget = await insert('race_expire_before_target', {
        stream: streams.expireBefore, channel: owner.id, autoDelete: '2999-01-01 00:00:00',
    });
    let expireBeforeNew = null;
    const expireBefore = await interleavedRead(`/messages?stream_id=${streams.expireBefore}`, async () => {
        await h.db.run("UPDATE chat_messages SET auto_delete_at = '2000-01-01 00:00:00' WHERE id = ?", [expireBeforeTarget]);
        expireBeforeNew = await insert('race_expire_before_new', { stream: streams.expireBefore, channel: owner.id });
    }, { phase: 'before' });
    assert.deepStrictEqual(snapshotIds(expireBefore.body), { ids: [expireBeforeNew], max_id: expireBeforeNew },
        'expiry committed before the read snapshot excludes the row from the same snapshot as max_id');

    // Fully masked stream: deleted + filtered + expired + hidden relay rows only.
    await hideRule(channel, 'twitch', 'mask-ghost');
    await insert('race_mask_deleted', { stream: streams.maskedAfter, channel: owner.id, deleted: 1 });
    await insert('race_mask_filtered', { stream: streams.maskedAfter, channel: owner.id, filtered: 1 });
    await insert('race_mask_expired', { stream: streams.maskedAfter, channel: owner.id, autoDelete: '2000-01-01 00:00:00' });
    await insert('race_mask_hidden', {
        stream: streams.maskedAfter, channel: owner.id, user: null, username: 'twitch:mask-ghost', platform: 'twitch',
    });
    const rawMax = ids.race_mask_hidden;
    const maskedPath = `/messages?stream_id=${streams.maskedAfter}&types=chat,donation`;
    for (const [label, query] of [
        ['tail', '&tail=1'],
        ['first newest page', '&limit=2'],
        ['middle backward page', `&before_id=${rawMax}&limit=2`],
        ['middle forward page', `&after_id=${ids.race_mask_deleted}&limit=2`],
        ['final forward page', `&after_id=${rawMax}&limit=2`],
        ['final backward page', `&before_id=${ids.race_mask_deleted}&limit=2`],
    ]) {
        assert.deepStrictEqual(await read(`${maskedPath}${query}`), { ok: true, messages: [], max_id: rawMax },
            `fully masked ${label} keeps a consistent numeric continuation`);
    }
    let maskedNew = null;
    const maskedRace = await interleavedRead(maskedPath, async () => {
        maskedNew = await insert('race_mask_new', { stream: streams.maskedAfter, channel: owner.id });
    }, { phase: 'after' });
    assertCoherentSnapshot(maskedRace.body,
        { ids: [], max_id: rawMax },
        { ids: [maskedNew], max_id: maskedNew },
        'fully masked first page concurrent with a new visible insert');
    assert.deepStrictEqual(snapshotIds(await read(maskedPath)), { ids: [maskedNew], max_id: maskedNew });
});

t('relay rule lookup is scoped and bounded per read, ignoring unrelated-channel rules', async () => {
    const owner = h.addUser('vis-scoped-owner', { role: 'streamer' });
    const noiseOwnerA = h.addUser('vis-noise-owner-a', { role: 'streamer' });
    const noiseOwnerB = h.addUser('vis-noise-owner-b', { role: 'streamer' });
    const channel = h.addChannel(owner.id);
    const stream = h.addStream(owner.id, channel);
    const noiseChannelA = h.addChannel(noiseOwnerA.id);
    const noiseChannelB = h.addChannel(noiseOwnerB.id);
    const noiseStream = h.addStream(noiseOwnerA.id, noiseChannelA);
    await h.ctx.sync();

    // Many rules in unrelated channels, carrying sentinel handles that must never be loaded or
    // bound into another channel's read parameters.
    await h.db.run(
        `INSERT INTO hidden_relay_users (channel_id, platform, external_username, action, reason, created_by, created_at)
         SELECT CASE WHEN g % 2 = 0 THEN ?::bigint ELSE ?::bigint END, 'twitch', 'unrelated-rule-' || g, 'hide', 'noise', ?::bigint, ?::text
         FROM generate_series(1, ?::int) AS g`,
        [noiseChannelA, noiseChannelB, owner.id, T, 120]);
    await hideRule(noiseChannelA, 'youtube', 'otheronly');
    await hideRule(channel, 'youtube', 'scopedfan');
    await hideRule(null, 'youtube', 'globalsite');

    await insert('scoped_native', { stream, channel: owner.id });
    await insert('scoped_visible_relay', {
        stream, channel: owner.id, user: null, username: 'youtube:visiblefan', platform: 'youtube',
    });
    await insert('scoped_other_channel_visible', {
        stream, channel: owner.id, user: null, username: 'youtube:otheronly', platform: 'youtube',
    });
    await insert('scoped_channel_hidden', {
        stream, channel: owner.id, user: null, username: 'youtube:scopedfan', platform: 'youtube',
    });
    await insert('scoped_global_hidden', {
        stream, channel: owner.id, user: null, username: '[YouTube] GlobalSite', platform: null,
    });
    await insert('scoped_hidden_last', {
        stream, channel: owner.id, user: null, username: 'YouTube:ScopedFan', platform: null,
    });
    await insert('noise_native', { stream: noiseStream, channel: noiseOwnerA.id, user: noiseOwnerA.id, username: noiseOwnerA.username });
    await insert('noise_relay_hidden', {
        stream: noiseStream, channel: noiseOwnerA.id, user: null, username: 'youtube:otheronly', platform: 'youtube',
    });

    const scopeRawMax = Math.max(ids.scoped_native, ids.scoped_visible_relay, ids.scoped_other_channel_visible,
        ids.scoped_channel_hidden, ids.scoped_global_hidden, ids.scoped_hidden_last);
    const expectedScoped = [ids.scoped_native, ids.scoped_visible_relay, ids.scoped_other_channel_visible].sort((a, b) => a - b);

    const messageCalls = (result) => result.calls.filter((c) => /chat_messages|hidden_relay_users/i.test(c.sql));
    const pageTrace = await tracedRead(`/messages?stream_id=${stream}&limit=100`);
    const pageCalls = messageCalls(pageTrace);
    assert.ok(pageTrace.calls.length <= MAX_READ_SQL);
    assert.deepStrictEqual(sortedIds(pageTrace.body.messages), expectedScoped,
        'scoped and Global rules mask; an unrelated-channel rule for the same handle does not hide this channel');
    assert.strictEqual(pageTrace.body.max_id, scopeRawMax, 'the raw scoped boundary is unaffected by unrelated rules');
    const pageParams = JSON.stringify(pageCalls.flatMap((c) => c.params));
    assert.ok(!pageParams.includes('unrelated-rule-') && !pageParams.includes('otheronly') && !pageParams.includes('scopedfan'),
        `rule handles are never bound as read parameters: ${pageParams.slice(0, 160)}`);
    assert.ok(pageCalls.every((c) => c.params.length <= 8), 'read parameters stay small and bounded');
    assert.ok(!pageCalls.some((c) => /hidden_relay_users[\s\S]*SELECT[\s\S]*FROM\s+hidden_relay_users/i.test(c.sql)),
        'no unscoped hidden_relay_users load query is issued');
    assert.ok(pageCalls.some((c) => /MAX\(id\)[\s\S]*hidden_relay_users/i.test(c.sql)),
        'watermark and rule lookup are evaluated in one statement snapshot');
    assert.ok(pageCalls.some((c) => /hidden_relay_users/i.test(c.sql) && /h\.channel_id\s+IS\s+NULL/i.test(c.sql)),
        'rules are correlated in SQL to Global and the row\'s channel scope');
    const scopedJson = JSON.stringify(pageTrace.body.messages);
    assert.ok(!scopedJson.includes('unrelated-rule-') && !scopedJson.includes('line scoped_channel_hidden')
        && !scopedJson.includes('line scoped_global_hidden') && !scopedJson.includes('line scoped_hidden_last'),
        'unrelated rules and hidden relay rows never leak into messages');

    const pointVisible = await tracedRead(`/messages?id=${ids.scoped_other_channel_visible}`);
    assert.ok(pointVisible.calls.length <= MAX_READ_SQL);
    assert.deepStrictEqual(pointVisible.body.messages.map((m) => m.id), [ids.scoped_other_channel_visible]);
    assert.strictEqual(pointVisible.body.max_id, ids.scoped_other_channel_visible);
    assert.ok(!JSON.stringify(messageCalls(pointVisible).flatMap((c) => c.params)).includes('unrelated-rule-'));
    assert.ok(messageCalls(pointVisible).every((c) => c.params.length <= 8));

    const pointHidden = await tracedRead(`/messages?id=${ids.scoped_global_hidden}`);
    assert.ok(pointHidden.calls.length <= MAX_READ_SQL);
    assert.deepStrictEqual(pointHidden.body, { ok: true, messages: [], max_id: null });
    assert.ok(!JSON.stringify(messageCalls(pointHidden).flatMap((c) => c.params)).includes('unrelated-rule-'));

    const tailTrace = await tracedRead(`/messages?stream_id=${stream}&tail=1`);
    assert.ok(tailTrace.calls.length <= MAX_READ_SQL);
    assert.deepStrictEqual(tailTrace.body, { ok: true, messages: [], max_id: scopeRawMax });
    assert.ok(!JSON.stringify(messageCalls(tailTrace).flatMap((c) => c.params)).includes('unrelated-rule-'));

    const noisePage = await read(`/messages?stream_id=${noiseStream}&limit=100`);
    assert.deepStrictEqual(noisePage.messages.map((m) => m.id), [ids.noise_native],
        'the unrelated channel\'s own rule still hides its own relay row, isolated from other streams');
    assert.strictEqual(noisePage.max_id, ids.noise_relay_hidden);

    // 1,200 masked rows in the target channel still page within the constant SQL-call/parameter bound.
    const beforeBulkMax = Number((await h.db.get('SELECT MAX(id) AS id FROM chat_messages')).id);
    await h.db.run(
        `INSERT INTO chat_messages (stream_id, channel_user_id, user_id, username, message, message_type, source_platform, is_deleted, is_filtered, timestamp)
         SELECT ?, ?, NULL, 'youtube:scopedfan', 'scoped bulk ' || g, 'chat', 'youtube', 0, 0, ?
         FROM generate_series(1, 1200) AS g`,
        [stream, owner.id, T]);
    const bulkRawMax = Number((await h.db.get('SELECT MAX(id) AS id FROM chat_messages WHERE stream_id = ?', [stream])).id);
    assert.strictEqual(bulkRawMax, beforeBulkMax + 1200);
    let bulkTrace = await tracedRead(`/messages?stream_id=${stream}&limit=100`);
    assert.deepStrictEqual(sortedIds(bulkTrace.body.messages), expectedScoped, 'a page behind 1,200 scoped hidden rows fills with visible rows');
    assert.strictEqual(bulkTrace.body.max_id, bulkRawMax);
    assert.ok(bulkTrace.calls.length <= MAX_READ_SQL);
    assert.ok(messageCalls(bulkTrace).some((c) => /MAX\(id\)[\s\S]*hidden_relay_users/i.test(c.sql)),
        'the 1,200-row page keeps watermark and rules in one statement snapshot');
    assert.ok(messageCalls(bulkTrace).every((c) => c.params.length <= 8));
    assert.ok(!JSON.stringify(messageCalls(bulkTrace).flatMap((c) => c.params)).includes('unrelated-rule-'));
    bulkTrace = await tracedRead(`/messages?stream_id=${stream}&after_id=${ids.scoped_native}&limit=1`);
    assert.ok(bulkTrace.calls.length <= MAX_READ_SQL);
    assert.deepStrictEqual(bulkTrace.body.messages.map((m) => m.id), [ids.scoped_visible_relay],
        'a sparse forward page behind hidden rules fills LIMIT in one statement');
    assert.strictEqual(bulkTrace.body.max_id, bulkRawMax);
    assert.ok(messageCalls(bulkTrace).some((c) => /MAX\(id\)[\s\S]*hidden_relay_users/i.test(c.sql)),
        'the sparse forward page keeps watermark and rules in one statement snapshot');
});

t.run(async () => { if (h) await h.close(); });
