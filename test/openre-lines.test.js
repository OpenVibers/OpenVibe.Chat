'use strict';
/**
 * The lines of outside platforms from OpenRestream (server/chat/openre-lines.js, relay-twins.js; design "One system for
 * every outside platform", step 4 CHATOR), delivered the way OpenVibe.Events delivers them (signature v2):
 *
 *   - a line goes where a line from Live's relay goes: the stream's room and Global, the public log, the name's record,
 *     the welcome; once, also when Events delivers it again
 *   - a line whose session is not known yet is asked again (500); an echo, a hidden name and the switch off are left out
 *   - while Live's relay and OpenRestream both send the same line, it is one line and one log row, whichever comes first;
 *     the same words said again are a new line
 *   - the platform's deletions take the lines away, from the public log too, also after the stream ended; a name is
 *     welcomed once, also when Live's relay sends its welcome for the copy that came second; each chat's state is kept
 *     for /ready
 *   - the copies are known across a restart of Chat, and a first copy that is not a line yet (its write failed) does not
 *     leave the second one out: the line that stands keeps the platform's id
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, suite } = require('./helpers');

const t = suite('openre-lines');
const SECRET = 'o'.repeat(64);
const STD = `std_${ids.ulid()}`;
const SES = `ses_${ids.ulid()}`;
const DST = `dst_${ids.ulid()}`;
let h, streamer, viewer, streamId, channelId, room, globalRoom, config;
let seq = 0;
let n = 0;

function deliver(event) {
    const raw = JSON.stringify({ event, seq: ++seq });
    return h.http('POST', '/internal/events', { raw, headers: { 'Content-Type': 'application/json', 'X-OpenVibe-Event-Id': event.event_id, ...signDeliveryHeaders(raw, SECRET) } });
}
const envelope = (type, payload, subject) => ({ event_id: ids.newId('event'), event_type: type, version: 1, source: 'openre',
    actor: { type: 'service', id: 'openre' }, timestamp: new Date().toISOString(), priority: 'low', visibility: 'internal', subject, payload });
const where = { session_id: SES, stream_id: STD, destination_id: DST, platform: 'twitch', room: 'alicechan' };
/** openre.chat.message as OpenRestream's server/chat/relay.js writes it. */
function line(text, writer = {}, extra = {}) {
    const id = `line-${++n}`;
    return envelope('openre.chat.message', { ...where, id, text, emotes: [], reply_to: null, born_at: new Date().toISOString(), echo: false,
        writer: { id: 'tw-1', login: 'alice', name: 'Alice', color: null, picture: 'https://static-cdn.example/alice.png', owner: false, badges: [], ...writer }, ...extra },
    { type: 'chat_line', id: `twitch:${id}` });
}
const rows = async (text) => await h.db.all('SELECT * FROM chat_messages WHERE message = ? AND is_deleted = 0', [text]);
const logged = async (text) => await h.db.all('SELECT * FROM relay_log WHERE message = ?', [text]);
const live = (family, body) => h.http('POST', `/internal/chat/${family}`, { body, token: h.serviceToken([family === 'messages' ? 'chat.message.send' : 'chat.moderation.write']) });

t('boot with the lines of OpenRestream switched on', async () => {
    h = await boot({ env: { CHAT_EVENTS_SECRET: SECRET, CHAT_OPENRE_LINES: 'on' } });
    config = require('../server/config');
    streamer = h.addUser('orstreamer', { role: 'streamer' });
    viewer = h.addUser('orviewer');
    channelId = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channelId, { managed: { id: 77, slug: 'main', title: 'Main' } });
    await h.ctx.sync();
    room = await h.ws({ token: viewer.token, stream: streamId });
    room.sendJson({ type: 'join', streamId, token: viewer.token });
    await room.next((m) => m.type === 'auth');
    globalRoom = await h.ws();
    globalRoom.sendJson({ type: 'join' });
    await globalRoom.next((m) => m.type === 'auth');
});

t('boot subscribes to OpenRestream only while the switch is on', async () => {
    const subs = require('../server/events/subscriptions');
    assert.deepStrictEqual(subs.topicsFor(config).slice(-2), ['openre.session.*', 'openre.chat.*']);
    assert.deepStrictEqual(subs.topicsFor({ events: { openreLines: false } }), subs.TOPICS);
    assert.ok(!subs.TOPICS.some((x) => x.startsWith('openre.')));
});

