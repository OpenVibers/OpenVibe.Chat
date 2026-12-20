'use strict';
/**
 * Claim-proof suppression at relay ingest (plan-public-chat-1218 piece 6): the one message a
 * relayed person posts to prove their name — their ov-claim code in their own platform chat —
 * must never reach OpenVibe chat copies or the public archive log. It arrives twice (chat copy
 * via /messages, archive row via the relay-log moderation action); the first surface consumes
 * the one-time code, the second is suppressed by the recent-verification window. Wrong codes,
 * non-relay senders and ordinary relay lines pass through untouched.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');
const { createRelayClaims } = require('../server/archive/claims');

const t = suite('archive-claim-proof');
let h, streamer, channelId, streamId, claims;
const SUBJECT = 'usr_' + 'C'.repeat(26);
const postMessage = (body) => h.http('POST', '/internal/chat/messages', { body, token: h.serviceToken(['chat.message.send']) });
const postLog = (body) => h.http('POST', '/internal/chat/moderation', { body, token: h.serviceToken(['chat.moderation.write']) });
const chatRows = async (text) => Number((await h.db.get('SELECT COUNT(*) AS n FROM chat_messages WHERE message = ?', [text])).n);
const logRows = async (text) => Number((await h.db.get('SELECT COUNT(*) AS n FROM relay_log WHERE message = ?', [text])).n);

t('boot', async () => {
    h = await boot();
    streamer = h.addUser('proof-streamer', { role: 'streamer' });
    channelId = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channelId);
    await h.ctx.sync();
    claims = createRelayClaims(h.db, {});
});

t('a proof posted as a relay chat copy is suppressed and verifies the claim', async () => {
    const { code } = await claims.issue({ subjectId: SUBJECT, platform: 'twitch', name: 'StreamFan' });
    const text = `my code is ${code} nice`;
    const r = await postMessage({ key: 'proof:copy:1', stream_id: streamId, source_platform: 'twitch', username: '[Twitch] StreamFan', message: text });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.suppressed, true);
    assert.strictEqual(await chatRows(text), 0, 'no chat copy row');
    const claim = await h.db.get('SELECT verified_at FROM relay_name_claims WHERE platform = ? AND name_key = ?', ['twitch', 'streamfan']);
    assert.ok(claim && claim.verified_at, 'the claim verified');

    // The same proof arriving as the archive log right after: suppressed by the recent window.
    const logged = await postLog({ key: 'proof:log:1', action: 'relay-log', platform: 'twitch', username: '[Twitch] StreamFan', message: text });
    assert.strictEqual(logged.status, 200, logged.text);
    assert.strictEqual(await logRows(text), 0, 'no archive row for the proof either');
});

t('a proof arriving as the log first is suppressed there and then as a chat copy', async () => {
    const { code } = await claims.issue({ subjectId: SUBJECT, platform: 'rs', name: 'RoboFan' });
    const text = `verify me ${code}`;
    const logged = await postLog({ key: 'proof:log:2', action: 'relay-log', platform: 'robotstreamer', channel: '9747', username: '[RS] RoboFan', message: text });
    assert.strictEqual(logged.status, 200, logged.text);
    assert.strictEqual(await logRows(text), 0);
    const r = await postMessage({ key: 'proof:copy:2', stream_id: streamId, source_platform: 'rs', username: '[RS] RoboFan', message: text });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.suppressed, true, 'the already-consumed code still suppresses the copy');
    assert.strictEqual(await chatRows(text), 0);
});

t('wrong codes, non-relay senders and ordinary relay lines pass through', async () => {
    await claims.issue({ subjectId: SUBJECT, platform: 'kick', name: 'WrongFan' });
    const wrong = 'my code is ov-claim-ZZZZ (wrong on purpose)';
    const logged = await postLog({ key: 'proof:log:3', action: 'relay-log', platform: 'kick', channel: 'somechannel', username: 'WrongFan', message: wrong });
    assert.strictEqual(logged.status, 200, logged.text);
    assert.strictEqual(await logRows(wrong), 1, 'a wrong code is just a public line');
    const claim = await h.db.get("SELECT verified_at FROM relay_name_claims WHERE platform = 'kick' AND name_key = 'wrongfan'");
    assert.strictEqual(claim.verified_at, null, 'wrong code does not verify');

    const local = await postMessage({ key: 'proof:local:1', stream_id: streamId, username: 'WrongFan', message: wrong });
    assert.strictEqual(local.status, 200, local.text);
    assert.ok(local.body.id, 'without a relay source_platform the gate is off');
    assert.strictEqual(await chatRows(wrong), 1);

    const normal = 'just a normal relayed hello';
    const copy = await postMessage({ key: 'proof:copy:3', stream_id: streamId, source_platform: 'twitch', username: '[Twitch] StreamFan', message: normal });
    assert.strictEqual(copy.status, 200, copy.text);
    assert.ok(copy.body.id, 'ordinary relay lines still post');
    const loggedNormal = await postLog({ key: 'proof:log:4', action: 'relay-log', platform: 'twitch', channel: 'somechannel', username: 'StreamFan', message: normal });
    assert.strictEqual(loggedNormal.status, 200, loggedNormal.text);
    assert.strictEqual(await logRows(normal), 1);
});
