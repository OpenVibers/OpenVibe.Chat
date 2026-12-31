'use strict';
// Delivery acknowledgements name only shown messages. Exercise the real exported
// function with a closed in-memory adapter: no server, session, database or chat.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../server/chat/dm.js'), 'utf8');
function fixture(total = 60) {
    const all = new Set(Array.from({ length: total }, (_, i) => i + 1));
    const read = new Set(), seen = new Set(), writes = [];
    const db = {
        async run(sql, args) {
            writes.push({ sql, ids: args.slice(2) });
            const ids = args.slice(2).filter(id => all.has(id));
            if (sql.trimStart().startsWith('INSERT')) {
                const before = read.size;
                if (sql.includes('SELECT MAX(')) { // the old implicit sweep of unseen older rows
                    for (const id of all) if (id <= total - 50 && ids.includes(total)) read.add(id);
                } else for (const id of ids) read.add(id);
                return { changes: read.size - before };
            }
            if (sql.trimStart().startsWith('UPDATE dm_messages SET seen_at')) {
                for (const id of ids) seen.add(id);
                return { changes: ids.length };
            }
            if (sql.trimStart().startsWith('UPDATE dm_participants SET last_read_at')) {
                for (const id of all) read.add(id);
                return { changes: 1 };
            }
            throw Error('unexpected ordinary receipt operation');
        },
        async get(_sql, args) { return { c: args.slice(2).filter(id => all.has(id)).length }; },
    };
    const module = { exports: {} };
    vm.runInNewContext(source, {
        module,
        require(name) {
            if (name === '../db/database') return db;
            if (name === '../rooms/attachments') return { tableHelpers: () => ({}) };
            return {};
        },
    }, { filename: 'dm.js' });
    return { ...module.exports, read, seen, writes };
}

const ids = (lo, hi) => Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
const plain = value => JSON.parse(JSON.stringify(value));
(async () => {
    const f = fixture();
    const newest = ids(11, 60);
    assert.deepEqual(plain(await f.readDelivered(1, 2, newest)), { accepted: newest, covered: 50 }, 'only the named newest 50 are covered');
    assert.deepEqual([...f.read].sort((a, b) => a - b), newest, 'ten older rows stay unread');
    assert.deepEqual([...f.seen].sort((a, b) => a - b), newest);
    assert.equal(f.writes.length, 2, 'one read write and one seen write');
    assert.deepEqual(plain(await f.readDelivered(1, 2, newest)), { accepted: newest, covered: 50 }, 'retry names the same page');
    assert.equal(f.read.size, 50);
    assert.deepEqual(plain(await f.readDelivered(1, 2, [])), { accepted: [], covered: 0 }, 'empty names nothing');
    assert.equal(f.writes.length, 4);
    const older = ids(1, 10);
    assert.deepEqual(plain(await f.readDelivered(1, 2, older)), { accepted: older, covered: 10 }, 'the older page is covered when named');
    assert.equal(f.read.size, 60);
    assert.equal(f.seen.size, 60);

    // An ordinary sparse acknowledged list does not consume any other receipt.
    const g = fixture();
    assert.deepEqual(plain(await g.readDelivered(1, 2, [60, 58, 58])), { accepted: [60, 58], covered: 2 });
    assert.deepEqual([...g.read].sort((a, b) => a - b), [58, 60]);
    for (const total of [49, 50, 51]) {
        const adjacent = fixture(total);
        const page = ids(Math.max(1, total - 49), total);
        assert.deepEqual(plain(await adjacent.markRead(1, 2, page)), page);
        assert.equal(total - adjacent.read.size, Math.max(0, total - 50), 'one page at the 50-row boundary');
        assert.deepEqual(plain(await adjacent.markRead(1, 2)), [], 'an explicit mark-all is unchanged');
        assert.equal(adjacent.read.size, total);
        assert.equal(adjacent.seen.size, page.length, 'mark-all does not mark unseen rows seen');
    }
    console.log('dm-read-delivered-exact: newest, older, duplicate, sparse, empty and 49/50/51 receipt controls');
})().catch(err => { console.error(err); process.exitCode = 1; });