t('a line before its session is asked again; then it goes where a line from Live goes, once', async () => {
    const ev = line('hello from twitch');
    assert.strictEqual((await deliver(ev)).status, 500, 'the room is not known yet: Events delivers it again');
    const session = await deliver(envelope('openre.session.started', { session_id: SES, stream_id: STD, owner: { type: 'user', id: 'usr_01J9ANN0000000000000000AAA' },
        external_refs: [{ service: 'live', type: 'managed_stream', id: '77', label: null }] }, { type: 'ingest_session', id: SES, revision: 1 }));
    assert.strictEqual(session.body.outcome, 'noted', session.text);
    const r = await deliver(ev);
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.outcome, 'shown');
    const frame = await room.next((m) => m.type === 'chat' && m.message === 'hello from twitch');
    assert.strictEqual(frame.username, '[Twitch] Alice');
    assert.strictEqual(frame.role, 'external');
    assert.strictEqual(frame.source_platform, 'twitch');
    assert.strictEqual(frame.avatar_url, 'https://static-cdn.example/alice.png', 'with the writer\'s picture');
    assert.strictEqual(frame.stream_id, streamId);
    await globalRoom.next((m) => m.type === 'chat' && m.message === 'hello from twitch');
    await room.next((m) => m.type === 'system' && m.message === 'Welcome Alice from Twitch! 👋');
    const log = await logged('hello from twitch');
    assert.strictEqual(log.length, 1);
    assert.strictEqual(log[0].platform, 'twitch');
    assert.strictEqual(log[0].external_channel, 'alicechan');
    assert.strictEqual(Number(log[0].via_stream_id), streamId);
    assert.ok(await h.db.getRelayUser('twitch', 'Alice'), 'the name is recorded for its notes');
    assert.strictEqual((await deliver(ev)).status, 200);
    await h.sleep(200);
    assert.strictEqual((await rows('hello from twitch')).length, 1, 'a redelivery is the same line');
    assert.strictEqual((await logged('hello from twitch')).length, 1);
    assert.strictEqual(room.all.filter((m) => m.type === 'chat' && m.message === 'hello from twitch').length, 1);
});

t('an echo, a hidden name and the switch off are left out; a hidden name is still logged', async () => {
    assert.strictEqual((await deliver(line('our own copy', {}, { echo: true }))).body.outcome, 'ignored:echo');
    await h.db.hideRelayUser({ channelId, platform: 'twitch', externalUsername: 'Mallory', action: 'hide', reason: 'test', createdBy: streamer.id });
    assert.strictEqual((await deliver(line('hidden words', { name: 'Mallory', login: 'mallory' }))).body.outcome, 'hidden');
    assert.strictEqual((await rows('hidden words')).length, 0);
    assert.strictEqual((await logged('hidden words'))[0].hidden_on_openvibe, true);
    config.events.openreLines = false;
    try {
        assert.strictEqual((await deliver(line('while off'))).body.outcome, 'ignored:off');
        assert.strictEqual((await live('messages', { key: 'live:off:1', stream_id: streamId, username: '[Twitch] Bob', message: 'twice while off', source_platform: 'twitch', mirror: true })).status, 200);
        assert.strictEqual((await live('messages', { key: 'live:off:2', stream_id: streamId, username: '[Twitch] Bob', message: 'twice while off', source_platform: 'twitch', mirror: true })).status, 200);
        assert.strictEqual((await rows('twice while off')).length, 2, 'off, Live\'s relay works as before');
    } finally { config.events.openreLines = true; }
    assert.strictEqual((await rows('while off')).length, 0);
    assert.strictEqual(room.all.filter((m) => ['our own copy', 'hidden words', 'while off'].includes(m.message)).length, 0);
});

t('the same line from Live\'s relay and from OpenRestream is one line, whichever comes first', async () => {
    // Live first: its log copy and its line, then OpenRestream's copy of the same platform line.
    const bob = { name: 'Bob', login: 'bob', id: 'tw-2' };
    assert.strictEqual((await live('moderation', { key: 'live:log:1', action: 'relay-log', platform: 'twitch', channel: 'alicechan', channel_name: 'alicechan', username: 'Bob', message: 'both ways', stream_id: streamId, hidden: false })).status, 200);
    assert.strictEqual((await live('messages', { key: 'live:line:1', stream_id: streamId, username: '[Twitch] Bob', message: 'both ways', source_platform: 'twitch', mirror: true })).status, 200);
    // Born 10 s before Live's log copy: past the log's own 5 s window, so only relay-twins knows the pair.
    assert.strictEqual((await deliver(line('both ways', bob, { born_at: new Date(Date.now() - 10_000).toISOString() }))).body.outcome, 'left_out');
    assert.strictEqual((await rows('both ways')).length, 1);
    assert.strictEqual((await logged('both ways')).length, 1);
    // OpenRestream first, then Live's copy.
    assert.strictEqual((await deliver(line('other way round', bob))).body.outcome, 'shown');
    const late = await live('messages', { key: 'live:line:2', stream_id: streamId, username: '[Twitch] Bob', message: 'other way round', source_platform: 'twitch', mirror: true });
    assert.strictEqual(late.status, 200, late.text);
    assert.strictEqual(late.body.suppressed, true);
    assert.strictEqual((await rows('other way round')).length, 1);
    // The same words again, with no copy from Live waiting: a new line.
    assert.strictEqual((await deliver(line('other way round', bob))).body.outcome, 'shown');
    assert.strictEqual((await rows('other way round')).length, 2);
});

