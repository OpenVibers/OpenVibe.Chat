'use strict';
/**
 * The updates card in Global lists what people can use now (12-29). A line for work that is built but not turned on
 * yet ("(still off)", "behind CHAT_X", Shared's shipped.isSwitchedOff) is left out where Chat makes a row public
 * (server/chat/public-rows.js), so the first page, the history API and the browser draw the same lines:
 *   - the count and "and N more" count what is left;
 *   - a card whose every line is left out is the short card ("Updates shipped", See what shipped), no empty list;
 *   - stored cards are read by the same rule and their rows keep every commit;
 *   - the live push (`type:'update'`, all three passes) and the replay to a late joiner (deploy-notice.js broadcast,
 *     replayTo from chat-server.js's join) carry the same public card, and the row's text counts the same lines.
 *   node test/global-cards-switched-off.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { boot, suite } = require('./helpers');

const t = suite('global-cards-switched-off');
let h, db, mixedId, offId;
const commit = (i, subject) => ({ hash: String(i).padStart(40, 'a'), short: 'aaaaaaa', date: '2026-12-29T08:00:00Z', subject });
const MIXED = [
    commit(1, 'Calls: screen share for rooms (still off)'),
    commit(2, 'Rooms: pinned notes behind CHAT_PINNED_NOTES'),
    commit(3, 'Rooms: wrap long titles (#1201)'),
    commit(4, 'Global: one more choice for admins (#1240)'),
    commit(5, 'Vibe: read new answers aloud'),
    commit(6, 'Calls: keyboard focus follows Join'),
    commit(7, 'Chat: Media plane step 4b (switched off)'),
];
const OFF = [commit(8, 'Calls: new relay (still off)'), commit(9, 'Rooms: polls behind CHAT_POLLS')];
const save = (commits) => db.saveChatMessage({ message_type: 'system', is_global: true, user_id: null, username: 'OpenVibe.Updates',
    message: `🚀 ${commits.length} updates shipped: …`, metadata: { kind: 'deploy', commits, deploys: 1, first_at: '2026-12-29T08:00:00Z', updated_at: '2026-12-29T08:00:00Z' } });

// The browser's own renderer (public/web/chat.js eventOf + cardFor), run with a tiny DOM.
function browserLines(row) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.js'), 'utf8');
    const start = src.indexOf('  var EV_ICON = {');
    const end = src.indexOf('  // A card picture that does not load');
    assert.ok(start > 0 && end > start, "the page's own card renderer");
    const node = (tag, cls, text) => ({ tag, className: cls || '', textContent: text == null ? '' : String(text), children: [], attrs: {},
        appendChild(c) { this.children.push(c); return c; }, setAttribute(k, v) { this.attrs[k] = v; } });
    const ctx = vm.createContext({ el: node, document: { createElement: (tag) => node(tag) }, window: {}, setTimeout() {} });
    vm.runInContext(`${src.slice(start, end)}\nthis.eventOf = eventOf; this.cardFor = cardFor;`, ctx, { filename: 'public/web/chat.js' });
    const card = ctx.cardFor(ctx.eventOf(JSON.parse(JSON.stringify(row))));
    const body = card.children.find((c) => c.className === 'oc-ev-body');
    const list = body.children.find((c) => c.className === 'oc-ev-items');
    return { title: body.children.find((c) => c.className === 'oc-ev-title').textContent, lines: list ? list.children.map((li) => li.textContent) : null };
}
const serverLines = (html) => ({ title: (/<span class="oc-ev-title">([^<]*)</.exec(html) || [])[1],
    lines: /<ul class="oc-ev-items">/.test(html) ? [...html.match(/<ul class="oc-ev-items">[\s\S]*?<\/ul>/)[0].matchAll(/<li[^>]*>([^<]*)<\/li>/g)].map((x) => x[1]) : null });

t('boot: two stored update cards, one with every line still off', async () => {
    h = await boot();
    db = require('../server/db/database');
    mixedId = Number((await save(MIXED)).lastInsertRowid);
    offId = Number((await save(OFF)).lastInsertRowid);
});

t('the history API leaves out what is still off; the browser draws the lines the first page draws', async () => {
    const out = (await h.http('GET', '/api/chat/global/history')).body;
    const mixed = out.messages.find((m) => m.id === mixedId);
    const html = (await h.http('GET', '/')).text;
    const row = html.slice(html.indexOf(`data-id="${mixedId}"`));
    const server = serverLines(row);
    assert.deepStrictEqual(server, { title: '4 updates shipped', lines: ['Rooms: wrap long titles', 'Global: one more choice for admins', 'Vibe: read new answers aloud', 'and 1 more'] });
    assert.deepStrictEqual(browserLines(mixed), server, 'the browser and the first page give the same lines');
    assert.ok(!/still off|CHAT_PINNED_NOTES|Media plane/.test(JSON.stringify(mixed)), 'nothing switched off on the wire');
});

t('every line still off: the short card, no empty list, the same on both sides', async () => {
    const out = (await h.http('GET', '/api/chat/global/history')).body;
    const off = out.messages.find((m) => m.id === offId);
    const html = (await h.http('GET', '/')).text;
    const row = html.slice(html.indexOf(`data-id="${offId}"`), html.indexOf('</li>', html.indexOf(`data-id="${offId}"`)) + 5);
    assert.match(row, /oc-ev--deploy/, 'still a card, not the plain line');
    assert.doesNotMatch(row, /oc-ev-items|still off|CHAT_POLLS/);
    assert.deepStrictEqual(serverLines(row), { title: 'Updates shipped', lines: null });
    assert.deepStrictEqual(browserLines(off), serverLines(row));
    assert.match(row, />See what shipped</);
});

t('the stored rows keep every commit', async () => {
    for (const [id, commits] of [[mixedId, MIXED], [offId, OFF]]) {
        const stored = JSON.parse((await db.get('SELECT metadata FROM chat_messages WHERE id = ?', [id])).metadata);
        assert.deepStrictEqual(stored.commits.map((c) => c.subject), commits.map((c) => c.subject));
    }
});

// ── The live path: a release as Live's server/events/release-events.js sends it, pushed and replayed ──
const { ids } = require('openvibe-contracts');
const VISIBLE = ['Rooms: wrap long titles (#1201)', 'Global: one more choice for admins (#1240)', 'Vibe: read new answers aloud', 'Calls: keyboard focus follows Join'];
const OFF_RE = /still off|switched off|CHAT_PINNED_NOTES|CHAT_POLLS|CHAT_RELAY/;
const release = (commits) => ({
    event_id: ids.newId('event'), event_type: 'live.release.deployed', version: 1, source: 'live', timestamp: new Date().toISOString(),
    subject: { type: 'release', id: commits[0].hash },
    payload: { commits: commits.map(({ hash, short, subject, date }) => ({ hash, short, subject, date })), deployed_at: new Date().toISOString() },
});
let on, cardId;
/** The release's card, sent as the consumer sends it once committed: the three passes' timers are taken and run at once. */
async function announce(commits) {
    const { applyReleaseEvent } = require('../server/chat/deploy-notice');
    const r = await applyReleaseEvent({ db, chatServer: h.chatServer, event: release(commits), log: { log() {} } });
    assert.ok(r && typeof r.after === 'function', `announced: ${JSON.stringify(r)}`);
    const timers = [];
    const real = global.setTimeout;
    global.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; };
    try { r.after(); } finally { global.setTimeout = real; }
    assert.deepStrictEqual(timers.map((x) => x.ms), [5000, 20000, 45000], 'three passes');
    for (const x of timers) x.fn();   // the clock moved on past every pass
    return r;
}
const speak = () => db.saveChatMessage({ stream_id: null, user_id: null, anon_id: 'anon-1257', username: 'Guest', message: 'hello', message_type: 'chat', is_global: true });

