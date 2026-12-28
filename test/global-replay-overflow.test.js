'use strict';
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const src = readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.js'), 'utf8');
const start = src.indexOf('    function forGlobal(m) {');
const end = src.indexOf('    function connect() {', start);
assert.ok(start >= 0 && end > start, 'use the actual client replay functions');
const replaySource = src.slice(start, end);
const message = (id, text, embeds = []) => ({ id, type: 'chat', is_global: true, message: text, embeds });
const preview = { title: 'Meeting notes', url: 'https://example.test/notes' };
const settled = () => new Promise(setImmediate);

// Exercise the real replay with in-process stand-ins only for the history transport
// and rendered rows. Like the DOM updaters, an edit or preview has no target until
// its history row has arrived.
function harness() {
    const rows = new Map([[10, message(10, 'Already visible')]]);
    const requests = [];
    const limit = Number(src.match(/var replayLimit = (\d+);/)?.[1]);
    assert.ok(Number.isSafeInteger(limit) && limit > 0);
    const ctx = vm.createContext({
        joined: true, replay: null, replayLimit: limit, latest: 10,
        cfg: {}, form: null, input: null,   // the page's identity (#1169): drawn for nobody, no box
        clearTimeout, setTimeout, eventOf: () => null, resolveReplies: () => {}, reads: { seen() {} },
        feed: { querySelector(selector) {
            const match = /^\[data-id="(\d+)"\]$/.exec(selector);
            return match ? rows.get(Number(match[1])) || null : null;
        } },
        renderGlobal: (m) => m,
        append(m, id) { if (m && !rows.has(Number(id))) rows.set(Number(id), { ...m }); },
        applyEdit(id, m) { if (rows.has(Number(id))) rows.get(Number(id)).message = m.message; },
        updateEmbeds(id, embeds) { if (rows.has(Number(id))) rows.get(Number(id)).embeds = embeds; },
        removeIds(ids) { for (const id of ids || []) rows.delete(Number(id)); },
        fetch(url) {
            const query = new URL(url, 'http://127.0.0.1').searchParams;
            return new Promise((resolve) => requests.push({
                after: Number(query.get('after_id')),
                respond(messages, latest, complete = true) {
                    resolve({ ok: true, json: async () => ({ messages, latest_id: latest, complete, deleted_ids: [] }) });
                },
            }));
        },
    });
    vm.runInContext(replaySource, ctx, { filename: 'chat.js Global replay' });
    ctx.catchUp();
    assert.equal(requests[0].after, 10);
    const overflow = () => {
        for (let i = 0; i <= limit; i++) ctx.queueReplay(message(100 + i, 'Live while reconnecting'));
    };
    return { ctx, rows, requests, overflow };
}

for (const kind of ['edit', 'preview']) for (const when of ['queued', 'already overflowing']) {
    test(`Global keeps the ${kind} for a history row not yet rendered (${when})`, async () => {
        const { ctx, rows, requests, overflow } = harness();
        const updated = kind === 'edit' ? message(11, 'Edited message') : message(11, 'Has a preview', [preview]);
        const old = kind === 'edit' ? message(11, 'Old message') : message(11, 'Has a preview');
        const mutation = kind === 'edit' ? { type: 'chat_edited', id: 11, message: updated }
            : { type: 'chat_embeds', id: 11, embeds: [preview] };
        if (when === 'queued') ctx.queueReplay(mutation);
        overflow();
        if (when !== 'queued') ctx.queueReplay(mutation);
        assert.equal(rows.has(11), false, 'the target is not rendered while the first response is in flight');

        requests[0].respond([old], 11);
        await settled();
        assert.equal(requests.length, 2);
        // A new read from before the row sees its persisted update. A read after it
        // cannot send the same row back, just like the real after_id endpoint.
        const next = requests[1];
        next.respond(next.after < 11 ? [updated] : [], 11);
        await settled();
        const row = rows.get(11);
        assert.deepEqual([row?.message, row?.embeds], [updated.message, updated.embeds],
            'history recovery must not leave the stale version on screen');
        assert.equal(ctx.latest, 11, 'the uncommitted live tail does not move the cursor');
    });
}

test('Global can commit an earlier page that cannot contain the overflow update', async () => {
    const { ctx, rows, requests, overflow } = harness();
    overflow();
    ctx.queueReplay({ type: 'chat_embeds', id: 12, embeds: [preview] });
    requests[0].respond([message(11, 'Earlier page')], 11, false);
    await settled();
    assert.equal(requests[1].after, 11, 'an update to a later row does not throw away this page');
    requests[1].respond([message(12, 'Later page', [preview])], 12);
    await settled();
    assert.deepEqual(rows.get(12)?.embeds, [preview]);
});