t('with the switch on, a removed platform\'s line from an older Live is still taken and kept nowhere', async () => {
    // main's rule (server/db/frozen-rs.js gone()) is asked before the twin check, so it never waits for a copy either.
    const sound = { target: { kind: 'stream', id: streamId }, frame: { type: 'channel-sound', streamId, command: 'honk', args: [], relay: { sourcePlatform: 'rs', username: '[RS] Walker' } } };
    for (const [family, body] of [
        ['messages', { key: 'live:rs:1', stream_id: streamId, username: '[RS] Walker', message: 'gone both ways', source_platform: 'rs', mirror: true }],
        ['messages', { key: 'live:rs:2', stream_id: streamId, username: '[RS] Walker', message: 'gone both ways', source_platform: 'rs', mirror: true }],
        ['moderation', { key: 'live:rs:3', action: 'relay-log', platform: 'robotstreamer', channel: '9747', channel_name: 'Desktop', username: 'Walker', message: 'gone both ways', stream_id: streamId }],
    ]) {
        const r = await live(family, body);
        assert.strictEqual(r.status, 200, r.text);
        if (family === 'messages') assert.strictEqual(r.body.suppressed, true);
        else assert.strictEqual(r.body.changes, 0);
    }
    const s = await h.http('POST', '/internal/chat/events', { body: { key: 'live:rs:4', ...sound }, token: h.serviceToken(['chat.event.publish']) });
    assert.strictEqual(s.status, 200, s.text);
    assert.strictEqual(s.body.suppressed, true);
    assert.strictEqual((await rows('gone both ways')).length, 0);
    assert.strictEqual((await logged('gone both ways')).length, 0);
});

t('the platform\'s deletions take the lines away: one line, and one writer\'s', async () => {
    const one = line('delete me', { name: 'Carol', login: 'carol', id: 'tw-3' });
    const two = line('and me too', { name: 'Carol', login: 'carol', id: 'tw-3' });
    const keep = line('keep me', { name: 'Dave', login: 'dave', id: 'tw-4' });
    for (const e of [one, two, keep]) assert.strictEqual((await deliver(e)).body.outcome, 'shown');
    const [first] = await rows('delete me');
    const del = (what) => deliver(envelope('openre.chat.deleted', { ...where, ids: [], writer: null, all: false, ...what }, { type: 'destination', id: DST }));
    assert.strictEqual((await del({ ids: [one.payload.id] })).body.outcome, 'deleted');
    await room.next((m) => m.type === 'delete-messages' && m.ids.includes(Number(first.id)));
    assert.strictEqual((await rows('delete me')).length, 0);
    assert.strictEqual((await rows('and me too')).length, 1);
    assert.strictEqual((await del({ writer: { id: 'tw-3', login: 'carol' } })).body.outcome, 'deleted');
    assert.strictEqual((await rows('and me too')).length, 0);
    assert.strictEqual((await rows('keep me')).length, 1, 'another writer\'s line stays');
});

t('a line Live\'s relay brought first is deleted with the platform\'s, and the same words said again stay', async () => {
    const eve = { name: 'Eve', login: 'eve', id: 'tw-5' }, del = (what) => deliver(envelope('openre.chat.deleted', { ...where, ids: [], writer: null, all: false, ...what }, { type: 'destination', id: DST }));
    const fromLive = (k) => live('messages', { key: `live:line:eve:${k}`, stream_id: streamId, username: '[Twitch] Eve', message: 'live was first', source_platform: 'twitch', mirror: true });
    assert.strictEqual((await fromLive(1)).status, 200);
    const copy = line('live was first', eve);
    assert.strictEqual((await deliver(copy)).body.outcome, 'left_out');
    // The same words again, both ways: a second line, with its own pair.
    assert.strictEqual((await fromLive(2)).status, 200);
    const again = line('live was first', eve);
    assert.strictEqual((await deliver(again)).body.outcome, 'left_out');
    const [one, two] = (await rows('live was first')).map((r) => Number(r.id)).sort((x, y) => x - y);
    assert.ok(one && two, 'two lines stand');
    assert.strictEqual((await del({ ids: [copy.payload.id] })).body.outcome, 'deleted');
    await room.next((m) => m.type === 'delete-messages' && m.ids.includes(one));
    assert.deepStrictEqual((await rows('live was first')).map((r) => Number(r.id)), [two], 'only the deleted one left');
    // One writer's: the other goes too, in the room and in Global.
    assert.strictEqual((await del({ writer: { id: 'tw-5', login: 'eve' } })).body.outcome, 'deleted');
    assert.strictEqual((await rows('live was first')).length, 0);
});

