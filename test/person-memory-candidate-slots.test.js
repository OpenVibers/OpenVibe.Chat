'use strict';
// Exercise the production tick and its work/no-work decisions on inert numeric
// records only. No app boot, actual chat, identity, consent, database, or model.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');

const source = fs.readFileSync(require('node:path').join(__dirname, '../server/ai/person-memory.js'), 'utf8');
const start = source.indexOf('async function processDay(');
const end = source.indexOf('\nasync function read(', start);
assert.ok(start >= 0 && end > start);
const constants = source.split('\n').filter(s => /^const (?:MAX_DAYS_PER_TICK|CANDIDATE_CHECKS) = /.test(s)).join('\n');

function fixture(states) {
    const rows = states.map((state, i) => ({ user_id: i + 1, channel_user_id: 0, period_start: '2026-01-01', last_message_id: 0, state, newest: (i + 1) * 10 }));
    const skipped = new Map(), written = new Map(), checks = [], asks = [];
    const checkedThrough = id => Math.max(skipped.get(id) || 0, written.get(id) || 0);
    const db = {
        all: async (sql, args) => {
            if (sql.includes('GROUP BY m.user_id')) {
                const literal = /LIMIT (\d+)/.exec(sql);
                const limit = literal ? Number(literal[1]) : args.at(-1);
                assert.ok(limit > 0 && limit <= 100, 'bounded candidate examination');
                checks.push(limit);
                return rows.filter(r => r.newest > checkedThrough(r.user_id)).slice(0, limit);
            }
            if (sql.includes('SELECT m.id')) {
                const r = rows.find(r => r.user_id === args[0]);
                return r.newest > args[3] ? [{ id: r.newest, fixture: r.state }] : [];
            }
            throw new Error('unexpected fixture read');
        },
        get: async () => null,
    };
    const context = {
        ENABLED: true, db, MIN_NEW_MESSAGES: 15, MAX_MESSAGES: 180,
        liveChannelOn: () => 'fixture', notesFrom: async id => ({ off: false, after: checkedThrough(id) }),
        consent: { filterRows: async (items, options = {}) => {
            if (items[0].fixture === 'unknown' && options.strict) throw new Error('fixture read unavailable');
            return items[0].fixture === 'eligible' ? items : [];
        } },
        // The existing skip receipt is represented by one inert number; no
        // actual forget call or content read is part of this fixture.
        forget: async id => skipped.set(id, rows.find(r => r.user_id === id).newest),
        hard: { leaveOut: () => [] },
        text: () => '',
        build: () => ({}),
        save: async id => { asks.push(id); written.set(id, rows.find(r => r.user_id === id).newest); return false; },
    };
    const tick = vm.runInNewContext(constants + '\n' + source.slice(start, end) + '\ntick', context);
    return { tick, rows, skipped, asks, checks };
}

test('ineligible candidates retain a receipt but do not use the two work places', async () => {
    const f = fixture(['ineligible', 'ineligible', 'eligible', 'eligible', 'eligible']);
    await f.tick();
    assert.deepEqual([...f.skipped], [[1, 10], [2, 20]]);
    assert.deepEqual(f.asks, [3, 4], 'two existing work places remain after two skips');
    assert.ok(f.checks[0] > 2);
    // The rejected numbers are not examined again; a new number can re-enter.
    f.rows[0].newest = 11;
    f.rows[0].state = 'eligible';
    await f.tick();
    assert.deepEqual(f.asks, [3, 4, 1, 5]);
    await f.tick();
    assert.deepEqual(f.asks, [3, 4, 1, 5], 'no repeat without a new receipt');
});

test('an unanswered read does not widen the pass', async () => {
    const f = fixture(['unknown', 'eligible', 'eligible']);
    await f.tick();
    assert.deepEqual(f.asks, [], 'leave later candidates for another pass');
});

test('an entirely skipped pass is bounded and the next pass can continue', async () => {
    const f = fixture([...Array(101).fill('ineligible'), 'eligible']);
    await f.tick();
    assert.equal(f.checks[0], 100);
    assert.equal(f.skipped.size, 100);
    assert.deepEqual(f.asks, []);
    await f.tick();
    assert.equal(f.skipped.size, 101);
    assert.deepEqual(f.asks, [102]);
});
