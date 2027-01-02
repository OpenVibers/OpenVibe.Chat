'use strict';
/**
 * One person, known everywhere (server/chat/linked-people.js): a Twitch, Kick or YouTube line from OpenRestream whose
 * writer linked that account on OpenVibe and shows it in chats becomes them, in the stream's room and on Global:
 *
 *   - asked in batches: the lines that come together are one request for each platform, never one a line, and a line goes
 *     out at once, its person a moment later; a known answer is not asked again within a minute
 *   - a name somebody else took over on the platform is not the person: Network is asked by the platform's id only
 *   - the switch: the event asks again at once and the lines go back to the platform's name; without the event the next
 *     line after a minute does the same
 *   - no rights from there: a moderator on OpenVibe who writes "/ban" on Twitch bans nobody; the line stays the platform's
 *   - Network away: every line as today; the switch off: Network is never asked
 */
const assert = require('assert');
const crypto = require('crypto');
const { ids } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, suite } = require('./helpers');

const t = suite('linked-people');
const SECRET = 'l'.repeat(64);
const STD = `std_${ids.ulid()}`, SES = `ses_${ids.ulid()}`, DST = `dst_${ids.ulid()}`;
const SAM = `usr_${ids.ulid()}`;
let h, linked, room, globalRoom, viewer, n = 0, seq = 0;

function deliver(event) {
    const raw = JSON.stringify({ event, seq: ++seq });
    return h.http('POST', '/internal/events', { raw, headers: { 'Content-Type': 'application/json', 'X-OpenVibe-Event-Id': event.event_id, ...signDeliveryHeaders(raw, SECRET) } });
}
const envelope = (type, payload, subject, source = 'openre') => ({ event_id: ids.newId('event'), event_type: type, version: 1, source,
    actor: { type: 'service', id: source }, timestamp: new Date().toISOString(), priority: 'low', visibility: 'internal', subject, payload });
function say(text, writer, platform = 'twitch') {
    const id = `lp-${++n}`;
    return deliver(envelope('openre.chat.message', { session_id: SES, stream_id: STD, destination_id: DST, platform, room: 'samroom', id, text,
        emotes: [], reply_to: null, born_at: new Date().toISOString(), echo: false,
        writer: { color: null, picture: null, owner: false, badges: [], ...writer } }, { type: 'chat_line', id: `${platform}:${id}` }));
}
const idOf = async (text) => Number((await h.db.get('SELECT id FROM chat_messages WHERE message = ?', [text])).id);
const person = { subject: SAM, username: 'sam', display_name: 'Sam Vibes', avatar_url: 'https://openvibe.media/o/med_01J9ANN0000000000000000AAA', proof: 'account' };
const frameFor = (id) => (m) => m.type === 'line-person' && m.ids.includes(id);

t('boot: the lines of OpenRestream and linked people switched on', async () => {
    h = await boot({ env: { CHAT_EVENTS_SECRET: SECRET, CHAT_OPENRE_LINES: 'on', CHAT_LINKED_PEOPLE: 'on' } });
    linked = require('../server/chat/linked-people');
    linked.tuning.waitMs = 150;
    const streamer = h.addUser('lpstreamer', { role: 'streamer' });
    viewer = h.addUser('lpviewer');
    const channel = h.addChannel(streamer.id);
    const streamId = h.addStream(streamer.id, channel, { managed: { id: 88, slug: 'main', title: 'Main' } });
    await h.ctx.sync();
    const s = await deliver(envelope('openre.session.started', { session_id: SES, stream_id: STD, owner: { type: 'user', id: 'usr_01J9ANN0000000000000000AAA' },
        external_refs: [{ service: 'live', type: 'managed_stream', id: '88', label: null }] }, { type: 'ingest_session', id: SES, revision: 1 }));
    assert.strictEqual(s.body.outcome, 'noted', s.text);
    room = await h.ws({ token: viewer.token, stream: streamId });
    room.sendJson({ type: 'join', streamId, token: viewer.token });
    await room.next((m) => m.type === 'auth');
    globalRoom = await h.ws();
    globalRoom.sendJson({ type: 'join' });
    await globalRoom.next((m) => m.type === 'auth');
    assert.deepStrictEqual(require('../server/events/subscriptions').topicsFor(require('../server/config')).slice(-1), ['network.identity.linked_person.changed']);
});