t('a line the platform deleted leaves the public log too, whichever copy wrote it, a hidden name\'s as well', async () => {
    const del = (what) => deliver(envelope('openre.chat.deleted', { ...where, ids: [], writer: null, all: false, ...what }, { type: 'destination', id: DST }));
    const kept = async (text) => (await logged(text)).filter((r) => r.archive_removed_at == null).length;
    const fay = { name: 'Fay', login: 'fay', id: 'tw-6' };
    const ours = line('out of the log', fay);
    assert.strictEqual((await deliver(ours)).body.outcome, 'shown');
    const stays = line('still in the log', fay);
    assert.strictEqual((await deliver(stays)).body.outcome, 'shown');
    // Live's log copy first: OpenRestream's is left out, and its deletion finds Live's row.
    assert.strictEqual((await live('moderation', { key: 'live:log:gus', action: 'relay-log', platform: 'twitch', channel: 'alicechan', channel_name: 'alicechan', username: 'Gus', message: 'live logged it', stream_id: streamId, hidden: false })).status, 200);
    const gus = line('live logged it', { name: 'Gus', login: 'gus', id: 'tw-7' });
    await deliver(gus);
    assert.strictEqual((await logged('live logged it')).length, 1);
    const hidden = line('hidden and deleted', { name: 'Mallory', login: 'mallory', id: 'tw-8' });
    assert.strictEqual((await deliver(hidden)).body.outcome, 'hidden');
    assert.strictEqual((await del({ ids: [ours.payload.id, gus.payload.id] })).body.outcome, 'deleted');
    assert.strictEqual(await kept('out of the log'), 0);
    assert.strictEqual(await kept('live logged it'), 0, 'Live\'s row, which stood for both');
    assert.strictEqual(await kept('still in the log'), 1, 'a line not named stays');
    assert.strictEqual((await del({ writer: { id: 'tw-8', login: 'mallory' } })).body.outcome, 'deleted', 'a hidden name\'s line is only in the log');
    assert.strictEqual(await kept('hidden and deleted'), 0);
    assert.strictEqual((await del({ ids: [ours.payload.id] })).body.outcome, 'unchanged', 'a second time changes nothing');
});

t('a name is welcomed once: Live\'s welcome is left out when its copy came second, and stands alone', async () => {
    const welcome = (name, k) => h.http('POST', '/internal/chat/events', { token: h.serviceToken(['chat.event.publish']),
        body: { key: `live:welcome:${k}`, target: { kind: 'stream', id: streamId }, frame: { type: 'system', message: `Welcome ${name} from Twitch! 👋`, timestamp: new Date().toISOString() } } });
    assert.strictEqual((await deliver(line('first words', { name: 'Hal', login: 'hal', id: 'tw-9' }))).body.outcome, 'shown');
    await room.next((m) => m.type === 'system' && m.message === 'Welcome Hal from Twitch! 👋');
    const late = await welcome('Hal', 1);
    assert.strictEqual(late.status, 200, late.text);
    assert.strictEqual(late.body.suppressed, true, 'OpenRestream\'s copy welcomed Hal already');
    // A name only Live's relay brought: its welcome is shown as before.
    const alone = await welcome('Ivy', 2);
    assert.notStrictEqual(alone.body.suppressed, true);
    await room.next((m) => m.type === 'system' && m.message === 'Welcome Ivy from Twitch! 👋');
    await h.sleep(200);
    assert.strictEqual(room.all.filter((m) => m.type === 'system' && m.message === 'Welcome Hal from Twitch! 👋').length, 1);
});

