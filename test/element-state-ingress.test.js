'use strict';
/**
 * Element state on Chat's typed ingress (server/chat/internal-ingress.js): Live's Elements
 * (server/elements/press.js announceState) sends `element-state` to the channel's room after a press
 * moves an element's store, and the Viewer Deck on the channel page (Live public/js/viewer-deck.js)
 * redraws the element's state line from it. Before this the ingress refused the frame, so the deck never
 * changed until a reload.
 *
 * What is checked here:
 *   - Live's exact frame reaches the deck's own socket — opened as the deck opens it while the channel is
 *     live (`/ws/chat?stream=<id>`, no token, `{ type: 'join', streamId, channel }`) — and a signed-in
 *     viewer in the stream room, once per key;
 *   - the frame is exactly the public live.element.state@1 payload, and that contract is its bound: an
 *     ordinary store the SDK's reducer makes (a 64-entry list of long names) is over the 16 KB cap of the
 *     other frames and is delivered, and so is the largest store the contract admits;
 *   - a value is never an object (no nested account data), and the frame names the channel it reaches:
 *     another channel's name, or a channel Chat does not know, is refused;
 *   - a retry of a failed delivery (same key) asks again: an owner erased or a channel renamed meanwhile is refused,
 *     and nothing of it reaches the room or is kept for the replay;
 *   - the room is the channel's own: no global, all, stream or user target; nothing is saved;
 *   - a deck refresh whose element list is older than a frame the deck already drew ends on the newer
 *     state: the deck re-joins after every refresh and Chat hands it each element's newest frame
 *     (server/chat/element-states.js), never another channel's and never a late, older revision;
 *   - that replay arrives behind pending output (megabytes of other elements' frames) instead of being
 *     dropped, and it is empty once the reconnect window passed, once Live invalidated the channel or its
 *     owner, on a stream that is not live and after the account was erased; a late, lower revision is
 *     never kept as the newest, even after the newer frame expired.
 *
 * A refusal is checked against a later frame that does arrive, so "nothing else came" is read after
 * delivery is proven, not after a wait.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/element-state-ingress.test.js
 */
const assert = require('assert');
const sdk = require('openvibe-sdk/elements');
const { boot, suite } = require('./helpers');

const t = suite('element-state-ingress');
let h, streamer, other, viewer, streamId, room, deck;
const post = (body) => h.http('POST', '/internal/chat/events', { body, token: h.serviceToken(['chat.event.publish']) });
const ELEMENT = 'el_01JF0Z8Q4V7C2K9M3N5P6R8S0T';
const KEYS = ['type', 'channel', 'element_id', 'revision', 'values', 'updated_at'];
// The frame as Live builds it: { type: 'element-state', ...payload } (press.js announceState).
const frame = (over = {}) => ({
    type: 'element-state',
    channel: { username: 'deck-streamer', display_name: 'Deck Streamer' },
    element_id: ELEMENT, revision: 1, values: { count: 1 }, updated_at: new Date().toISOString(), ...over,
});
const toChannel = (f, key, id = streamer.id) => post({ key, target: { kind: 'channel', id }, frame: f });
const states = (sock, revision) => sock.all.filter((m) => m.type === 'element-state' && m.revision === revision);
// A frame that does arrive after the ones under test: anything they had delivered is already in `all`.
let markRevision = 1000;
async function delivered() {
    const revision = ++markRevision;
    const r = await toChannel(frame({ revision }), `element-state:${ELEMENT}:${revision}`);
    assert.strictEqual(r.status, 200, r.text);
    for (const sock of [room, deck]) await sock.next((m) => m.type === 'element-state' && m.revision === revision);
}

t('boot', async () => {
    h = await boot();
    streamer = h.addUser('deck-streamer', { role: 'streamer' });
    other = h.addUser('other-streamer', { role: 'streamer' });
    viewer = h.addUser('deck-viewer');
    const channelId = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channelId);
    await h.ctx.sync();
    room = await h.ws({ token: viewer.token });
    room.sendJson({ type: 'join', streamId, token: viewer.token });
    await room.next((m) => m.type === 'auth');
    // The deck's own socket, as viewer-deck.js connect() opens it: only while the channel is live, the
    // stream in the URL, no token, and a join naming both the stream and the channel.
    deck = await h.ws({ stream: streamId });
    deck.sendJson({ type: 'join', streamId, channel: 'deck-streamer' });
    const auth = await deck.next((m) => m.type === 'auth');
    assert.strictEqual(auth.authenticated, false, 'the deck socket is anonymous');
});

