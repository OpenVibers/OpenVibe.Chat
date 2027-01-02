'use strict';
/**
 * Claim-proof suppression at relay ingest (plan-public-chat-1218 piece 6): the one message a
 * relayed person posts to prove their name — their ov-claim code in their own platform chat —
 * must never reach OpenVibe chat copies, sound announces or the public archive log. One provider
 * message arrives on two surfaces (the archive row via the relay-log moderation action with the raw
 * name, and the chat copy via /messages or a !sound via /events with Live's "[Label] name"); the
 * first consumes the one-time code, every other arrival — either order, however late a retry — is
 * bound to the code that verified the claim. Wrong codes, other names, non-relay senders and
 * ordinary relay lines pass through untouched.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');
const { createRelayClaims } = require('../server/archive/claims');

const t = suite('archive-claim-proof');
let h, streamer, channelId, streamId, claims;
const SUBJECT = 'usr_' + 'C'.repeat(26);
const postMessage = (body) => h.http('POST', '/internal/chat/messages', { body, token: h.serviceToken(['chat.message.send']) });
const postLog = (body) => h.http('POST', '/internal/chat/moderation', { body, token: h.serviceToken(['chat.moderation.write']) });
const postEvent = (body) => h.http('POST', '/internal/chat/events', { body, token: h.serviceToken(['chat.event.publish']) });
const claimRow = (platform, key) => h.db.get('SELECT verified_at FROM relay_name_claims WHERE platform = ? AND name_key = ?', [platform, key]);
// Live retries a 5xx or a timeout with the same key at 1 s, 5 s, 30 s, 2 min and 6 min: the second
// surface can come more than eight minutes after the first. Age the verification instead of waiting.
const ageVerification = (platform, key) => h.db.run('UPDATE relay_name_claims SET verified_at = ? WHERE platform = ? AND name_key = ?',
    [new Date(Date.now() - 9 * 60_000).toISOString(), platform, key]);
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

    // The same provider message arriving as the archive log (Live logs the raw name).
    const logged = await postLog({ key: 'proof:log:1', action: 'relay-log', platform: 'twitch', channel: 'somechannel', username: 'StreamFan', message: text });
    assert.strictEqual(logged.status, 200, logged.text);
    assert.strictEqual(await logRows(text), 0, 'no archive row for the proof either');
});

t('a proof arriving as the log first is suppressed there and then as a chat copy', async () => {
    const { code } = await claims.issue({ subjectId: SUBJECT, platform: 'twitch', name: 'RoboFan' });
    const text = `verify me ${code}`;
    const logged = await postLog({ key: 'proof:log:2', action: 'relay-log', platform: 'twitch', channel: '9747', username: 'RoboFan', message: text });
    assert.strictEqual(logged.status, 200, logged.text);
    assert.strictEqual(await logRows(text), 0);
    const r = await postMessage({ key: 'proof:copy:2', stream_id: streamId, source_platform: 'twitch', username: '[Twitch] RoboFan', message: text });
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

t('a delayed retry of the other surface is still suppressed, in either order and for a hidden sender', async () => {
    // Log first (a hidden sender: Live sends only the log), the copy retried nine minutes later.
    const { code } = await claims.issue({ subjectId: SUBJECT, platform: 'kick', name: 'LateFan' });
    const text = `proof ${code}`;
    const logged = await postLog({ key: 'proof:late:log', action: 'relay-log', platform: 'kick', channel: 'somechannel', username: 'LateFan', message: text, hidden: true });
    assert.strictEqual(logged.status, 200, logged.text);
    assert.strictEqual(await logRows(text), 0, 'a hidden sender\'s proof is not logged');
    assert.ok((await claimRow('kick', 'latefan')).verified_at, 'the hidden sender\'s log verified the claim');
    await ageVerification('kick', 'latefan');
    const late = await postMessage({ key: 'proof:late:copy', stream_id: streamId, source_platform: 'kick', username: '[Kick] LateFan', message: text });
    assert.strictEqual(late.status, 200, late.text);
    assert.strictEqual(late.body.suppressed, true, 'a copy retried after Live\'s back-off is still the proof');
    assert.strictEqual(await chatRows(text), 0);
    const again = await postMessage({ key: 'proof:late:copy', stream_id: streamId, source_platform: 'kick', username: '[Kick] LateFan', message: text });
    assert.strictEqual(again.body.suppressed, true, 'the same key answers the same decision');

    // Copy first, the log retried nine minutes later.
    const second = await claims.issue({ subjectId: SUBJECT, platform: 'youtube', name: 'SlowFan' });
    const text2 = `here ${second.code}`;
    const copy = await postMessage({ key: 'proof:late:copy2', stream_id: streamId, source_platform: 'youtube', username: '[YT] SlowFan', message: text2 });
    assert.strictEqual(copy.body.suppressed, true, copy.text);
    await ageVerification('youtube', 'slowfan');
    const log2 = await postLog({ key: 'proof:late:log2', action: 'relay-log', platform: 'youtube', channel: 'somechannel', username: 'SlowFan', message: text2 });
    assert.strictEqual(log2.status, 200, log2.text);
    assert.strictEqual(await logRows(text2), 0, 'a late archive retry is still suppressed');
    assert.strictEqual(await chatRows(text2), 0);
});

t('only the platform\'s own label comes off a name: a bracketed raw name proves nothing', async () => {
    const { code } = await claims.issue({ subjectId: SUBJECT, platform: 'youtube', name: 'Bob' });
    const text = `mine ${code}`;
    // Someone else whose YouTube name is "[YT] Bob": raw on the log, "[YT] [YT] Bob" on the copy.
    const log = await postLog({ key: 'proof:name:log', action: 'relay-log', platform: 'youtube', channel: 'somechannel', username: '[YT] Bob', message: text });
    assert.strictEqual(log.status, 200, log.text);
    assert.strictEqual((await claimRow('youtube', 'bob')).verified_at, null, 'a raw "[YT] Bob" cannot verify Bob\'s claim');
    const copy = await postMessage({ key: 'proof:name:copy', stream_id: streamId, source_platform: 'youtube', username: '[YT] [YT] Bob', message: text });
    assert.strictEqual(copy.status, 200, copy.text);
    assert.ok(copy.body.id && !copy.body.suppressed, 'another person\'s line is an ordinary line');
    assert.strictEqual((await claimRow('youtube', 'bob')).verified_at, null);
    // A copy labelled for another platform is not this platform's name either.
    const wrongLabel = await postMessage({ key: 'proof:name:label', stream_id: streamId, source_platform: 'youtube', username: '[Kick] Bob', message: text });
    assert.ok(wrongLabel.body.id && !wrongLabel.body.suppressed, wrongLabel.text);
    assert.strictEqual((await claimRow('youtube', 'bob')).verified_at, null);

    // Bob himself: "[YT] Bob" on the copy is the YouTube name "Bob".
    const own = `really mine ${code}`;
    const ownCopy = await postMessage({ key: 'proof:name:own', stream_id: streamId, source_platform: 'youtube', username: '[YT] Bob', message: own });
    assert.strictEqual(ownCopy.body.suppressed, true, ownCopy.text);
    assert.ok((await claimRow('youtube', 'bob')).verified_at);
    await postLog({ key: 'proof:name:ownlog', action: 'relay-log', platform: 'youtube', channel: 'somechannel', username: 'Bob', message: own });
    assert.strictEqual(await logRows(own), 0);
});

t('a proof inside a registered !sound command is neither played nor stored, and its log is suppressed', async () => {
    const original = h.chatServer.triggerChannelSound;
    const calls = [];
    h.chatServer.triggerChannelSound = async (...args) => { calls.push(args); };
    try {
        const { code } = await claims.issue({ subjectId: SUBJECT, platform: 'twitch', name: 'SoundFan' });
        const relay = { username: '[Twitch] SoundFan', role: 'external', sourcePlatform: 'twitch' };
        const frame = { type: 'channel-sound', streamId, command: 'honk', args: ['0.5', code], relay };
        const r = await postEvent({ key: 'proof:sound:1', target: { kind: 'stream', id: streamId }, frame });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.suppressed, true);
        assert.strictEqual(calls.length, 0, 'the sound (its announce metadata and stream/Global frames) never plays');
        assert.ok((await claimRow('twitch', 'soundfan')).verified_at, 'the sound command verified the claim');
        const retry = await postEvent({ key: 'proof:sound:1', target: { kind: 'stream', id: streamId }, frame });
        assert.strictEqual(retry.body.suppressed, true);
        assert.strictEqual(calls.length, 0, 'a retry does not play it either');
        // The archive log of the same provider message.
        const text = `!honk 0.5 ${code}`;
        await postLog({ key: 'proof:sound:log', action: 'relay-log', platform: 'twitch', channel: 'somechannel', username: 'SoundFan', message: text });
        assert.strictEqual(await logRows(text), 0);

        // An ordinary !sound, and one with a wrong code, still play.
        const plain = await postEvent({ key: 'proof:sound:2', target: { kind: 'stream', id: streamId }, frame: { ...frame, args: ['0.5'] } });
        assert.strictEqual(plain.status, 200, plain.text);
        const wrong = await postEvent({ key: 'proof:sound:3', target: { kind: 'stream', id: streamId }, frame: { ...frame, args: ['ov-claim-ZZZZ'] } });
        assert.strictEqual(wrong.status, 200, wrong.text);
        assert.strictEqual(calls.length, 2, 'ordinary sounds play');
        assert.ok(!plain.body.suppressed && !wrong.body.suppressed);
    } finally { h.chatServer.triggerChannelSound = original; }
});