t('a restart of Chat between the two copies: still one line, one log row, one welcome', async () => {
    const kim = { name: 'Kim', login: 'kim', id: 'tw-11' };
    // Born 10 s before Live's copies: past the log's own 5 s window, so only relay-twins knows the pair.
    assert.strictEqual((await deliver(line('said before a restart', kim, { born_at: new Date(Date.now() - 10_000).toISOString() }))).body.outcome, 'shown');
    await room.next((m) => m.type === 'system' && m.message === 'Welcome Kim from Twitch! 👋');
    require('../server/chat/relay-twins')._reset();   // what this process held is gone, as after a restart or a handover
    const log = await live('moderation', { key: 'live:log:kim', action: 'relay-log', platform: 'twitch', channel: 'alicechan', channel_name: 'alicechan', username: 'Kim', message: 'said before a restart', stream_id: streamId, hidden: false });
    assert.strictEqual(log.status, 200, log.text);
    const copy = await live('messages', { key: 'live:line:kim', stream_id: streamId, username: '[Twitch] Kim', message: 'said before a restart', source_platform: 'twitch', mirror: true });
    assert.strictEqual(copy.status, 200, copy.text);
    assert.strictEqual(copy.body.suppressed, true, 'Live\'s copy of the line is the second');
    const welcome = await h.http('POST', '/internal/chat/events', { token: h.serviceToken(['chat.event.publish']),
        body: { key: 'live:welcome:kim', target: { kind: 'stream', id: streamId }, frame: { type: 'system', message: 'Welcome Kim from Twitch! 👋', timestamp: new Date().toISOString() } } });
    assert.strictEqual(welcome.body.suppressed, true, 'Kim was welcomed already');
    assert.strictEqual((await rows('said before a restart')).length, 1);
    assert.strictEqual((await logged('said before a restart')).length, 1);
});

t('a first copy that is not a line yet when the second comes: the second is the line, and the platform\'s id finds it', async () => {
    const database = require('../server/db/database');
    const save = database.saveChatMessage;
    const fromLive = () => live('messages', { key: 'live:line:lee', stream_id: streamId, username: '[Twitch] Lee', message: 'first save failed', source_platform: 'twitch', mirror: true });
    // Live's copy asks first, and its save fails after the twin check: it never becomes a line (Live asks again later).
    database.saveChatMessage = async () => { database.saveChatMessage = save; throw new Error('the database went away for a moment'); };
    try { assert.ok((await fromLive()).status >= 500); } finally { database.saveChatMessage = save; }
    const copy = line('first save failed', { name: 'Lee', login: 'lee', id: 'tw-12' });
    assert.strictEqual((await deliver(copy)).body.outcome, 'shown', 'OpenRestream\'s copy is the line');
    const retry = await fromLive();
    assert.strictEqual(retry.status, 200, retry.text);
    assert.strictEqual(retry.body.suppressed, true, 'Live\'s copy, asked again, is the second now');
    assert.strictEqual((await rows('first save failed')).length, 1);
    const del = envelope('openre.chat.deleted', { ...where, ids: [copy.payload.id], writer: null, all: false }, { type: 'destination', id: DST });
    assert.strictEqual((await deliver(del)).body.outcome, 'deleted');
    assert.strictEqual((await rows('first save failed')).length, 0);
});

t('the platform\'s deletion after the stream ended still takes the lines away, from the log too', async () => {
    const copy = line('said before the end', { name: 'Mo', login: 'mo', id: 'tw-13' });
    assert.strictEqual((await deliver(copy)).body.outcome, 'shown');
    await h.db.run('UPDATE ctx_streams SET is_live = 0 WHERE id = ?', [streamId]);
    try {
        assert.strictEqual(await require('../server/live-context').liveStreamForSlot(77), null, 'nothing is live on the slot');
        const r = await deliver(envelope('openre.chat.deleted', { ...where, ids: [], writer: { id: 'tw-13', login: 'mo' }, all: false }, { type: 'destination', id: DST }));
        assert.strictEqual(r.body.outcome, 'deleted', r.text);
        assert.strictEqual((await rows('said before the end')).length, 0);
        assert.strictEqual((await logged('said before the end')).filter((x) => x.archive_removed_at == null).length, 0);
    } finally { await h.db.run('UPDATE ctx_streams SET is_live = 1 WHERE id = ?', [streamId]); }
});