t('the lines that come together are one request for each platform; the line first, its person a moment later', async () => {
    h.netLinked.people.set('twitch:501', person);
    const calls = h.netLinked.calls.length;
    linked.tuning.waitMs = 60_000;   // the window stays open while the four lines come (a loaded machine is slow), then closes
    for (const [text, w, platform] of [['sam says hi', { id: '501', login: 'sam_tv', name: 'sam_tv' }], ['pat says hi', { id: '502', login: 'pat', name: 'pat' }],
        ['kim says hi', { id: '503', login: 'kim', name: 'kim' }], ['kay on kick', { id: '77', login: 'kay', name: 'kay' }, 'kick']]) {
        const r = await say(text, w, platform);
        assert.strictEqual(r.body.outcome, 'shown', r.text);
    }
    const sam = await idOf('sam says hi');
    const line = await room.next((m) => m.type === 'chat' && m.id === sam);
    assert.strictEqual(line.username, '[Twitch] sam_tv', 'the line goes out as today');
    assert.strictEqual(line.user_id, null);
    assert.ok(await room.none(frameFor(sam), 50), 'the line never waited for its person');
    assert.strictEqual(h.netLinked.calls.length, calls, 'nothing asked one line at a time');
    linked.tuning.waitMs = 150;
    await linked._flushNow();
    for (const ws of [room, globalRoom]) {
        const f = await ws.next(frameFor(sam));
        assert.deepStrictEqual(f.person, { subject: SAM, username: 'sam', display_name: 'Sam Vibes', avatar_url: person.avatar_url });
        assert.deepStrictEqual(f.as, { platform: 'twitch', name: 'sam_tv' });
    }
    const asked = h.netLinked.calls.slice(calls);
    assert.strictEqual(asked.length, 2, `one request for each platform: ${JSON.stringify(asked)}`);
    assert.deepStrictEqual(asked.find((c) => c.platform === 'twitch').accounts, [{ id: '501' }, { id: '502' }, { id: '503' }]);
    assert.deepStrictEqual(asked.find((c) => c.platform === 'kick').accounts, [{ id: '77' }]);
    for (const text of ['pat says hi', 'kim says hi', 'kay on kick']) assert.ok(await room.none(frameFor(await idOf(text)), 50), `${text}: everybody else as today`);
    // Known: the next line of each is asked about no more, and Sam's becomes Sam at once.
    await say('sam again', { id: '501', login: 'sam_tv', name: 'sam_tv' });
    await say('pat again', { id: '502', login: 'pat', name: 'pat' });
    await room.next(frameFor(await idOf('sam again')), 1000);
    assert.ok(await room.none(frameFor(await idOf('pat again')), 300));
    assert.strictEqual(h.netLinked.calls.length, calls + 2, 'known answers are kept');
});

t('a name somebody else took over on the platform is not the person', async () => {
    await say('not really sam', { id: '9001', login: 'sam_tv', name: 'sam_tv' });
    const id = await idOf('not really sam');
    assert.ok(await room.none(frameFor(id), 400));
    const c = h.netLinked.calls[h.netLinked.calls.length - 1];
    assert.deepStrictEqual(c.accounts, [{ id: '9001' }], 'asked by the platform\'s id, never by the name');
});

t('no rights from another platform: a moderator here who writes /ban on Twitch bans nobody', async () => {
    const mod = h.addUser('lpmod', { role: 'global_mod', subject: `usr_${ids.ulid()}` });
    h.netLinked.people.set('twitch:601', { subject: mod.subject_id, username: 'lpmod', display_name: null, avatar_url: null });
    const before = (await h.db.get('SELECT count(*)::int AS n FROM moderation_actions')).n;
    const r = await say('/ban lpviewer', { id: '601', login: 'lpmod', name: 'lpmod' });
    assert.strictEqual(r.body.outcome, 'shown');
    const id = await idOf('/ban lpviewer');
    await room.next(frameFor(id));
    const row = await h.db.get('SELECT user_id, source_platform, message_type FROM chat_messages WHERE id = ?', [id]);
    assert.deepStrictEqual({ ...row, user_id: row.user_id == null ? null : row.user_id }, { user_id: null, source_platform: 'twitch', message_type: 'chat' });
    assert.strictEqual((await h.db.get('SELECT count(*)::int AS n FROM moderation_actions')).n, before, 'no act');
    await say('viewer still here', { id: '502', login: 'pat', name: 'pat' });
    assert.strictEqual((await room.next((m) => m.type === 'chat' && m.message === 'viewer still here')).type, 'chat');
});

