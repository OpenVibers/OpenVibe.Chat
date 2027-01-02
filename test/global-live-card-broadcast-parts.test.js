'use strict';
// Exercise the public card's live/ended label with invented, already-listed rows.
// No database, service, sockets, recording bytes or other people are involved.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '..', 'server/chat/live-cards.js'), 'utf8');
const t0 = Date.parse('2027-01-01T00:00:00Z');
const stamp = ms => new Date(t0 + ms).toISOString();
const first = { id: 10, managed_stream_id: 4, started_at: stamp(0), ended_at: stamp(60000), is_live: 0, unlisted: 0 };
const next = (gap, more) => ({ id: 11, managed_stream_id: 4, started_at: stamp(60000 + gap), is_live: 1, unlisted: 0, ...more });
const card = { id: 1, message_type: 'system', is_global: 1, metadata: { kind: 'live_link', thumb: 'https://example.invalid/api/thumbnails/first-10.jpg' } };
async function state(a, b) {
    let reads = 0, projected = false;
    const module = { exports: {} };
    const db = { all: async (query) => {
        if (++reads === 1) return [{ id: a.id, user_id: 1, listed: 1 }];
        if (reads === 2) { projected = /\bbroadcast_id\b/.test(query); return [a, b]; }
        return [];
    } };
    vm.runInNewContext(source, { module, require: name => {
        if (name === '../db/database') return db;
        if (name === '../live-context') return { listedSql: () => '1', isStreamListed: () => true };
        throw Error('Unexpected module: ' + name);
    } }, { filename: 'live-cards.js' });
    const result = (await module.exports.statesOf([card], t0 + 3600000)).get(1);
    return { result, projected };
}
(async () => {
    const cases = [
        ['same broadcast, resume after 40 min', { ...first, broadcast_id: '10' }, next(2400000, { broadcast_id: '10' }), true],
        ['different broadcasts, same slot ten seconds later', { ...first, broadcast_id: '10' }, next(10000, { broadcast_id: '11' }), false],
        ['same broadcast, slot value changed in projected metadata', { ...first, broadcast_id: '10' }, next(10000, { managed_stream_id: 5, broadcast_id: '10' }), true],
        ['same broadcast, numeric and textual representations', { ...first, broadcast_id: 10 }, next(2400000, { broadcast_id: '10' }), true],
        ['distinct large decimal IDs', { ...first, broadcast_id: '9007199254740992' }, next(10000, { broadcast_id: '9007199254740993' }), false],
        ['legacy records, just before 30min', first, next(1799999), true],
        ['legacy records, exactly 30min', first, next(1800000), true],
        ['legacy records, just after 30min', first, next(1800001), false],
        ['mixed IDs do not infer a different broadcast', { ...first, broadcast_id: '10' }, next(10000), false],
        ['legacy first, known unrelated second', first, next(10000, { broadcast_id: '11' }), false],
        ['legacy root, named by its resumed part ten seconds later', first, next(10000, { broadcast_id: '10' }), true],
        ['legacy root, named by its resumed part after 40 min', first, next(2400000, { broadcast_id: '10' }), true],
        ['legacy root, named by its resumed part in another slot', first, next(10000, { managed_stream_id: 5, broadcast_id: '10' }), true],
        ['legacy root, part naming another broadcast after 40 min', first, next(2400000, { broadcast_id: '9' }), false],
    ];
    for (const [label, a, b, expected] of cases) {
        const { result, projected } = await state(a, b);
        assert.equal(result.live, expected, label);
        assert.ok(projected, label + ' uses projected broadcast metadata');
        if (!expected) assert.equal(result.seconds, 60, label + ' ends at the first part');
    }
    const { result: ended } = await state({ ...first, broadcast_id: '10' }, next(2400000, { broadcast_id: '10', is_live: 0, ended_at: stamp(2520000) }));
    assert.equal(ended.live, false, 'same broadcast eventually ends');
    assert.equal(ended.seconds, 2520, 'label spans both parts, from the start to the last end');
    console.log('global-live-card-broadcast-parts: ' + (cases.length + 1) + ' synthetic public card label cases passed');
})().catch(e => { console.error(e); process.exitCode = 1; });