t('a line of every platform OpenRestream reads is shown, logged and hidden as a Twitch line is, a chat place\'s too', async () => {
    // OpenRestream's catalogue ids (openvibe-sdk/platforms); a chat place (chp_) is a Discord channel or a Telegram group.
    const CHP = `chp_${ids.ulid()}`;
    const each = [['telegram', 'Telegram', CHP], ['rumble', 'Rumble'], ['goodgame', 'GoodGame'], ['owncast', 'Owncast'], ['peertube', 'PeerTube'],
        ['zap-stream', 'Nostr', null, 'nostr'], ['twitcasting', 'TwitCasting'], ['discord', 'Discord', CHP],
        // Not on Chat's list: the catalogue's name, no label in front of the person's name. Nor in the catalogue: its own id.
        ['vaughn-live', '', null, 'vaughnlive'], ['newplace', '', null, 'newplace']];
    for (const [platform, label, dest, stored = platform] of each) {
        const text = `hello from ${platform}`;
        const ev = line(text, { name: `Pat${stored}`, login: `pat${stored}`, id: `${platform}-1` }, { platform, destination_id: dest || DST });
        const r = await deliver(ev);
        assert.strictEqual(r.body.outcome, 'shown', `${platform}: ${r.text}`);
        const frame = await room.next((m) => m.type === 'chat' && m.message === text);
        assert.strictEqual(frame.username, label ? `[${label}] Pat${stored}` : `Pat${stored}`, platform);
        assert.strictEqual(frame.source_platform, stored, platform);
        assert.strictEqual(frame.role, 'external');
        await globalRoom.next((m) => m.type === 'chat' && m.message === text);
        const log = await logged(text);
        assert.deepStrictEqual(log.map((x) => [x.platform, x.username]), [[stored, `Pat${stored}`]], `${platform} is in the public log`);
        // The platform's deletion finds it by the same id.
        const del = await deliver(envelope('openre.chat.deleted', { ...where, platform, ids: [ev.payload.id], writer: null, all: false }, { type: 'destination', id: DST }));
        assert.strictEqual(del.body.outcome, 'deleted', `${platform}: ${del.text}`);
        assert.strictEqual((await rows(text)).length, 0);
    }
    const platforms = require('../server/chat/platforms');
    assert.deepStrictEqual(['goodgame', 'vaughnlive', 'newplace'].map((x) => [platforms.get(x).name, platforms.get(x).mark]), [['GoodGame', 'GG'], ['Vaughn Live', 'VA'], ['newplace', 'NE']],
        'the mark and the name it is shown with: its own, else the general one');
    // A streamer's hidden name of such a platform stays out of the room and is still logged.
    await h.db.hideRelayUser({ channelId, platform: 'goodgame', externalUsername: 'Rude', action: 'hide', reason: 'test', createdBy: streamer.id });
    assert.strictEqual((await deliver(line('rude on goodgame', { name: 'Rude', login: 'rude', id: 'gg-9' }, { platform: 'goodgame' }))).body.outcome, 'hidden');
    assert.strictEqual((await rows('rude on goodgame')).length, 0);
    assert.strictEqual((await logged('rude on goodgame'))[0].hidden_on_openvibe, true);
    // A word that is never a platform is not taken for one.
    assert.strictEqual((await deliver(line('from nowhere', {}, { platform: 'openvibe' }))).body.outcome, 'ignored:payload');
});

t('a writer named "[Twitch] Victim" on a platform not listed is not Twitch\'s Victim: a Twitch code proves nothing there', async () => {
    const { createRelayClaims, relaySender, senderSql } = require('../server/archive/claims');
    const claims = createRelayClaims(h.db, {});
    const claimOf = () => h.db.get('SELECT verified_at FROM relay_name_claims WHERE platform = ? AND name_key = ?', ['twitch', 'victim']);
    // Someone got a code for the Twitch name Victim, and cannot type as Victim on Twitch: they type it elsewhere, named so.
    const { code } = await claims.issue({ subjectId: `usr_${'S'.repeat(26)}`, platform: 'twitch', name: 'Victim' });
    for (const platform of ['vaughn-live', 'newplace']) {
        const text = `proof ${code} on ${platform}`;
        const r = await deliver(line(text, { name: '[Twitch] Victim', login: 'victim', id: `${platform}-spoof` }, { platform, destination_id: DST }));
        assert.strictEqual(r.body.outcome, 'shown', `${platform}: an ordinary line, not a proof: ${r.text}`);
        assert.strictEqual((await claimOf()).verified_at, null, `${platform}: the Twitch name is not proven`);
    }
    // In JavaScript and in SQL alike: the label names the platform only for a line that carries no platform word.
    assert.deepStrictEqual(relaySender('vaughnlive', '[Twitch] Victim'), { platform: null, name: '[Twitch] Victim' });
    assert.deepStrictEqual(relaySender('', '[Twitch] Victim'), { platform: 'twitch', name: 'Victim' });
    assert.deepStrictEqual(relaySender('twitch', '[Twitch] Victim'), { platform: 'twitch', name: 'Victim' });
    const s = senderSql('cm');
    const read = async (sp, username) => { const r = await h.db.get(`SELECT ${s.platform} AS platform, ${s.key} AS key FROM (SELECT ?::text AS source_platform, ?::text AS username) cm`, [sp, username]); return [r.platform, r.key]; };
    assert.deepStrictEqual(await read('vaughnlive', '[Twitch] Victim'), [null, '[twitch] victim']);
    assert.deepStrictEqual(await read('newplace', '[Twitch] Victim'), [null, '[twitch] victim']);
    assert.deepStrictEqual(await read(null, '[Twitch] Victim'), ['twitch', 'victim']);
    assert.deepStrictEqual(await read('twitch', '[Twitch] Victim'), ['twitch', 'victim']);
    const stored = await h.db.all(`SELECT ${s.platform} AS platform, ${s.key} AS key FROM chat_messages cm WHERE cm.message LIKE ?`, [`proof ${code} on %`]);
    assert.deepStrictEqual(stored.map((r) => [r.platform, r.key]), [[null, '[twitch] victim'], [null, '[twitch] victim']], 'the stored lines read the same');
    // The real Victim, on Twitch: the code proves the name.
    assert.strictEqual((await deliver(line(`mine ${code}`, { name: 'Victim', login: 'victim', id: 'tw-victim' }))).body.outcome, 'left_out');
    assert.ok((await claimOf()).verified_at, 'proven on Twitch');
});

