'use strict';
/**
 * The vibe-coding card (public/web/feed-view.js) draws the open turn's steps with Shared's OVFeed (plan 5.1, 12-22): the
 * same feed as Bot's robot activity. Shared's real ov-feed.js and the card run in a linkedom page; the card's
 * /api/chat/feeds/:id answer and its socket are stand-ins. Checked: steps are OVFeed rows, newest first; the same step
 * again merges into its row with ×2 and the row is the same element (nothing redrawn); a different step is a new row
 * that slides in at the top; a tool's arguments show under its row; a new prompt starts the list again.
 *   node test/feed-view-ovfeed.test.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { parseHTML } = require('linkedom');

const OVFEED = fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared/package.json')), 'ov-feed.js'), 'utf8');
const VIEW = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'feed-view.js'), 'utf8');
const ID = 'fed_01KKCNDTNGJF6J0A5T9F902Z8A';
const at = (s) => new Date(Date.now() - (60 - s) * 1000).toISOString();
const tool = (id, s, name, summary, arg) => ({ eventId: id, eventType: 'tool.call', occurredAt: at(s), summary, tool: { name, argumentsPreview: arg || null } });
const settle = () => new Promise((r) => setTimeout(r, 0));

async function page(events) {
    const { document } = parseHTML(`<!DOCTYPE html><html><head></head><body><div class="fv" data-feed="${ID}"></div></body></html>`);
    const sockets = [];
    class FakeSocket { constructor(url) { this.url = url; this.sent = []; sockets.push(this); } send(m) { this.sent.push(JSON.parse(m)); } }
    const win = {
        document, location: { protocol: 'https:', host: 'openvibe.chat' }, WebSocket: FakeSocket,
        localStorage: { getItem: () => null, setItem() {} },
        fetch: async (url) => {
            assert.equal(url, `/api/chat/feeds/${ID}?limit=40`);
            return { ok: true, json: async () => ({ feed: { id: ID, title: 'Pixel Lamp', last_event_at: at(59) }, publisher: { integrationLabel: 'Claude Code' }, events }) };
        },
        setTimeout, clearTimeout, setInterval: () => 0, Date, JSON, Math, Array, Object, String, Number, Map, Set, Error, Promise,
    };
    win.window = win; win.parent = win;
    vm.createContext(win);
    vm.runInContext(OVFEED, win, { filename: 'openvibe-shared/ov-feed.js' });
    vm.runInContext(VIEW, win, { filename: 'public/web/feed-view.js' });
    const box = document.querySelector('.fv');
    win.OpenVibeFeed.mount(box);
    await settle(); await settle();
    const ws = sockets[0];
    assert.ok(ws, 'the card follows the socket');
    ws.onopen();
    assert.deepEqual(ws.sent, [{ type: 'feed_watch', feed: ID }]);
    const push = async (event) => { ws.onmessage({ data: JSON.stringify({ type: 'feed_event', feed: ID, event }) }); await settle(); };
    const rows = () => [...box.querySelectorAll('.fv-cur .fv-steps > .ovfeed-item:not(.is-leaving)')];
    const line = (r) => `${r.querySelector('.ovfeed-who').textContent}: ${r.querySelector('.ovfeed-words').textContent}${r.querySelector('.ovfeed-count') ? ' ' + r.querySelector('.ovfeed-count').textContent : ''}`;
    return { box, push, rows, line };
}

test('the open turn\'s steps are OVFeed rows: repeats merge into a count, rows are kept, new ones slide in', async () => {
    const { box, push, rows, line } = await page([
        { eventId: 'p1', eventType: 'prompt', occurredAt: at(1), summary: 'Add a dimmer to the lamp' },
        tool('t1', 2, 'Read', 'Read lamp.js', 'src/lamp.js'),
        tool('t2', 3, 'Read', 'Read lamp.js', 'src/lamp.js'),
        { eventId: 'f1', eventType: 'file.change', occurredAt: at(4), summary: 'Editing lamp.js' },
    ]);
    assert.ok(box.querySelector('.fv-steps').classList.contains('ovfeed'), 'the steps list is mounted on OVFeed');
    assert.equal(box.querySelector('.fv-cur .fv-prompt .fv-txt').textContent, 'Add a dimmer to the lamp');
    assert.deepEqual(rows().map(line), ['File: Editing lamp.js', 'Read: Read lamp.js ×2'], 'newest first; two reads are one row');
    assert.equal(rows()[1].querySelector('.fv-arg').textContent, 'src/lamp.js', 'a tool\'s arguments under its row');
    assert.ok(rows().every((r) => !r.classList.contains('is-new')), 'what was there on load does not animate');

    const edit = rows()[0], open = box.querySelector('.fv-cur');
    await push({ eventId: 'f2', eventType: 'file.change', occurredAt: at(5), summary: 'Editing lamp.js' });
    assert.deepEqual(rows().map(line), ['File: Editing lamp.js ×2', 'Read: Read lamp.js ×2'], 'the same step again counts up');
    assert.equal(rows()[0], edit, 'the row is the same element: nothing redrawn');

    await push(tool('t3', 6, 'Bash', 'Ran the tests', 'npm test'));
    assert.deepEqual(rows().map(line), ['Bash: Ran the tests', 'File: Editing lamp.js ×2', 'Read: Read lamp.js ×2']);
    assert.ok(rows()[0].classList.contains('is-new'), 'a new step slides in');
    assert.equal(rows()[1], edit, 'older rows stay');

    await push({ eventId: 'r1', eventType: 'response', occurredAt: at(7), summary: 'The lamp dims now' });
    assert.equal(box.querySelector('.fv-cur .fv-answer .fv-txt').textContent, 'The lamp dims now');
    assert.equal(box.querySelector('.fv-cur .fv-answer').hidden, false);

    await push({ eventId: 'p2', eventType: 'prompt', occurredAt: at(8), summary: 'Now a timer' });
    assert.equal(box.querySelectorAll('.fv-turn').length, 2, 'the first turn folds above');
    assert.equal(box.querySelector('.fv-turns').lastElementChild, open, 'the open turn stays in the page, under the folded one');
    assert.equal(box.querySelector('.fv-turn:not(.fv-cur) .fv-count').textContent, '5 steps');
    assert.equal(box.querySelector('.fv-cur .fv-prompt .fv-txt').textContent, 'Now a timer');
    assert.equal(box.querySelector('.fv-cur .fv-answer').hidden, true);
    assert.equal(rows().length, 0, 'the last turn\'s steps leave the open list');
    assert.equal(box.querySelectorAll('.fv-cur .fv-steps > .ovfeed-item.is-leaving').length, 3);
    await push(tool('t4', 9, 'Read', 'Read timer.js'));
    assert.deepEqual(rows().map(line), ['Read: Read timer.js'], 'the new turn\'s list starts again');
    assert.ok(rows()[0].classList.contains('is-new'), 'its first step slides in too');
});

test('a long turn shows its newest six steps and how many came before', async () => {
    const events = [{ eventId: 'p1', eventType: 'prompt', occurredAt: at(1), summary: 'Tidy up' }];
    for (let i = 0; i < 9; i++) events.push(tool(`t${i}`, 2 + i, 'Edit', `Step ${i}`));
    const { box, rows, line } = await page(events);
    assert.deepEqual(rows().map(line), ['Edit: Step 8', 'Edit: Step 7', 'Edit: Step 6', 'Edit: Step 5', 'Edit: Step 4', 'Edit: Step 3']);
    assert.equal(box.querySelector('.fv-cur .fv-more').textContent, '3 earlier steps');
    assert.equal(box.querySelector('.fv-cur .fv-more').hidden, false);
});