t('the live push lists what people can use now, once per socket; the stored row keeps every commit', async () => {
    await speak();   // a person spoke: this release makes its own card
    on = await h.ws({ ip: '198.51.100.81' });
    on.sendJson({ type: 'join' });
    await h.settle(on);
    const commits = MIXED.map((c, i) => ({ ...c, hash: String(i + 20).padStart(40, 'b') }));
    const r = await announce(commits);
    cardId = r.detail.message_id;
    assert.strictEqual(r.outcome, 'announced');
    const f = await on.next((m) => m.type === 'update' && m.id === cardId);
    assert.deepStrictEqual(f.commits.map((c) => c.subject), VISIBLE, 'the frame lists only what is on');
    assert.doesNotMatch(JSON.stringify(f.commits), OFF_RE);
    assert.deepStrictEqual(f.fresh, commits.map((c) => c.hash), 'fresh: the release itself');
    await h.settle(on);
    assert.strictEqual(on.all.filter((m) => m.type === 'update').length, 1, 'three passes, one frame');
    const row = await db.get('SELECT message, metadata FROM chat_messages WHERE id = ?', [cardId]);
    assert.deepStrictEqual(JSON.parse(row.metadata).commits.map((c) => c.subject), MIXED.map((c) => c.subject), 'the row keeps every commit');
    assert.strictEqual(row.message, `🚀 4 updates shipped: ${VISIBLE.slice(0, 3).join(' · ')} · and 1 more`, "the row's text counts the same lines");
});

t('a late joiner gets the same card (replayTo from the join; the passes ran before it connected)', async () => {
    const late = await h.ws({ ip: '198.51.100.82' });
    late.sendJson({ type: 'join' });
    const f = await late.next((m) => m.type === 'update' && m.id === cardId, 4000);
    assert.deepStrictEqual(f.commits.map((c) => c.subject), VISIBLE);
    assert.doesNotMatch(JSON.stringify(f.commits), OFF_RE);
    late.close();
});

t('a release of only switched-off work folds in without a new line; its own card, with nobody speaking, is the short form', async () => {
    const offs = OFF.map((c, i) => ({ ...c, hash: String(i + 40).padStart(40, 'c') }));
    let r = await announce(offs);
    assert.strictEqual(r.outcome, 'folded');
    let f = await on.next((m) => m.type === 'update' && m.id === cardId && m.deploys === 2);
    assert.deepStrictEqual(f.commits.map((c) => c.subject), VISIBLE, 'the card is unchanged for people');
    assert.ok(!f.commits.some((c) => f.fresh.includes(c.hash)), "none of the release's commits is on the card");
    assert.match((await db.get('SELECT message FROM chat_messages WHERE id = ?', [cardId])).message, /^🚀 4 updates shipped: /);

    await speak();
    r = await announce(OFF.map((c, i) => ({ ...c, hash: String(i + 60).padStart(40, 'd') })));
    assert.strictEqual(r.outcome, 'announced');
    f = await on.next((m) => m.type === 'update' && m.id === r.detail.message_id);
    assert.deepStrictEqual(f.commits, [], 'nothing switched off on the wire');
    assert.doesNotMatch(JSON.stringify(f), /still off|CHAT_POLLS/);
    const row = await db.get('SELECT message, metadata FROM chat_messages WHERE id = ?', [r.detail.message_id]);
    assert.strictEqual(row.message, '🚀 Updates shipped');
    assert.strictEqual(JSON.parse(row.metadata).commits.length, 2, 'the row keeps them');
    on.close();
});

t.run();
