'use strict';
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { test } = require('node:test');

const window = {};
runInNewContext(readFileSync(require.resolve('../public/web/chat-history.js'), 'utf8'), { window });

test('Global older history advances past mixed, hidden, empty and final pages', async () => {
    const messages = [{ id: 90 }, { id: 99 }];
    const cursors = [];
    const position = { getBoundingClientRect: () => ({ top: 10 }) };
    const row = (id) => ({ dataset: { id }, ...position });
    const feed = {
        querySelector(selector) {
            const id = Number(/"(\d+)"/.exec(selector)?.[1]);
            const match = id ? messages.find((entry) => entry.id === id) : messages[0];
            return match && row(match.id);
        },
        insertBefore(message, anchor) {
            messages.splice(messages.findIndex((entry) => entry.id === anchor.dataset.id), 0, message);
        },
        addEventListener() {},
    };
    const state = {};
    const pages = [
        { messages: [{ id: 85 }, { id: 80, hidden: true }], next_before: 80, more: true },
        { messages: [{ id: 75, hidden: true }], next_before: 70, more: true },
        { messages: [{ id: 65, hidden: true }], next_before: 60, more: true },
        { messages: [], next_before: 50, more: true },
        { messages: [{ id: 40 }], next_before: 40, more: false },
    ];
    const paging = window.OvChatHistory.attach(feed, state, async (before) => {
        cursors.push(before);
        return pages.shift();
    }, (message) => message.hidden ? null : message, true, null, null, 88);
    await paging.load();
    assert.deepEqual(cursors, [88]);
    await paging.load();
    assert.deepEqual(cursors, [88, 80, 70, 60, 50]);
    assert.deepEqual(messages.map((entry) => entry.id), [40, 85, 90, 99]);
    assert.equal(state.textContent, 'The start of the chat');
    await paging.load();
    assert.equal(cursors.length, 5);
});

// A feed of ids, oldest first, that the controller reads and writes like the browser's list.
function idFeed(ids) {
    const position = { getBoundingClientRect: () => ({ top: 10 }) };
    const row = (id) => ({ dataset: { id: String(id) }, ...position });
    return {
        ids,
        querySelector(selector) {
            const id = Number(/"(\d+)"/.exec(selector)?.[1]);
            const match = id ? ids.find((entry) => entry === id) : ids[0];
            return match ? row(match) : null;
        },
        insertBefore(message, anchor) {
            ids.splice(ids.indexOf(Number(anchor.dataset.id)), 0, message.id);
        },
        addEventListener() {},
    };
}

test('Global older history pages from the first row again after the feed trims its oldest rows', async () => {
    const feed = idFeed([100, 110, 120]);
    const cursors = [];
    const pages = [
        { messages: [{ id: 98 }, { id: 97, hidden: true }], next_before: 96, more: true },
        { messages: [{ id: 109 }, { id: 105 }, { id: 99 }, { id: 98 }], next_before: 98, more: true },
    ];
    const paging = window.OvChatHistory.attach(feed, {}, async (before) => {
        cursors.push(before);
        return pages.shift();
    }, (message) => message.hidden ? null : message, true, null, null, 99);
    await paging.load();
    assert.deepEqual(cursors, [99]);
    assert.deepEqual(feed.ids, [98, 100, 110, 120]);
    // Live lines push the feed past 300 rows and append() removes the oldest ones.
    feed.ids.splice(0, 2);
    await paging.load();
    assert.deepEqual(cursors, [99, 110], 'the next page starts at the first row on screen, not below the trimmed rows');
    assert.deepEqual(feed.ids, [98, 99, 105, 109, 110, 120]);
});

test('older history advances past a dropped page when the server sends no next_before', async () => {
    const feed = idFeed([90, 99]);
    const cursors = [];
    const pages = [
        { messages: [{ id: 85, hidden: true }, { id: 80, hidden: true }], more: true },
        { messages: [{ id: 75 }], more: true },
        { messages: [{ id: 70 }], more: false },
    ];
    const paging = window.OvChatHistory.attach(feed, {}, async (before) => {
        cursors.push(before);
        return pages.shift();
    }, (message) => message.hidden ? null : message, true, null, null);
    await paging.load();
    assert.deepEqual(cursors, [90, 80], 'a page the renderer drops entirely is not fetched again');
    assert.deepEqual(feed.ids, [75, 90, 99]);
    await paging.load();
    assert.deepEqual(cursors, [90, 80, 75]);
    assert.deepEqual(feed.ids, [70, 75, 90, 99]);
});