t('the switch: the event gives the lines their platform name back at once', async () => {
    const sam = await idOf('sam says hi'), again = await idOf('sam again');
    h.netLinked.people.delete('twitch:501');
    const hash = crypto.createHash('sha256').update('twitch:501').digest('hex');
    const r = await deliver(envelope('network.identity.linked_person.changed', { platform: 'twitch', account_hash: hash }, { type: 'linked_account', id: hash }, 'network'));
    assert.strictEqual(r.body.outcome, 'forgotten', r.text);
    for (const ws of [room, globalRoom]) {
        const back = await ws.next((m) => m.type === 'line-person' && m.person === null);
        assert.deepStrictEqual(back.ids.sort(), [sam, again].sort());
    }
    await say('sam off now', { id: '501', login: 'sam_tv', name: 'sam_tv' });
    assert.ok(await room.none(frameFor(await idOf('sam off now')), 400));
    const other = await deliver(envelope('network.identity.linked_person.changed', { platform: 'twitch', account_hash: hash }, { type: 'linked_account', id: hash }, 'live'));
    assert.strictEqual(other.body.outcome, 'ignored:source');
});

t('an answer on its way when the event comes is not shown: the account is asked again', async () => {
    h.netLinked.people.set('twitch:901', { ...person, subject: `usr_${ids.ulid()}`, username: 'lee' });
    h.netLinked.delayMs = 600;
    linked.tuning.waitMs = 60_000;
    try {
        await say('lee one', { id: '901', login: 'lee', name: 'lee' });
        const calls = h.netLinked.calls.length;
        const flushed = linked._flushNow();
        while (h.netLinked.calls.length === calls) await new Promise((r) => setTimeout(r, 20));   // Network has the question
        h.netLinked.people.delete('twitch:901');
        const hash = crypto.createHash('sha256').update('twitch:901').digest('hex');
        assert.strictEqual((await deliver(envelope('network.identity.linked_person.changed', { platform: 'twitch', account_hash: hash }, { type: 'linked_account', id: hash }, 'network'))).body.outcome, 'forgotten');
        await flushed;
        assert.ok(await room.none(frameFor(await idOf('lee one')), 50), 'the answer from before the switch is not shown');
        h.netLinked.delayMs = 0;
        await linked._flushNow();
        assert.deepStrictEqual(h.netLinked.calls.slice(calls).map((c) => c.accounts), [[{ id: '901' }], [{ id: '901' }]], 'asked again');
        assert.ok(await room.none(frameFor(await idOf('lee one')), 200));
    } finally { h.netLinked.delayMs = 0; linked.tuning.waitMs = 150; }
});

t('without the event, the next line after a minute asks again and the lines follow', async () => {
    h.netLinked.people.set('twitch:701', { ...person, subject: `usr_${ids.ulid()}`, username: 'jo' });
    await say('jo one', { id: '701', login: 'jo', name: 'jo' });
    await room.next(frameFor(await idOf('jo one')));
    h.netLinked.people.delete('twitch:701');
    linked.tuning.checkMs = 0;
    try {
        await say('jo two', { id: '701', login: 'jo', name: 'jo' });
        const back = await room.next((m) => m.type === 'line-person' && m.person === null);
        assert.deepStrictEqual(back.ids.sort(), [await idOf('jo one'), await idOf('jo two')].sort(), 'both go back to the platform\'s name');
    } finally { linked.tuning.checkMs = 60_000; }
});

