'use strict';
/**
 * The updates card in Global lists what people can use now (12-29). A line for work that is built but not turned on
 * yet ("(still off)", "behind CHAT_X", Shared's shipped.isSwitchedOff) is left out where Chat makes a row public
 * (server/chat/public-rows.js), so the first page, the history API and the browser draw the same lines:
 *   - the count and "and N more" count what is left;
 *   - a card whose every line is left out is the short card ("Updates shipped", See what shipped), no empty list;
 *   - stored cards are read by the same rule and their rows keep every commit.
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

t.run();