t('Live’s element-state frame reaches the deck and the stream room, once per key', async () => {
    const f = frame({ revision: 3, values: { count: 3, label: 'Lights on' } });
    const body = { key: `element-state:${ELEMENT}:3`, target: { kind: 'channel', id: streamer.id }, frame: f };
    const r = await post(body);
    assert.strictEqual(r.status, 200, r.text);
    for (const sock of [room, deck]) {
        const got = await sock.next((m) => m.type === 'element-state' && m.revision === 3);
        assert.deepStrictEqual(Object.keys(got).filter((k) => k !== '__taken').sort(), [...KEYS].sort());
        assert.strictEqual(got.element_id, ELEMENT);
        assert.deepStrictEqual(got.values, { count: 3, label: 'Lights on' });
        assert.deepStrictEqual(got.channel, { username: 'deck-streamer', display_name: 'Deck Streamer' });
    }
    const again = await post(body);
    assert.strictEqual(again.status, 200, 'a retry with the same key is answered');
    await delivered();
    for (const sock of [room, deck]) assert.strictEqual(states(sock, 3).length, 1, 'and delivered once');
});

t('an ordinary store the SDK makes is over 16 KB and still reaches the deck', async () => {
    // A wheel of 64 long entries and its past winners: two screen.state actions through the SDK's reducer.
    const names = (p) => Array.from({ length: 64 }, (_, i) => `${p} ${i} `.padEnd(200, 'x'));
    const next = sdk.reduce({ revision: 4, values: { count: 3 } }, [
        { kind: 'screen.state', key: 'entries', value: names('Entry') },
        { kind: 'screen.state', key: 'winners', value: names('Winner') },
    ]);
    assert.deepStrictEqual(next.errors, [], 'the SDK accepts the store');
    const f = frame({ revision: next.revision, values: next.values });
    assert.ok(JSON.stringify(f).length > 16384, 'the frame is over the other frames’ 16 KB cap');
    const r = await toChannel(f, `element-state:${ELEMENT}:${next.revision}`);
    assert.strictEqual(r.status, 200, r.text);
    const got = await deck.next((m) => m.type === 'element-state' && m.revision === next.revision);
    assert.deepStrictEqual(got.values, next.values);
});

t('the largest store the contract admits reaches the deck; a larger body does not', async () => {
    // 32 keys of 32 characters, each a list of 64 strings of 200 characters JSON writes six bytes each.
    const values = {};
    for (let i = 0; i < 32; i++) values[`k${String(i).padStart(2, '0')}`.padEnd(32, 'x')] = Array.from({ length: 64 }, () => '\u0000'.repeat(200));
    const f = frame({ revision: 6, values, channel: { username: 'deck-streamer', display_name: '\u0000'.repeat(80) } });
    const r = await toChannel(f, `element-state:${ELEMENT}:6`);
    assert.strictEqual(r.status, 200, r.text);
    const got = await deck.next((m) => m.type === 'element-state' && m.revision === 6, 10000);
    assert.deepStrictEqual(got.values, values);
    // One key more is over the contract (32 keys), and over the body the route reads.
    const big = { ...values, zz: values[Object.keys(values)[0]], zy: values[Object.keys(values)[0]] };
    const over = await toChannel(frame({ revision: 7, values: big }), `element-state:${ELEMENT}:7`);
    assert.strictEqual(over.status, 413, 'a store past the contract is refused before it is read');
});

t('the other event frames keep their 16 KB cap, and the large body needs the service token first', async () => {
    const r = await post({ key: 'element-state:cap:update', target: { kind: 'channel', id: streamer.id }, frame: { type: 'update', note: 'x'.repeat(17000) } });
    assert.strictEqual(r.status, 400, 'an update frame over 16 KB is refused');
    const anon = await h.http('POST', '/internal/chat/events', { body: { key: 'element-state:anon', target: { kind: 'channel', id: streamer.id }, frame: frame({ revision: 8 }) } });
    assert.strictEqual(anon.status, 401, 'no service token, no read');
    const big = await post({ key: 'element-state:other:big', target: { kind: 'channel', id: streamer.id }, frame: { type: 'update', note: 'x'.repeat(70 * 1024) } });
    assert.strictEqual(big.status, 400, 'with the token, the body is read and the frame cap answers');
});