t('a chat page hands the browser the catalogue\'s names of the platforms not listed: "From Vaughn Live", as the server says', async () => {
    const page = await h.http('GET', '/');
    assert.strictEqual(page.status, 200);
    const block = /<script type="application\/json" id="ov-relay-names">([\s\S]*?)<\/script>/.exec(page.text);
    assert.ok(block, 'the page carries the names');
    assert.ok(block.index < page.text.indexOf('/web/relay-platforms.js'), 'before the list reads them');
    const names = JSON.parse(block[1]);
    assert.strictEqual(names.vaughnlive && names.vaughnlive.name, 'Vaughn Live');
    assert.strictEqual(names.twitch, undefined, 'a listed platform keeps its own name');
    // The browser's list, as the page runs it.
    const vm = require('vm');
    const sandbox = { document: { getElementById: (id) => (id === 'ov-relay-names' ? { textContent: block[1] } : null) } };
    vm.runInNewContext(require('fs').readFileSync(require('path').join(__dirname, '../public/web/relay-platforms.js'), 'utf8'), sandbox);
    const list = sandbox.OVRelayPlatforms;
    assert.deepStrictEqual(['vaughnlive', 'newplace', 'goodgame'].map((x) => [list.get(x).name, list.get(x).mark]), [['Vaughn Live', 'VA'], ['newplace', 'NE'], ['GoodGame', 'GG']]);
    assert.strictEqual(list.get('vaughnlive').name, require('../server/chat/platforms').get('vaughnlive').name, 'the browser and the server say the same');
});

t('actual-room: a Nostr stream\'s room is its naddr (OpenRestream allows 200): shown, logged whole, found by the log\'s room', async () => {
    // OpenRestream names a zap.stream chat by its naddr (store/outputs.js: a room of up to 200; one relay's is ~142).
    const bech = (n, seed) => Array.from({ length: n }, (_, i) => 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'[(i * 7 + seed) % 32]).join('');
    const ROOM = `naddr1${bech(136, 3)}`;
    assert.strictEqual(ROOM.length, 142);
    const r = await deliver(line('on nostr in its naddr room', { name: 'Nia', login: 'nia', id: 'ns-1' }, { platform: 'zap-stream', room: ROOM }));
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.outcome, 'shown', r.text);
    await room.next((m) => m.type === 'chat' && m.message === 'on nostr in its naddr room');
    assert.strictEqual((await rows('on nostr in its naddr room')).length, 1, 'one chat row');
    const log = await logged('on nostr in its naddr room');
    assert.deepStrictEqual(log.map((x) => [x.platform, x.external_channel, x.external_channel_name]), [['nostr', ROOM, ROOM]], 'one log row, its room whole');
    // The log's room finds it (the API's relayChannel, the room's page), not cut to a shorter room.
    const api = await h.http('GET', `/api/v1/archive/messages?scope=relay&platform=nostr&relayChannel=${encodeURIComponent(ROOM)}`);
    assert.strictEqual(api.status, 200, api.text);
    assert.deepStrictEqual(api.body.messages.map((m) => m.text), ['on nostr in its naddr room']);
    // The producer's limit: 200 is taken, 201 is no room of OpenRestream's.
    const at200 = `naddr1${bech(194, 5)}`;
    assert.strictEqual((await deliver(line('on nostr at 200', { name: 'Nia', login: 'nia', id: 'ns-2' }, { platform: 'zap-stream', room: at200 }))).body.outcome, 'shown');
    assert.strictEqual((await logged('on nostr at 200'))[0].external_channel, at200);
    assert.strictEqual((await deliver(line('on nostr at 201', { name: 'Nia', login: 'nia', id: 'ns-3' }, { platform: 'zap-stream', room: `${at200}q` }))).body.outcome, 'ignored:payload');
});

