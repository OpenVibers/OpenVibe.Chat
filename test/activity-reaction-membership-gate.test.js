'use strict';
// Exercise the reaction's decision using only an injected yes/no eligibility result.
// No app, account records, queries, notifications or actual feed writes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../server/chat/activity.js'), 'utf8');
const start = source.indexOf('async function reaction(');
const end = source.indexOf('/** The reaction was taken back:', start);
assert.ok(start >= 0 && end > start, 'the reaction decision is present');

async function fixture(allowed, exists = false) {
    const checked = [], decisions = [];
    const reaction = vm.runInNewContext(`(${source.slice(start, end).trim()})`, {
        REACTIONS: ['heart'],
        samePerson: (a, b) => a === b,
        stillIn: async (id, place) => { checked.push([id, place.roomId]); return allowed; },
        db: {
            get: async () => exists ? { id: 99 } : null,
            run: async () => { decisions.push('update'); },
        },
        record: async () => { decisions.push('new'); },
        excerptOf: () => 'sample',
        console: { warn() {} },
    });
    await reaction({ room: { id: 3 }, message: { id: 4, user_id: 1, message: 'sample' }, actor: { id: 2 }, reaction: 'heart' });
    return { checked, decisions };
}

(async () => {
    for (const existing of [false, true]) {
        const yes = await fixture(true, existing);
        assert.deepEqual(yes.checked, [[1, 3]], 'the shared current-membership decision is consulted');
        assert.deepEqual(yes.decisions, [existing ? 'update' : 'new'], 'confirmed eligibility keeps the existing decision');
        const no = await fixture(false, existing);
        assert.deepEqual(no.checked, [[1, 3]]);
        assert.deepEqual(no.decisions, [], 'without confirmed eligibility no activity decision is emitted');
    }
    console.log('activity-reaction-membership-gate: current eligibility is required for both decisions');
})().catch(e => { console.error(e); process.exitCode = 1; });
