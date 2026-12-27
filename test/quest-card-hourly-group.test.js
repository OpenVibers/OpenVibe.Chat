'use strict';
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, suite } = require('./helpers');
const t = suite('quest-card-hourly-group');
const SECRET = 'q'.repeat(64);
let h, person, first, group;
const event = (at, who = person) => {
    const completion = `qcp_${ids.ulid()}`;
    return { event_id: ids.newId('event'), event_type: 'quest.completed', version: 1, source: 'quest', visibility: 'public',
        actor: { type: 'user', id: who }, subject: { type: 'achievement', id: `${who}~${Math.floor(Date.parse(at) / 3600000)}` }, timestamp: at,
        payload: { person: who, completion_id: completion, completed_at: at, group_id: `${who}~${Math.floor(Date.parse(at) / 3600000)}`,
            achievement: { id: completion, kind: 'quest', title: 'Go live', url: 'https://openvibe.quest/quests/go-live', image: null, rewards: ['25 XP', 'Badge: On air'] } } };
};
const deliver = (ev) => { const raw = JSON.stringify({ event: ev, seq: 1 }); return h.http('POST', '/internal/events', { raw, headers: { 'Content-Type': 'application/json', ...signDeliveryHeaders(raw, SECRET) } }); };
t('first completion creates one global announcement and replay does not add another', async () => {
    h = await boot({ env: { CHAT_EVENTS_SECRET: SECRET, EVENTS_URL: '' } });
    person = ids.newId('user'); h.addUser('quester', { subject_id: person }); await h.ctx.sync();
    const at = new Date().toISOString(); group = `${person}~${Math.floor(Date.parse(at) / 3600000)}`;
    first = event(at);
    const response = await deliver(first);
    assert.strictEqual(response.status, 200, response.text);
    assert.strictEqual(response.body.outcome, 'announced', response.text);
    assert.strictEqual((await deliver(first)).body.duplicate, true);
});
t('more quests in that hour update the same row and preserve the canonical reply reference', async () => {
    const before = await h.db.get('SELECT * FROM chat_messages WHERE achievement_group = ?', [group]);
    const response = await deliver(event(first.timestamp));
    assert.strictEqual(response.body.outcome, 'folded', response.text);
    const rows = await h.db.all('SELECT * FROM chat_messages WHERE achievement_group = ?', [group]);
    assert.strictEqual(rows.length, 1); assert.strictEqual(rows[0].id, before.id);
    const card = JSON.parse(rows[0].metadata).card;
    assert.strictEqual(card.achievements.length, 2);
    assert.strictEqual(card.id, `f:quest:achievement:${group}`);
    assert.strictEqual(rows[0].is_global, 1);
    const projected = require('../server/chat/public-rows').sanitizePublicMetadata(rows[0].metadata);
    assert.strictEqual(projected.card.id, card.id, 'public history retains the canonical discussion ref');
    assert.strictEqual(projected.card.achievements.length, 2);
    const view = require('../server/web/event-cards');
    const html = view.cardHtml(view.eventOf({ ...rows[0], metadata: JSON.stringify(projected) }));
    assert.ok(html.includes('data-ov-achievement-card'), 'Global server rendering uses the Shared card host');
    assert.ok(html.includes('Go live'), 'quest details survive server rendering');
    const later = new Date(Date.parse(first.timestamp) + 3600000).toISOString();
    assert.strictEqual((await deliver(event(later))).body.outcome, 'announced');
    assert.strictEqual((await h.db.all('SELECT id FROM chat_messages WHERE achievement_group IS NOT NULL')).length, 2);
});
// The browser's actual socket dispatcher, receive and replay (public/web/chat.js), run with a fake socket, rows and
// history transport. The history bodies and the fold frame are the server's own.
const vm = require('vm');
const clientSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'web', 'chat.js'), 'utf8');
const slice = (from, to) => { const a = clientSrc.indexOf(from), b = clientSrc.indexOf(to, a); assert.ok(a >= 0 && b > a, from); return clientSrc.slice(a, b); };
const cardSource = slice('  var OWN_HOST =', '  function cardFor(ev) {');
const globalSource = slice('    function forGlobal(m) {', '\n    connect();\n');
function client(latest) {
    const rows = new Map(), requests = [];
    let socket = null;
    const row = (m) => {
        const r = { id: Number(m.id), count: null, replaceWith(next) { rows.set(r.id, next); },
            querySelector(sel) { return sel === '[data-ov-achievement-card] .ovfd-post' && r.count != null ? post : null; } };
        const post = { dispatchEvent(e) { if (e.type === 'ov-achievement-data') r.count = e.detail.achievements.length; } };
        const ev = ctx.eventOf(m);
        if (ev && ev.kind === 'quest') r.count = ev.card.achievements.length;
        return r;
    };
    const ctx = vm.createContext({
        ws: null, delay: 1000, opened: true, joined: false, replay: null, replayLimit: 300, latest, live: null,
        location: { protocol: 'http:', host: '127.0.0.1' }, sessionToken: () => null, document: { hidden: true },
        clearTimeout, setTimeout: () => 0, CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
        WebSocket: class { constructor() { socket = this; } send() {} },
        resolveReplies() {}, reads: { seen() {} }, here: { ask() {}, update() {} }, liveCardNews() {}, removeIds() {},
        feed: { querySelector(sel) { const x = /^\[data-id="(\d+)"\]$/.exec(sel); return x ? rows.get(Number(x[1])) || null : null; } },
        renderGlobal: (m) => row(m), globalItem: (m) => row(m),
        append(r, id) { if (r && !rows.has(Number(id))) rows.set(Number(id), r); },
        fetch(url) {
            const after = Number(new URL(url, 'http://127.0.0.1').searchParams.get('after_id'));
            return new Promise((resolve) => requests.push({ after, respond(body) { resolve({ ok: true, json: async () => body }); } }));
        },
    });
    vm.runInContext(cardSource + globalSource, ctx, { filename: 'chat.js Global' });
    ctx.connect();
    const frame = (m) => socket.onmessage({ data: JSON.stringify(m) });
    frame({ type: 'auth' });   // a reconnect: the history read after `latest` is now in flight
    assert.strictEqual(requests.length, 1);
    return { rows, requests, frame };
}
t('fold-during-history-replay: a card that grew while the reconnect read is in flight keeps both quests', async () => {
    const who = ids.newId('user'); h.addUser('replayer', { subject_id: who }); await h.ctx.sync();
    const start = Number((await h.db.get('SELECT MAX(id) AS id FROM chat_messages')).id) || 0;
    const at = new Date(Date.now() + 3 * 3600000).toISOString(), key = `${who}~${Math.floor(Date.parse(at) / 3600000)}`;
    const read = async () => { const r = await h.http('GET', `/api/chat/global/history?after_id=${start}&limit=100`); assert.strictEqual(r.status, 200, r.text); return r.body; };
    assert.strictEqual((await deliver(event(at, who))).body.outcome, 'announced');
    const older = await read();   // the snapshot that still says one quest
    const frames = [], broadcast = h.chatServer.broadcastGlobal;
    h.chatServer.broadcastGlobal = async (f, o) => { frames.push(f); return broadcast.call(h.chatServer, f, o); };
    try { assert.strictEqual((await deliver(event(at, who))).body.outcome, 'folded'); } finally { h.chatServer.broadcastGlobal = broadcast; }
    const fold = frames.find((f) => f.type === 'quest-card');
    assert.ok(fold, 'the fold is broadcast');
    const newer = await read();
    const stored = await h.db.get('SELECT * FROM chat_messages WHERE achievement_group = ?', [key]);
    assert.strictEqual(JSON.parse(stored.metadata).card.achievements.length, 2, 'the stored row keeps both quests');
    const id = Number(stored.id);
    const meta = (body) => { const m = body.messages.find((x) => Number(x.id) === id).metadata; return typeof m === 'string' ? JSON.parse(m) : m; };
    assert.strictEqual(meta(older).card.achievements.length, 1, 'the older snapshot has one quest');
    assert.strictEqual(meta(newer).card.achievements.length, 2, 'the newer snapshot has both');
    const settled = () => new Promise(setImmediate);
    const shown = (c) => c.rows.get(id)?.count;

    const before = client(start);
    before.frame(fold);   // the live fold beats the older snapshot
    before.requests[0].respond(older);
    await settled();
    assert.strictEqual(shown(before), 2, 'a fold received before the older snapshot is applied after it');

    const after = client(start);
    after.requests[0].respond(older);
    await settled();
    assert.strictEqual(shown(after), 1);
    after.frame(fold);   // the fold after the replay updates the row on screen
    assert.strictEqual(shown(after), 2, 'a fold received after the snapshot is applied');

    const fresh = client(start);
    fresh.frame(fold);
    fresh.requests[0].respond(newer);
    await settled();
    assert.strictEqual(shown(fresh), 2, 'a snapshot that already has the fold stays at two');

    // The live queue overflows after the fold: the older snapshot may not be committed, history is read again.
    const page = (body, from) => ({ ...body, messages: body.messages.filter((m) => Number(m.id) > from) });
    const flood = client(start);
    flood.frame(fold);
    for (let i = 1; i <= 300; i++) flood.frame({ type: 'chat', is_global: true, id: id + i, message: 'live while reconnecting' });
    flood.requests[0].respond(older);
    await settled();
    assert.strictEqual(flood.requests.length, 2, 'history is read again after the overflow');
    flood.requests[1].respond(page(newer, flood.requests[1].after));
    await settled();
    assert.strictEqual(shown(flood), 2, 'an overflowing queue does not commit the older snapshot over the fold');

    const none = client(start);
    none.requests[0].respond(older);
    await settled();
    assert.strictEqual(shown(none), 1, 'with no fold the snapshot is what shows');
});
t.run(async () => { if (h) await h.close(); });
