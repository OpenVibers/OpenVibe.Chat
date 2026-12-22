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
