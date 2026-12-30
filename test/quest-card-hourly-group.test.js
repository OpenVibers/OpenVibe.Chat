'use strict';
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, suite } = require('./helpers');
const t = suite('quest-card-hourly-group');
const SECRET = 'q'.repeat(64);
let h, person, first, group;
const event = (at, who = person, title = 'Go live', rewards = ['25 XP', 'Badge: On air']) => {
    const completion = `qcp_${ids.ulid()}`;
    return { event_id: ids.newId('event'), event_type: 'quest.completed', version: 1, source: 'quest', visibility: 'public',
        actor: { type: 'user', id: who }, subject: { type: 'achievement', id: `${who}~${Math.floor(Date.parse(at) / 3600000)}` }, timestamp: at,
        payload: { person: who, completion_id: completion, completed_at: at, group_id: `${who}~${Math.floor(Date.parse(at) / 3600000)}`,
            achievement: { id: completion, kind: 'quest', title, url: 'https://openvibe.quest/quests/' + title.toLowerCase().replace(/[^a-z0-9]+/g, '-'), image: null, rewards } } };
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
const fs = require('fs');
const clientSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'web', 'chat.js'), 'utf8');
const slice = (from, to) => { const a = clientSrc.indexOf(from), b = clientSrc.indexOf(to, a); assert.ok(a >= 0 && b > a, from); return clientSrc.slice(a, b); };
const cardSource = slice('  var OWN_HOST =', '  function cardFor(ev) {');
// From the page's identity (#1182 put setBox/confirmIdentity before forGlobal; the auth frame calls them) to connect().
const globalSource = slice('    var pageMe = Number(cfg.me) || null;', '\n    connect();\n');
// A row as chat.js builds it: the card host keeps the card it was given (data-ov-achievement-card); once Shared has
// drawn it (`enhanced`), the drawn card (.ovfd-post) takes updates through ov-achievement-data and shows one row per
// quest (its title and link, as Shared draws them). `count` is what shows. `draw` builds the rows instead (sharedPage).
// `compact` rows are Shared's from 4.552: one link per quest that says its completion, rewards as one line of words.
let compact = false;
function client(latest, { enhanced = true, draw = null, CustomEvent: Custom = null } = {}) {
    const rows = new Map(), requests = [];
    let socket = null;
    const row = (m) => draw ? draw(m, ctx.eventOf) : fakeRow(m);
    const fakeRow = (m) => {
        const ev = ctx.eventOf(m);
        const quest = ev && ev.kind === 'quest';
        const r = { id: Number(m.id), items: quest ? ev.card.achievements : [], get count() { return quest ? this.items.length : null; }, replaceWith(next) { rows.set(r.id, next); },
            querySelector(sel) {
                if (sel === '[data-ov-achievement-card]') return host;
                return sel === '[data-ov-achievement-card] .ovfd-post' && host && enhanced ? post : null;
            } };
        const post = { dispatchEvent(e) { if (e.type === 'ov-achievement-data') r.items = e.detail.achievements; },
            querySelectorAll(sel) {
                if (sel !== '.ovfd-achievement-item') return [];
                if (compact) return r.items.map((a) => ({ getAttribute: (n) => n === 'data-ov-achievement-id' ? a.id : null,
                    querySelector: (s) => s === '.ovfd-achievement-info > b' ? { textContent: a.title } : s === '.ovfd-achievement-try' ? { getAttribute: () => null } : null, querySelectorAll: () => [] }));
                return r.items.map((a) => ({ getAttribute: () => null, querySelector: (s) => s === '.ovfd-achievement-info > b' ? { textContent: a.title } : s === '.ovfd-achievement-try' ? { getAttribute: () => new URL(a.url).href } : null,
                    querySelectorAll: (s) => s === '.ovfd-achievement-rewards > li' ? (a.rewards || []).map((x) => ({ textContent: x })) : [] }));
            } };
        const host = quest ? { attr: JSON.stringify(ev.card), getAttribute() { return this.attr; }, setAttribute(_, v) { this.attr = v; },
            querySelector(sel) { return sel === '.ovfd-post' && enhanced ? post : null; } } : null;
        return r;
    };
    const ctx = vm.createContext({
        ws: null, delay: 1000, opened: true, joined: false, replay: null, replayLimit: 300, latest, live: null,
        location: { protocol: 'http:', host: '127.0.0.1' }, sessionToken: () => null,
        cfg: {}, form: null, input: null, document: { hidden: true, querySelector: () => null, getElementById: () => null },   // a guest's page, no box (#1169)
        URL, clearTimeout, setTimeout: () => 0, CustomEvent: Custom || class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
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

    compact = true;
    try {
        const small = client(start);
        small.requests[0].respond(older);
        await settled();
        assert.strictEqual(shown(small), 1);
        small.frame(fold);
        assert.strictEqual(shown(small), 2, 'a card of one-line rows grows by the completion each row names');
        const other = client(start);
        other.requests[0].respond(older);
        await settled();
        other.rows.get(id).items = [{ ...meta(older).card.achievements[0], id: 'a-completion-chat-has-not-folded' }];
        other.frame(fold);
        assert.strictEqual(shown(other), 1, 'a row this copy lacks is never replaced');
    } finally { compact = false; }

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
t('older-fold-cannot-shrink-newer-history: a fold older than the card on screen leaves it as it is', async () => {
    const who = ids.newId('user'); h.addUser('shrinker', { subject_id: who }); await h.ctx.sync();
    const start = Number((await h.db.get('SELECT MAX(id) AS id FROM chat_messages')).id) || 0;
    const at = new Date(Date.now() + 5 * 3600000).toISOString(), key = `${who}~${Math.floor(Date.parse(at) / 3600000)}`;
    const read = async () => { const r = await h.http('GET', `/api/chat/global/history?after_id=${start}&limit=100`); assert.strictEqual(r.status, 200, r.text); return r.body; };
    const frames = [], broadcast = h.chatServer.broadcastGlobal;
    h.chatServer.broadcastGlobal = async (f, o) => { frames.push(f); return broadcast.call(h.chatServer, f, o); };
    let snapA;
    try {
        assert.strictEqual((await deliver(event(at, who))).body.outcome, 'announced');      // A
        snapA = await read();
        assert.strictEqual((await deliver(event(at, who))).body.outcome, 'folded');         // A, B
        assert.strictEqual((await deliver(event(at, who))).body.outcome, 'folded');         // A, B, C
    } finally { h.chatServer.broadcastGlobal = broadcast; }
    const [foldAB, foldABC] = frames.filter((f) => f.type === 'quest-card');
    const snapshot = await read();   // the later, authoritative history: all three
    const id = Number((await h.db.get('SELECT id FROM chat_messages WHERE achievement_group = ?', [key])).id);
    const count = (body) => { const m = body.messages.find((x) => Number(x.id) === id).metadata; return (typeof m === 'string' ? JSON.parse(m) : m).card.achievements.length; };
    assert.strictEqual(count(snapshot), 3, 'snapshotCount');
    assert.strictEqual(foldAB.metadata.card.achievements.length, 2, 'foldCount');
    assert.strictEqual(foldABC.metadata.card.achievements.length, 3);
    const settled = () => new Promise(setImmediate);
    const shown = (c) => c.rows.get(id)?.count;

    // The fold [A,B] waits in the replay queue; the history read that answers is already [A,B,C].
    const queued = client(start);
    queued.frame(foldAB);
    queued.requests[0].respond(snapshot);
    await settled();
    assert.strictEqual(shown(queued), 3, 'shownAfterReplay: the queued older fold does not shrink the newer snapshot');

    // No replay: the folds arrive out of order (the second broadcast overtook the first).
    const live = client(start);
    live.requests[0].respond(snapA);
    await settled();
    assert.strictEqual(shown(live), 1);
    live.frame(foldABC);
    assert.strictEqual(shown(live), 3, 'a fold with more quests still grows the card');
    live.frame(foldAB);
    assert.strictEqual(shown(live), 3, 'a fold broadcast behind a later one does not shrink it');
    live.frame(foldABC);
    assert.strictEqual(shown(live), 3, 'the same fold twice changes nothing');

    // Before Shared has drawn the card, a fold replaces the row: an older one must not replace a newer row either.
    const plain = client(start, { enhanced: false });
    plain.frame(foldAB);
    plain.requests[0].respond(snapshot);
    await settled();
    assert.strictEqual(shown(plain), 3, 'an undrawn card is not replaced by an older fold');
    const grow = client(start, { enhanced: false });
    grow.requests[0].respond(snapA);
    await settled();
    grow.frame(foldAB);
    assert.strictEqual(shown(grow), 2, 'an undrawn card is replaced by a fold with more quests');
});
// Shared's drawn card in a linkedom page. Shared changes it by two paths: ov-achievement-data (Chat's fold) replaces its
// list, and its own event stream (quest.completed for the group) and Network's read grow it without Chat. The pinned
// Shared's real ov-home.js is used once it has enhanceAchievements (4.550.0); before that pin, a stand-in with those two
// paths and its rows (.ovfd-post > .ovfd-achievement-item > .ovfd-achievement-info > b, a.ovfd-achievement-try).
function sharedPage() {
    const { parseHTML } = require('linkedom');
    const { window, document } = parseHTML('<!doctype html><html><body></body></html>');
    const location = new URL('https://openvibe.chat/');
    const timers = [], streams = [];
    const later = (f) => { timers.push(f); return timers.length; };
    class EventSource { constructor(url) { this.url = url; streams.push(this); } addEventListener() {} close() {} }
    const fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });   // Network and Community down: the card stays as drawn
    // linkedom's window reads through to this process's globals: the page's own names live in `own`, never on it.
    const own = { document, location, EventSource, fetch, setTimeout: later, clearTimeout() {}, requestAnimationFrame: () => 0,
        addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }),
        localStorage: { getItem: () => null, setItem() {} } };
    const win = new Proxy(own, { get: (o, k) => (k in o ? o[k] : window[k]), set: (o, k, v) => { o[k] = v; return true; } });
    own.window = win;
    let home = null;
    const src = fs.readFileSync(require('path').join(require('path').dirname(require.resolve('openvibe-shared/package.json')), 'ov-home.js'), 'utf8');
    if (/function enhanceAchievements\b/.test(src)) {   // a Shared that has it must load here: no quiet fall back to the stand-in
        const names = ['window', 'document', 'location', 'setTimeout', 'clearTimeout', 'fetch', 'EventSource', 'Element', 'HTMLElement', 'Node', 'Event', 'CustomEvent', 'requestAnimationFrame', 'matchMedia', 'localStorage', 'addEventListener'];
        new Function(...names, src)(...names.map((n) => win[n]));
        home = own.OpenVibeHome;
        assert.strictEqual(typeof home?.enhanceAchievements, 'function', 'the pinned Shared exposes enhanceAchievements');
    }
    // The timers queued so far, once (the card's first read and its stream): a retry it queues again waits for the next flush.
    const flush = () => { for (const f of timers.splice(0)) { try { f(); } catch (e) { /* a failed read is Shared's to retry */ } } };
    const standIns = [];
    // Shared 4.553.0 (#1289) draws a row's rewards as one line, "25 XP · On air badge" (ov-home.js achievementReward).
    const reward = (x) => { const w = String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, 160); return /^Badge: /i.test(w) ? `${w.slice(7)} badge` : w; };
    const draw = (host) => {
        if (home) { home.enhanceAchievements(host.parentNode); flush(); return; }
        const c = JSON.parse(host.getAttribute('data-ov-achievement-card'));
        const post = document.createElement('article'); post.className = 'ovfd-post ovfd-achievement-card';
        const list = document.createElement('div'); list.className = 'ovfd-achievement-list'; post.appendChild(list);
        const paint = () => {
            list.textContent = '';
            for (const a of c.achievements) {
                const item = document.createElement('div'); item.className = 'ovfd-achievement-item';
                const info = document.createElement('div'); info.className = 'ovfd-achievement-info';
                const b = document.createElement('b'); b.textContent = a.title; info.appendChild(b);
                const words = (a.rewards || []).slice(0, 8).map(reward).filter(Boolean).join(' · ');
                if (words) { const rewards = document.createElement('small'); rewards.className = 'ovfd-achievement-rewards'; rewards.textContent = words; info.appendChild(rewards); }
                const link = document.createElement('a'); link.className = 'ovfd-achievement-try'; link.href = new URL(a.url).href; info.appendChild(link);
                item.appendChild(info); list.appendChild(item);
            }
        };
        post.addEventListener('ov-achievement-data', (e) => { if (e.detail?.id === c.id && Array.isArray(e.detail.achievements)) { c.achievements = e.detail.achievements.slice(0, 100); paint(); } });
        standIns.push({ id: c.id, grow(a) { if (!c.achievements.some((x) => x.id === a.id)) { c.achievements.push(a); paint(); } } });
        paint(); host.dataset.ovAchievementReady = '1'; host.replaceChildren(post);
    };
    // What Shared's stream says (openvibe.events/realtime/stream?topics=…quest.completed).
    const stream = (ev) => {
        if (home) { assert.ok(streams.length, 'Shared follows the event stream'); streams.forEach((s) => s.onmessage({ data: JSON.stringify({ event: ev }) })); return; }
        standIns.filter((x) => x.id === `f:quest:achievement:${ev.payload.group_id}`).forEach((x) => x.grow(ev.payload.achievement));
    };
    // A Global row as chat.js draws it (cardFor): the row, the card host with the card it was given, then Shared draws it.
    const row = (m, eventOf) => {
        const r = document.createElement('div'); r.setAttribute('data-id', String(m.id));
        const ev = eventOf(m);
        if (ev && ev.kind === 'quest') { const host = document.createElement('div'); host.setAttribute('data-ov-achievement-card', JSON.stringify(ev.card)); r.appendChild(host); document.body.appendChild(r); draw(host); }
        return r;
    };
    const titles = (r) => [...(r ? r.querySelectorAll('.ovfd-achievement-item .ovfd-achievement-info > b') : [])].map((b) => b.textContent);
    const rewards = (r) => [...(r ? r.querySelectorAll('.ovfd-achievement-item') : [])].map((x) => x.querySelector('.ovfd-achievement-rewards')?.textContent || '');
    return { real: !!home, row, stream, titles, rewards, CustomEvent: window.CustomEvent };
}
t('shared-grew-the-card: a late fold cannot hide a quest Shared\'s own stream added to the card on screen', async () => {
    const who = ids.newId('user'); h.addUser('streamed', { subject_id: who }); await h.ctx.sync();
    const start = Number((await h.db.get('SELECT MAX(id) AS id FROM chat_messages')).id) || 0;
    const at = new Date(Date.now() + 7 * 3600000).toISOString(), key = `${who}~${Math.floor(Date.parse(at) / 3600000)}`;
    const read = async () => { const r = await h.http('GET', `/api/chat/global/history?after_id=${start}&limit=100`); assert.strictEqual(r.status, 200, r.text); return r.body; };
    const frames = [], broadcast = h.chatServer.broadcastGlobal;
    h.chatServer.broadcastGlobal = async (f, o) => { frames.push(f); return broadcast.call(h.chatServer, f, o); };
    const [A, B, C, D, E] = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'].map((title) => event(at, who, title));
    let snapA;
    try {
        assert.strictEqual((await deliver(A)).body.outcome, 'announced');
        snapA = await read();
        for (const ev of [B, D, C, E]) assert.strictEqual((await deliver(ev)).body.outcome, 'folded');   // Chat folds D before C
    } finally { h.chatServer.broadcastGlobal = broadcast; }
    const folds = frames.filter((f) => f.type === 'quest-card');
    const [foldAB, foldABD, foldABDC, foldABDCE] = folds;
    assert.deepStrictEqual(folds.map((f) => f.metadata.card.achievements.map((a) => a.title).join('')), ['AlphaBravo', 'AlphaBravoDelta', 'AlphaBravoDeltaCharlie', 'AlphaBravoDeltaCharlieEcho']);
    const id = Number((await h.db.get('SELECT id FROM chat_messages WHERE achievement_group = ?', [key])).id);
    const settled = () => new Promise(setImmediate);

    // The reviewer's order: history drew A; Shared's stream added B and C while the host still says A; Chat's fold AB is late.
    const page = sharedPage();
    const c = client(start, { draw: page.row, CustomEvent: page.CustomEvent });
    c.requests[0].respond(snapA);
    await settled();
    const shown = () => page.titles(c.rows.get(id));
    assert.deepStrictEqual(shown(), ['Alpha'], `Shared (${page.real ? 'the pinned ov-home.js' : 'stand-in'}) drew the history card`);
    page.stream(B); page.stream(C);
    assert.deepStrictEqual(shown(), ['Alpha', 'Bravo', 'Charlie'], 'Shared grew the card from its own stream');
    c.frame(foldAB);
    assert.deepStrictEqual(shown(), ['Alpha', 'Bravo', 'Charlie'], 'shownAfterLateFold: the late fold AB does not hide Charlie');
    // Chat folded Delta before Charlie: this copy has more quests but not Charlie, so it is not sent either.
    c.frame(foldABD);
    assert.deepStrictEqual(shown(), ['Alpha', 'Bravo', 'Charlie'], 'a fold without a quest on screen does not replace the list');
    // Chat's next fold has every quest on screen and more: it is applied.
    c.frame(foldABDC);
    assert.deepStrictEqual(shown(), ['Alpha', 'Bravo', 'Delta', 'Charlie'], 'a fold with all of the card and more grows it');
    c.frame(foldAB); c.frame(foldABDC);
    assert.strictEqual(shown().length, 4, 'an older fold, or the same one again, changes nothing');
    page.stream(E);
    assert.strictEqual(shown().length, 5, 'Shared grows it again');
    c.frame(foldABDCE);
    assert.deepStrictEqual(shown(), ['Alpha', 'Bravo', 'Delta', 'Charlie', 'Echo'], 'the fold that matches the card on screen changes nothing');
});
// The review of 13da0185: Shared added C, a second completion of B's quest (the same title and link, its own id and
// reward). Chat's late fold ABD has B but not C: matched by title and link it replaced C with B, and C's reward was gone.
t('same-label-distinct-completion: a fold that has B is not taken for the C Shared drew with B\'s title and link', async () => {
    const who = ids.newId('user'); h.addUser('twice', { subject_id: who }); await h.ctx.sync();
    const start = Number((await h.db.get('SELECT MAX(id) AS id FROM chat_messages')).id) || 0;
    const at = new Date(Date.now() + 9 * 3600000).toISOString(), key = `${who}~${Math.floor(Date.parse(at) / 3600000)}`;
    const read = async () => { const r = await h.http('GET', `/api/chat/global/history?after_id=${start}&limit=100`); assert.strictEqual(r.status, 200, r.text); return r.body; };
    const frames = [], broadcast = h.chatServer.broadcastGlobal;
    h.chatServer.broadcastGlobal = async (f, o) => { frames.push(f); return broadcast.call(h.chatServer, f, o); };
    const A = event(at, who, 'Alpha'), B = event(at, who, 'Bravo', ['25 XP']), C = event(at, who, 'Bravo', ['50 XP']), D = event(at, who, 'Delta');
    assert.strictEqual(B.payload.achievement.url, C.payload.achievement.url, 'B and C are one quest');
    assert.notStrictEqual(B.payload.completion_id, C.payload.completion_id, 'two completions of it');
    let snapA;
    try {
        assert.strictEqual((await deliver(A)).body.outcome, 'announced');
        snapA = await read();
        for (const ev of [B, D, C]) assert.strictEqual((await deliver(ev)).body.outcome, 'folded');
    } finally { h.chatServer.broadcastGlobal = broadcast; }
    const [foldAB, foldABD, foldABDC] = frames.filter((f) => f.type === 'quest-card');
    assert.deepStrictEqual(foldABDC.metadata.card.achievements.map((a) => a.id), [A, B, D, C].map((e) => e.payload.completion_id), 'Chat keeps both completions');
    const id = Number((await h.db.get('SELECT id FROM chat_messages WHERE achievement_group = ?', [key])).id);
    const settled = () => new Promise(setImmediate);

    const page = sharedPage();
    const c = client(start, { draw: page.row, CustomEvent: page.CustomEvent });
    c.requests[0].respond(snapA);
    await settled();
    const shown = () => page.titles(c.rows.get(id)).map((t, i) => `${t}:${page.rewards(c.rows.get(id))[i]}`);
    assert.deepStrictEqual(shown(), ['Alpha:25 XP · On air badge']);
    page.stream(C);   // Shared's own stream drew C first
    assert.deepStrictEqual(shown(), ['Alpha:25 XP · On air badge', 'Bravo:50 XP']);
    c.frame(foldABD);
    assert.deepStrictEqual(shown(), ['Alpha:25 XP · On air badge', 'Bravo:50 XP'], 'the late fold ABD keeps C and its reward (it was A, Bravo:25 XP, Delta)');
    c.frame(foldAB);
    assert.deepStrictEqual(shown(), ['Alpha:25 XP · On air badge', 'Bravo:50 XP'], 'AB is neither more nor C');
    c.frame(foldABDC);
    assert.deepStrictEqual(shown(), ['Alpha:25 XP · On air badge', 'Bravo:25 XP', 'Delta:25 XP · On air badge', 'Bravo:50 XP'], 'Chat\'s authoritative ABDC shows all four');
    c.frame(foldABD);
    assert.strictEqual(shown().length, 4, 'an older fold after it changes nothing');

    // Before Shared draws the card, the row is replaced by a fold: only by one that keeps every completion it was given.
    const plain = client(start, { enhanced: false });
    plain.requests[0].respond(snapA);
    await settled();
    plain.frame(foldAB);
    assert.deepStrictEqual(Array.from(plain.rows.get(id).items, (a) => a.id), [A, B].map((e) => e.payload.completion_id));
    const other = JSON.parse(JSON.stringify(foldABDC));
    other.metadata.card.achievements = other.metadata.card.achievements.filter((a) => a.id !== B.payload.completion_id);   // A, D, C: three, but not B
    plain.frame(other);
    assert.deepStrictEqual(Array.from(plain.rows.get(id).items, (a) => a.id), [A, B].map((e) => e.payload.completion_id), 'a copy without B does not replace the row that has B');
    plain.frame(foldABDC);
    assert.strictEqual(plain.rows.get(id).items.length, 4, 'the copy with every completion does');
});
t('shared-before-4.550: a live quest card keeps its link and throws nothing when Shared has no enhanceAchievements', async () => {
    const { parseHTML } = require('linkedom');
    const { document } = parseHTML('<!doctype html><html><body></body></html>');
    const card = { id: `f:quest:achievement:${group}`, kind: 'quest', title: 'Finished 1 quest', actor: { name: 'quester' }, url: 'https://openvibe.quest/achievements/x',
        achievements: [{ id: 'qcp_1', kind: 'quest', title: 'Go live', url: 'https://openvibe.quest/quests/go-live', image: null, rewards: [] }] };
    const run = (home) => {
        const timers = [];
        const ctx = vm.createContext({ document, window: { OpenVibeHome: home }, setTimeout: (f) => timers.push(f),
            el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; } });
        vm.runInContext(slice('  function cardFor(ev) {', '  function evCardNoPic(') + 'this.cardFor = cardFor;', ctx, { filename: 'chat.js cardFor' });
        const row = document.createElement('div'); const host = ctx.cardFor({ kind: 'quest', card }); row.appendChild(host);
        assert.strictEqual(timers.length, 1);
        timers[0]();   // throws on the old head: OpenVibeHome.enhanceAchievements is not a function
        return { row, host };
    };
    const older = run({ home() {}, feed() {} });   // Shared 4.549.0's OpenVibeHome
    assert.strictEqual(older.host.querySelector('a').getAttribute('href'), card.url, 'the fallback link stays');
    assert.strictEqual(older.host.querySelector('a').textContent, 'quester finished 1 quest');
    assert.doesNotThrow(() => run(undefined), 'no Shared at all');
    let scope = null;
    const drawn = run({ enhanceAchievements(s) { scope = s; } });
    assert.strictEqual(scope, drawn.row, 'Shared 4.550.0 draws the card in its row');
});
// The runner refuses duplicate numbers and a file numbered below an applied one. Quest 0153 is applied, and
// main had applied up to 0165 when the reply reference landed: its migration takes the next free number, 0166.
t('reply reference migration is numbered above every migration main had applied, without duplicate numbers', async () => {
    const fs = require('fs'), path = require('path');
    const files = fs.readdirSync(path.join(__dirname, '..', 'migrations')).filter((f) => /^\d{4}_.*\.sql$/.test(f));
    assert.deepStrictEqual(files.filter(f => f.endsWith('_quest_announcement.sql')), ['0153_quest_announcement.sql']);
    assert.deepStrictEqual(files.filter(f => f.endsWith('_reply_ref.sql')), ['0166_reply_ref.sql']);
    assert.ok(files.includes('0165_media_attachment_deletes.sql'), 'main\'s highest at the merge sits below the reply reference');
    const numbers = files.map((f) => f.slice(0, 4));
    assert.deepStrictEqual(numbers.filter((n, i) => numbers.indexOf(n) !== i), [], 'no two migrations share a number');
});
t.run(async () => { if (h) await h.close(); });