t('the frame is the public contract: closed, no objects, no account', async () => {
    const bad = [
        ['an account field', frame({ user_id: viewer.id })],
        ['an email', frame({ email: 'a@b.test' })],
        ['a nested object of values', frame({ values: { owner: { email: 'a@b.test', id: viewer.id } } })],
        ['a list holding an object', frame({ values: { names: [{ email: 'a@b.test' }] } })],
        ['an upper-case key', frame({ values: { Count: 1 } })],
        ['a string over 200 characters', frame({ values: { label: 'x'.repeat(201) } })],
        ['a list of 65', frame({ values: { names: Array.from({ length: 65 }, () => 'a') } })],
        ['33 keys', frame({ values: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, i])) })],
        ['not an element id', frame({ element_id: '12' })],
        ['a lower-case element id', frame({ element_id: ELEMENT.toLowerCase() })],
        ['a negative revision', frame({ revision: -1 })],
        ['a fractional revision', frame({ revision: 1.5 })],
        ['values that are a list', frame({ values: [1, 2] })],
        ['no values', frame({ values: null })],
        ['a bad time', frame({ updated_at: 'yesterday' })],
        ['a time with a long fraction', frame({ updated_at: `2026-12-22T10:00:00.${'1'.repeat(40)}Z` })],
        ['no time', frame({ updated_at: undefined })],
        ['no channel', frame({ channel: undefined })],
        ['an extra channel field', frame({ channel: { username: 'deck-streamer', display_name: 'Deck', id: streamer.id } })],
        ['a channel without a name', frame({ channel: { display_name: 'Deck' } })],
    ];
    for (const [why, f] of bad) {
        const r = await toChannel(JSON.parse(JSON.stringify({ ...f, revision: f.revision === 1 ? 50 : f.revision })), `element-state:bad:${why.replace(/[^a-z0-9]/g, '-')}`);
        assert.strictEqual(r.status, 400, `${why} is refused (${r.status})`);
    }
    await delivered();
    for (const sock of [room, deck]) assert.strictEqual(states(sock, 50).length, 0, 'nothing refused was delivered');
});

t('the frame names the channel it reaches', async () => {
    // Another channel's name into this channel's room, this channel's name into another's room, a stranger.
    const wrongName = await toChannel(frame({ revision: 60, channel: { username: 'other-streamer', display_name: 'Other' } }), 'element-state:verify:name');
    assert.strictEqual(wrongName.status, 400, 'a frame naming another channel is refused');
    const wrongRoom = await toChannel(frame({ revision: 61 }), 'element-state:verify:room', other.id);
    assert.strictEqual(wrongRoom.status, 400, 'a frame sent into another channel’s room is refused');
    const unknown = await toChannel(frame({ revision: 62 }), 'element-state:verify:unknown', 987654);
    assert.strictEqual(unknown.status, 404, 'a channel Chat does not know is refused');
    const spelled = await toChannel(frame({ revision: 63, channel: { username: 'Deck-Streamer', display_name: 'Deck Streamer' } }), 'element-state:verify:case');
    assert.strictEqual(spelled.status, 200, 'the name matches whatever its letter case');
    await delivered();
    for (const sock of [room, deck]) {
        for (const revision of [60, 61, 62]) assert.strictEqual(states(sock, revision).length, 0, `revision ${revision} was not delivered`);
        assert.strictEqual(states(sock, 63).length, 1);
    }
});

t('the room is the channel’s own, and nothing is saved', async () => {
    for (const target of [{ kind: 'global' }, { kind: 'all' }, { kind: 'stream', id: streamId }, { kind: 'user', id: viewer.id }, { kind: 'owner-streams', id: streamer.id }]) {
        const r = await post({ key: `element-state:target:${target.kind}`, target, frame: frame({ revision: 9 }) });
        assert.strictEqual(r.status, 400, `a ${target.kind} target is refused`);
    }
    await delivered();
    for (const sock of [room, deck]) assert.strictEqual(states(sock, 9).length, 0, 'nothing refused was delivered');
    assert.strictEqual(Number((await h.db.get('SELECT COUNT(*) AS n FROM chat_messages')).n), 0, 'element state is not chat history');
});