t('bracket-name: a writer\'s own "[Twitch] Sam" on Vaughn Live is "[Twitch] Sam" in the room, the log and Global; GoodGame\'s Pat is Pat', async () => {
    const say = (text, name, platform, id) => deliver(line(text, { name, login: name.toLowerCase().replace(/[^a-z]/g, ''), id }, { platform }));
    assert.strictEqual((await say('sam on vaughn', '[Twitch] Sam', 'vaughn-live', 'va-sam')).body.outcome, 'shown');
    assert.strictEqual((await say('pat on goodgame', 'Pat', 'goodgame', 'gg-pat')).body.outcome, 'shown');
    // A GoodGame writer whose own name starts with the label keeps it: only the label added here comes off.
    assert.strictEqual((await say('own label on goodgame', '[GoodGame] Pax', 'goodgame', 'gg-pax')).body.outcome, 'shown');
    const stored = async (text) => (await rows(text)).map((x) => [x.source_platform, x.username]);
    assert.deepStrictEqual(await stored('sam on vaughn'), [['vaughnlive', '[Twitch] Sam']]);
    assert.deepStrictEqual(await stored('pat on goodgame'), [['goodgame', '[GoodGame] Pat']]);
    assert.deepStrictEqual(await stored('own label on goodgame'), [['goodgame', '[GoodGame] [GoodGame] Pax']]);
    const shown = async (text) => (await logged(text)).map((x) => [x.platform, x.username]);
    assert.deepStrictEqual(await shown('sam on vaughn'), [['vaughnlive', '[Twitch] Sam']], 'the log shows the name whole');
    assert.deepStrictEqual(await shown('pat on goodgame'), [['goodgame', 'Pat']]);
    assert.deepStrictEqual(await shown('own label on goodgame'), [['goodgame', '[GoodGame] Pax']]);
    // Live's relay: its "[Kick] LoudFan" is LoudFan; a raw "[VIP] Fan" on Twitch is the person's own name.
    await h.db.logRelayMessage({ platform: 'kick', username: '[Kick] LoudFan', message: 'live labelled kick' });
    await h.db.logRelayMessage({ platform: 'twitch', username: '[VIP] Fan', message: 'live vip twitch' });
    assert.deepStrictEqual(await shown('live labelled kick'), [['kick', 'LoudFan']]);
    assert.deepStrictEqual(await shown('live vip twitch'), [['twitch', '[VIP] Fan']]);
    // Global's first page (server/web/pages.js) names them the same.
    const page = await h.http('GET', '/');
    assert.strictEqual(page.status, 200);
    const named = (text) => {
        const at = page.text.indexOf(`>${text}<`);
        assert.ok(at > 0, `${text} is on Global`);
        const li = page.text.lastIndexOf('<li', at);
        return (/data-relay-name="([^"]*)"/.exec(page.text.slice(li, at)) || [])[1];
    };
    assert.strictEqual(named('sam on vaughn'), '[Twitch] Sam');
    assert.strictEqual(named('pat on goodgame'), 'Pat');
    assert.strictEqual(named('own label on goodgame'), '[GoodGame] Pax');
});

t('each chat\'s state is kept for /ready, and a stopped chat leaves it', async () => {
    const st = (state, error = null) => deliver(envelope('openre.chat.status', { ...where, state, error }, { type: 'destination', id: DST }));
    assert.strictEqual((await st('reconnecting', 'Twitch closed the connection.')).body.outcome, 'noted');
    assert.deepStrictEqual({ ...h.eventsConsumer.stats.openre_chats[DST], at: null }, { platform: 'twitch', room: 'alicechan', state: 'reconnecting', error: 'Twitch closed the connection.', at: null });
    await st('stopped');
    assert.strictEqual(h.eventsConsumer.stats.openre_chats[DST], undefined);
});

t('shutdown', async () => { await h.close(); });
