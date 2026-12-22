'use strict';
/**
 * Element state on Chat's typed ingress (server/chat/internal-ingress.js): Live's Elements
 * (server/elements/press.js announceState) sends `element-state` to the channel's room after a press
 * moves an element's store, and the Viewer Deck on the channel page (public/js/viewer-deck.js) redraws
 * the element's state line from it. Before this the ingress refused the frame, so the deck never
 * changed until a reload.
 *
 * What is checked here:
 *   - Live's exact frame reaches a viewer in the stream room and the deck's join by channel name
 *     (`streamId: null, channel: '<username>'`, the channel offline), once per key;
 *   - the frame is closed: no account field, a real element id, a whole revision, an object of values;
 *   - the room is the channel's own: no global, all, stream or user target;
 *   - nothing is saved as chat history.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/element-state-ingress.test.js
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('element-state-ingress');
let h, streamer, viewer, streamId, room, deckRoom;
const post = (body) => h.http('POST', '/internal/chat/events', { body, token: h.serviceToken(['chat.event.publish']) });
const ELEMENT = 'el_01JF0Z8Q4V7C2K9M3N5P6R8S0T';
const KEYS = ['type', 'channel', 'element_id', 'revision', 'values', 'updated_at'];
// The frame as Live builds it: { type: 'element-state', ...payload }.
const frame = (over = {}) => ({
    type: 'element-state',
    channel: { username: 'deck-streamer', display_name: 'Deck Streamer' },
    element_id: ELEMENT, revision: 1, values: { count: 1 }, updated_at: new Date().toISOString(), ...over,
});

t('boot', async () => {
    h = await boot();
    streamer = h.addUser('deck-streamer', { role: 'streamer' });
    viewer = h.addUser('deck-viewer');
    const channelId = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channelId);
    await h.ctx.sync();
    room = await h.ws({ token: viewer.token });
    room.sendJson({ type: 'join', streamId, token: viewer.token });
    await room.next((m) => m.type === 'auth');
    deckRoom = await h.ws();
    deckRoom.sendJson({ type: 'join', streamId: null, channel: 'deck-streamer' });
    await deckRoom.next((m) => m.type === 'auth');
});

t('Live’s element-state frame reaches the channel room, once per key', async () => {
    const f = frame({ revision: 3, values: { count: 3, label: 'Lights on' } });
    const body = { key: `element-state:${ELEMENT}:3`, target: { kind: 'channel', id: streamer.id }, frame: f };
    const r = await post(body);
    assert.strictEqual(r.status, 200, r.text);
    for (const sock of [room, deckRoom]) {
        const got = await sock.next((m) => m.type === 'element-state' && m.revision === 3);
        assert.deepStrictEqual(Object.keys(got).filter((k) => k !== '__taken').sort(), [...KEYS].sort());
        assert.strictEqual(got.element_id, ELEMENT);
        assert.deepStrictEqual(got.values, { count: 3, label: 'Lights on' });
        assert.deepStrictEqual(got.channel, { username: 'deck-streamer', display_name: 'Deck Streamer' });
    }
    const again = await post(body);
    assert.strictEqual(again.status, 200, 'a retry with the same key is answered');
    await h.sleep(300);
    assert.strictEqual(deckRoom.all.filter((m) => m.type === 'element-state' && m.revision === 3).length, 1, 'and delivered once');
});

t('the frame is closed', async () => {
    const bad = [
        ['an account field', frame({ user_id: viewer.id })],
        ['an email', frame({ email: 'a@b.test' })],
        ['not an element id', frame({ element_id: '12' })],
        ['a lower-case element id', frame({ element_id: ELEMENT.toLowerCase() })],
        ['a negative revision', frame({ revision: -1 })],
        ['a fractional revision', frame({ revision: 1.5 })],
        ['values that are a list', frame({ values: [1, 2] })],
        ['no values', frame({ values: null })],
        ['a bad time', frame({ updated_at: 'yesterday' })],
        ['an extra channel field', frame({ channel: { username: 'deck-streamer', id: streamer.id } })],
        ['a channel without a name', frame({ channel: { display_name: 'Deck' } })],
    ];
    for (const [why, f] of bad) {
        const r = await post({ key: `element-state:bad:${why.replace(/[^a-z]/g, '-')}`, target: { kind: 'channel', id: streamer.id }, frame: f });
        assert.strictEqual(r.status, 400, `${why} is refused`);
    }
});

t('the room is the channel’s own', async () => {
    for (const target of [{ kind: 'global' }, { kind: 'all' }, { kind: 'stream', id: streamId }, { kind: 'user', id: viewer.id }, { kind: 'owner-streams', id: streamer.id }]) {
        const r = await post({ key: `element-state:target:${target.kind}`, target, frame: frame({ revision: 9 }) });
        assert.strictEqual(r.status, 400, `a ${target.kind} target is refused`);
    }
    await h.sleep(200);
    assert.ok(!room.all.some((m) => m.type === 'element-state' && m.revision === 9), 'nothing refused was delivered');
    assert.strictEqual((await h.db.get('SELECT COUNT(*) AS n FROM chat_messages')).n, 0, 'element state is not chat history');
});

t.run(async () => {
    if (room) room.close();
    if (deckRoom) deckRoom.close();
    if (h) await h.close();
});