t('a refresh that read an older state ends on the newer one: the deck’s re-join gets it back', async () => {
    // The deck's rule (Live public/js/viewer-deck.js updateState): a frame below the revision it holds is ignored.
    const apply = (held, f) => (Number(f.revision) < held.revision ? held : { revision: Number(f.revision), values: f.values });
    const B = 'el_01JF0Z8Q4V7C2K9M3N5P6R8S0V';
    const C = 'el_01JF0Z8Q4V7C2K9M3N5P6R8S0W';
    // Another channel's element changes too; it is never handed to this channel's room.
    const elsewhere = await toChannel(frame({ element_id: C, revision: 1, channel: { username: 'other-streamer', display_name: 'Other' } }), `element-state:${C}:1`, other.id);
    assert.strictEqual(elsewhere.status, 200, elsewhere.text);
    let held = { revision: 0, values: {} };
    for (const revision of [2, 3]) {
        assert.strictEqual((await toChannel(frame({ element_id: B, revision, values: { count: revision } }), `element-state:${B}:${revision}`)).status, 200);
        held = apply(held, await deck.next((m) => m.type === 'element-state' && m.element_id === B && m.revision === revision));
    }
    assert.strictEqual(held.revision, 3, 'the deck drew revision 3 from the room');
    // The refresh: its list was read before revision 3 committed and answers after it, and load() replaces the
    // deck's state with it. Then connect() closes the socket and opens a new one, as the real deck does.
    held = { revision: 2, values: { count: 2 } };
    const again = async () => {
        const sock = await h.ws({ stream: streamId });
        sock.sendJson({ type: 'join', streamId, channel: 'deck-streamer' });
        await sock.next((m) => m.type === 'auth');
        return sock;
    };
    const rejoined = await again();
    held = apply(held, await rejoined.next((m) => m.type === 'element-state' && m.element_id === B));
    assert.deepStrictEqual(held, { revision: 3, values: { count: 3 } }, 'the deck ends on revision 3, not the refresh’s 2');
    await h.settle(rejoined);
    assert.ok(!rejoined.all.some((m) => m.type === 'element-state' && m.element_id === C), 'another channel’s element is not handed over');
    assert.strictEqual(rejoined.all.filter((m) => m.type === 'element-state' && m.element_id === B).length, 1, 'one frame per element: its newest');
    rejoined.close();
    // Frames that arrive out of order: the newest revision is the one kept, not the last to arrive.
    for (const revision of [5, 4]) assert.strictEqual((await toChannel(frame({ element_id: B, revision, values: { count: revision } }), `element-state:${B}:${revision}`)).status, 200);
    const later = await again();
    const got = await later.next((m) => m.type === 'element-state' && m.element_id === B);
    assert.strictEqual(got.revision, 5, 'a late revision 4 does not replace revision 5');
    later.close();
});