t('rename-after-51: a change carries the account, so every line of it the page keeps follows, not only the 50 remembered', async () => {
    const rae = { ...person, subject: `usr_${ids.ulid()}`, username: 'rae', display_name: 'Rae Vibes' };
    const kit = { ...person, subject: `usr_${ids.ulid()}`, username: 'kit', display_name: 'Kit' };
    h.netLinked.people.set('twitch:511', rae);
    h.netLinked.people.set('twitch:512', kit);
    const raeIds = [], marks = new Set();
    for (let i = 1; i <= 51; i++) {
        assert.strictEqual((await say(`rae line ${i}`, { id: '511', login: 'rae_tv', name: 'rae_tv' })).body.outcome, 'shown');
        raeIds.push(await idOf(`rae line ${i}`));
        if (i === 1) marks.add((await room.next(frameFor(raeIds[0]))).account);   // known from here: the next 50 become Rae at once
    }
    await say('kit line', { id: '512', login: 'kit_tv', name: 'kit_tv' });
    const kitId = await idOf('kit line');
    const kitFrame = await room.next(frameFor(kitId));
    for (const id of raeIds.slice(1)) marks.add((await room.next(frameFor(id))).account);
    assert.strictEqual(marks.size, 1, 'each line of one account carries the same mark');
    const mark = [...marks][0];
    assert.match(mark, /^[0-9a-f]{32}$/);
    assert.notStrictEqual(mark, crypto.createHash('sha256').update('twitch:511').digest('hex').slice(0, 32), 'the mark is not the account\'s hash');
    assert.notStrictEqual(kitFrame.account, mark, 'another writer has another mark');
    h.netLinked.people.set('twitch:511', { ...rae, display_name: 'New label' });
    const hash = crypto.createHash('sha256').update('twitch:511').digest('hex');
    assert.strictEqual((await deliver(envelope('network.identity.linked_person.changed', { platform: 'twitch', account_hash: hash }, { type: 'linked_account', id: hash }, 'network'))).body.outcome, 'forgotten');
    for (const ws of [room, globalRoom]) {
        const f = await ws.next((m) => m.type === 'line-person' && m.every === true && m.person && m.person.display_name === 'New label');
        assert.strictEqual(f.account, mark, 'the change names the account, so the page reaches its 51st line back too');
        assert.deepStrictEqual(f.ids.sort((a, b) => a - b), raeIds.slice(-50).sort((a, b) => a - b), 'the ids Chat remembers: the newest 50');
        assert.deepStrictEqual(f.as, { platform: 'twitch', name: 'rae_tv' });
    }
    assert.ok(await room.none((m) => m.type === 'line-person' && m.every === true && m.account === kitFrame.account, 100), 'the other writer is left alone');
});

t('Network away: every line as today, and Chat asks again only after a minute', async () => {
    h.netLinked.down = true;
    h.netLinked.people.set('twitch:801', person);
    try {
        assert.strictEqual((await say('while away', { id: '801', login: 'al', name: 'al' })).body.outcome, 'shown');
        assert.ok(await room.none(frameFor(await idOf('while away')), 400));
        const calls = h.netLinked.calls.length;
        assert.strictEqual((await say('still away', { id: '802', login: 'bo', name: 'bo' })).body.outcome, 'shown');
        assert.ok(await room.none(frameFor(await idOf('still away')), 300));
        assert.strictEqual(h.netLinked.calls.length, calls, 'not asked again within the minute');
    } finally { h.netLinked.down = false; }
});

t('switched off (the default), Network is never asked and the event is left alone', async () => {
    const config = require('../server/config');
    linked._reset();
    config.events.linkedPeople = false;
    try {
        const calls = h.netLinked.calls.length;
        await say('off line', { id: '501', login: 'sam_tv', name: 'sam_tv' });
        assert.ok(await room.none(frameFor(await idOf('off line')), 400));
        assert.strictEqual(h.netLinked.calls.length, calls);
        const r = await deliver(envelope('network.identity.linked_person.changed', { platform: 'twitch', account_hash: 'a'.repeat(64) }, { type: 'linked_account', id: 'x' }, 'network'));
        assert.strictEqual(r.body.outcome, 'ignored:off');
        assert.ok(!require('../server/events/subscriptions').topicsFor(config).includes('network.identity.linked_person.changed'));
    } finally { config.events.linkedPeople = true; }
});

t.run(async () => { if (h && h.close) await h.close(); });