t('pending-output-and-empty-replay', async () => {
    const { ids } = require('openvibe-contracts');
    const elementStates = require('../server/chat/element-states');
    const apply = (held, f) => (Number(f.revision) < held.revision ? held : { revision: Number(f.revision), values: f.values });
    const owner = h.addUser('deck-pending', { role: 'streamer', subject: ids.newId('user') });
    const channelId = h.addChannel(owner.id);
    const live = h.addStream(owner.id, channelId);
    const offline = h.addStream(owner.id, channelId, { is_live: 0 });
    await h.ctx.sync();
    const named = { username: 'deck-pending', display_name: 'Deck Pending' };
    const send = async (f, key = `element-state:${f.element_id}:${f.revision}`) => {
        const r = await post({ key, target: { kind: 'channel', id: owner.id }, frame: { ...f, channel: named } });
        assert.strictEqual(r.status, 200, r.text);
    };
    const join = async (stream = live) => {
        const sock = await h.ws({ stream });
        sock.sendJson({ type: 'join', streamId: stream, channel: 'deck-pending' });
        await sock.next((m) => m.type === 'auth');
        return sock;
    };
    const D = 'el_01JF0Z8Q4V7C2K9M3N5P6R8S1C';
    const kept = () => elementStates.idsFor(owner.id, h.chatServer._now()).includes(D);
    // A frame that arrives after the join: on a replay sent with the join, anything it held is already in `all`.
    let mark = 0;
    const marked = async (sock) => {
        const revision = ++mark;
        const E = `el_01JF0Z8Q4V7C2K9M3N5P6R8S${'ABCDEFGH'[mark]}E`;
        await send(frame({ element_id: E, revision, values: { n: revision } }));
        await sock.next((m) => m.type === 'element-state' && m.element_id === E && m.revision === revision);
        return sock.all.filter((m) => m.type === 'element-state' && m.element_id === D);
    };

    // Pending output: two of the largest stores the contract admits changed first, so the replay starts with ~5 MB.
    const big = {};
    for (let i = 0; i < 32; i++) big[`k${String(i).padStart(2, '0')}`.padEnd(32, 'x')] = Array.from({ length: 64 }, () => '\u0000'.repeat(200));
    const L = ['el_01JF0Z8Q4V7C2K9M3N5P6R8S1A', 'el_01JF0Z8Q4V7C2K9M3N5P6R8S1B'];
    for (const id of L) await send(frame({ element_id: id, revision: 1, values: big }));
    for (const revision of [2, 3]) await send(frame({ element_id: D, revision, values: { count: revision } }));
    // The deck drew revision 3 from the room; its refresh read revision 2 and it re-joins.
    let held = { revision: 2, values: { count: 2 } };
    const behind = await join();
    held = apply(held, await behind.next((m) => m.type === 'element-state' && m.element_id === D, 15000));
    assert.deepStrictEqual(held, { revision: 3, values: { count: 3 } }, 'revision 3 arrives behind the pending output, not dropped');
    for (const id of L) await behind.next((m) => m.type === 'element-state' && m.element_id === id, 15000);
    behind.close();

    // Past the reconnect window the replay is empty, and a late, lower revision is not kept as the newest.
    h.advance(elementStates.REPLAY_MS + 1);
    await send(frame({ element_id: D, revision: 2, values: { count: 2 } }), `element-state:${D}:2:late`);
    assert.ok(!kept(), 'nothing kept past the window, and the late revision 2 is refused');
    const late = await join();
    assert.deepStrictEqual(await marked(late), [], 'past the window the replay is empty');
    late.close();

    // Live invalidating the channel's owner, or the channel, ends the replay at once.
    const invalidate = (body) => h.http('POST', '/internal/chat/invalidate', { body, token: h.serviceToken(['chat.cache.invalidate']) });
    for (const [revision, hint] of [[4, { user: owner.id }], [5, { channel: channelId }]]) {
        await send(frame({ element_id: D, revision, values: { count: revision } }));
        const before = await join();
        assert.strictEqual((await before.next((m) => m.type === 'element-state' && m.element_id === D)).revision, revision, 'within the window the replay hands it');
        before.close();
        const r = await invalidate({ key: `element-state:invalidate:${revision}`, ...hint });
        assert.strictEqual(r.status, 200, r.text);
        assert.ok(!kept(), `invalidating ${Object.keys(hint)[0]} forgets it`);
        const after = await join();
        assert.deepStrictEqual(await marked(after), [], `after invalidating ${Object.keys(hint)[0]} the replay is empty`);
        after.close();
    }

    // A socket on a stream that is not live gets no replay: the deck listens only while the channel is live.
    await send(frame({ element_id: D, revision: 6, values: { count: 6 } }));
    assert.ok(kept());
    const off = await join(offline);
    assert.deepStrictEqual(await marked(off), [], 'a stream that is not live gets no replay');
    off.close();

    // An erased account's channel: its frames and its revisions go.
    const accountData = require('../server/chat/account-data');
    const del = { event_id: ids.newId('event'), event_type: 'network.account.deleted', version: 1, source: 'network', actor: { type: 'user', id: owner.subject_id },
        timestamp: new Date().toISOString(), visibility: 'internal', subject: { type: 'user', id: owner.subject_id },
        payload: { deletion_id: `del_${ids.ulid()}`, subject: owner.subject_id, aliases: [], requested_at: new Date().toISOString(), deleted_at: new Date().toISOString() } };
    assert.strictEqual(await accountData.apply(del, { send: async () => ({ ok: true, status: 200 }), log: { log() {} } }), 'erased');
    assert.ok(!kept(), 'an erased channel keeps nothing');
    assert.strictEqual(elementStates.frameFor(owner.id, D, h.chatServer._now()), null);
});

t('a socket that joins again and again holds one replay frame unwritten, not one per join', async () => {
    // A socket's writes leave in order and a callback fires once its write is out (ws): this one does not read, so
    // nothing is written until the test lets it. Each `join` asks for a replay; before, every join started its own
    // and a non-reading socket that re-joined k times held k frames of up to 2.4 MB each.
    const WebSocket = require('ws');
    const queue = [];   // the socket's unwritten writes, oldest first: { frame, cb }
    const sock = {
        readyState: WebSocket.OPEN,
        ping(_data, _mask, cb) { queue.push({ frame: null, cb }); },
        send(json, cb) { queue.push({ frame: JSON.parse(json), cb }); },
    };
    const unwritten = () => queue.filter((w) => w.frame).length;
    const flushOne = () => { const w = queue.shift(); w.cb(); return w.frame; };
    const ids = ['el_01JF0Z8Q4V7C2K9M3N5P6R8S2A', 'el_01JF0Z8Q4V7C2K9M3N5P6R8S2B', 'el_01JF0Z8Q4V7C2K9M3N5P6R8S2C'];
    for (const id of ids) assert.strictEqual((await toChannel(frame({ element_id: id, revision: 1 }), `element-state:${id}:1`)).status, 200);
    const client = { channelUserId: streamer.id };
    h.chatServer.clients.set(sock, client);
    try {
        const join = () => h.chatServer._replayElementStates(sock, streamer.id);
        join();
        flushOne();   // the first join's ping is out: its replay starts, and the socket stops reading
        assert.strictEqual(unwritten(), 1);
        for (let i = 0; i < 20; i++) join();
        const got = [];
        let most = unwritten();
        while (queue.length) { const f = flushOne(); if (f) got.push(f.element_id); most = Math.max(most, unwritten()); }
        assert.strictEqual(most, 1, `the socket held ${most} replay frames unwritten at once`);
        for (const id of ids) assert.ok(got.includes(id), `${id} is still handed over`);
        assert.ok(got.length <= ids.length * 2, `${got.length} frames for ${ids.length} elements and 21 joins`);
    } finally { h.chatServer.clients.delete(sock); }
});

t('a retry after a failed delivery checks the channel again: not after the owner was erased or renamed', async () => {
    // Live retries a 5xx with the same key for minutes (chat-client.js). The key stored the first check's answer, so
    // before, the retry delivered the frame without asking again: an erased account's name went to its room and was
    // kept for the replay, and a renamed channel's frame reached the room under its old name.
    const { ids } = require('openvibe-contracts');
    const elementStates = require('../server/chat/element-states');
    const accountData = require('../server/chat/account-data');
    const E = 'el_01JF0Z8Q4V7C2K9M3N5P6R8S3A';
    const cases = [
        ['erased', 'deck-erased', 400, async (owner) => {
            const del = { event_id: ids.newId('event'), event_type: 'network.account.deleted', version: 1, source: 'network', actor: { type: 'user', id: owner.subject_id },
                timestamp: new Date().toISOString(), visibility: 'internal', subject: { type: 'user', id: owner.subject_id },
                payload: { deletion_id: `del_${ids.ulid()}`, subject: owner.subject_id, aliases: [], requested_at: new Date().toISOString(), deleted_at: new Date().toISOString() } };
            assert.strictEqual(await accountData.apply(del, { send: async () => ({ ok: true, status: 200 }), log: { log() {} } }), 'erased');
        }],
        ['renamed', 'deck-renamed', 400, async (owner) => {
            await h.db.run('UPDATE ctx_users SET username = ? WHERE id = ?', ['deck-renamed-now', owner.id]);
        }],
    ];
    for (const [what, name, status, change] of cases) {
        const owner = h.addUser(name, { role: 'streamer', subject: ids.newId('user') });
        h.addStream(owner.id, h.addChannel(owner.id));
        await h.ctx.sync();
        // A socket in the channel's room that stays connected through the change.
        const sock = await h.ws({ token: viewer.token });
        sock.sendJson({ type: 'join', channel: name, token: viewer.token });
        await sock.next((m) => m.type === 'auth');
        const body = { key: `element-state:${E}:${what}`, target: { kind: 'channel', id: owner.id }, frame: frame({ element_id: E, channel: { username: name, display_name: 'Owner Name' } }) };
        const broadcast = h.chatServer.broadcastToChannelRoom;
        h.chatServer.broadcastToChannelRoom = async () => { throw new Error('the socket layer failed'); };
        let first;
        try { first = await post(body); } finally { h.chatServer.broadcastToChannelRoom = broadcast; }
        assert.strictEqual(first.status, 503, 'the first delivery failed: Live retries with the same key');
        await change(owner);
        elementStates.forgetChannel(owner.id);
        const retry = await post(body);
        assert.strictEqual(retry.status, status, `after the owner was ${what}, the retry is refused (${retry.status} ${retry.text})`);
        assert.ok(!elementStates.idsFor(owner.id, h.chatServer._now()).includes(E), `nothing of the ${what} channel is kept for the replay`);
        await h.settle(sock);
        assert.ok(!sock.all.some((m) => m.type === 'element-state' && m.element_id === E), `nothing reaches the ${what} channel’s room`);
        sock.close();
    }
});

t.run(async () => {
    if (room) room.close();
    if (deck) deck.close();
    if (h) await h.close();
});
