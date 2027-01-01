'use strict';
// The room maintenance function's own completion point. Inert doubles only: no app, socket, credentials, DB or service.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');
const agentRoomPath = path.join(__dirname, '../server/chat/agent-room.js');
const src = fs.readFileSync(agentRoomPath, 'utf8');
const run = async ({ visibility = 'public', link = null, fail = false, hold = false, readbackFails = false, missing = false } = {}) => {
    const trace = []; let pending, release, reads = 0;
    const gate = new Promise(resolve => { release = resolve; });
    const room = { id: 42, visibility: 'private', thread_id: 'fixture' };
    const db = {
        tx: async work => { trace.push('begin'); await work(); if (hold) { pending = true; await gate; } if (fail) throw Error('fixture commit refused'); trace.push('commit'); },
        run: async () => { trace.push('write'); return { lastInsertRowid: room.id }; },
        get: async () => { if (++reads === 1) return missing ? null : room; if (readbackFails) throw Error('fixture readback refused'); return room; },
    };
    const sv = { queueOwnership: async () => {}, refsOfRooms: async () => [], flushOwnershipOutbox: async () => {} };
    const chat = { closeRoom: (id, reason) => { trace.push(['cleanup', id, reason]); } };
    // Load the entire production module with explicit inert dependencies. Nothing outside ensureRoom is invoked.
    const inert = {};
    const deps = new Map([
        ['express', inert], ['openvibe-sdk/auth', inert], ['openvibe-contracts', inert], ['../config', inert],
        ['../net/service-auth', inert], ['../live-context', inert], ['../chat/word-filter', inert], ['../prefs/stores', inert],
        ['../db/database', db], ['../web/server-views', sv], ['./chat-server', chat],
        ['./thread-ref', { uniqueThreadId: async () => 'fixture-thread', ensureRoomThreadId: async (_db, result) => result }],
    ]);
    const mod = new Module(agentRoomPath, module);
    mod.filename = agentRoomPath;
    mod.require = name => { assert.ok(deps.has(name), `unexpected dependency: ${name}`); return deps.get(name); };
    mod._compile(src, agentRoomPath);
    const { ensureRoom } = mod.exports;
    assert.equal(typeof ensureRoom, 'function');
    const work = ensureRoom('fixture', { visibility, linkSecretHash: link });
    if (hold) {
        while (!pending) await new Promise(resolve => setImmediate(resolve));
        assert.equal(trace.some(e => Array.isArray(e)), false, 'the completion hook waits for commit');
        release();
    }
    if (fail) await assert.rejects(work, /fixture commit refused/);
    else if (readbackFails) await assert.rejects(work, /fixture readback refused/);
    else assert.equal((await work).id, 42);
    return trace;
};
(async () => {
    const ordinary = await run();
    assert.ok(!ordinary.some(Array.isArray), 'unchanged public presentation needs no cleanup');
    for (const input of [{ visibility: 'private', hold: true }, { visibility: 'unlisted', link: 'fixture' }, { visibility: 'public', link: 'fixture' }]) {
        const trace = await run(input);
        assert.deepEqual(trace.filter(Array.isArray), [['cleanup', 42, 'removed']], 'one existing room cleanup after the write');
        assert.ok(trace.indexOf('commit') < trace.findIndex(Array.isArray) && trace.lastIndexOf('write') < trace.findIndex(Array.isArray));
    }
    const failed = await run({ visibility: 'private', fail: true });
    assert.ok(!failed.some(Array.isArray), 'refused commit emits nothing');
    const created = await run({ visibility: 'unlisted', missing: true });
    assert.ok(!created.some(Array.isArray), 'a new room has no previous subscriptions to end');
    const readback = await run({ visibility: 'private', readbackFails: true });
    assert.deepEqual(readback.filter(Array.isArray), [['cleanup', 42, 'removed']], 'a failed readback cannot undo a committed notification');
    // The supported service callback detaches the named room only, not an unrelated shared transport.
    const chatSrc = fs.readFileSync(path.join(__dirname, '../server/chat/chat-server.js'), 'utf8');
    const at = chatSrc.indexOf('    closeRoom(roomId,'), end = chatSrc.indexOf('\n    }', at);
    assert.ok(at >= 0 && end > at);
    const closeRoom = vm.runInNewContext(`({${chatSrc.slice(at,end+6)}}).closeRoom`);
    const target = {roomId: 42, roomSlug: 'fixture'}, other = {roomId: 43, roomSlug: 'other'};
    const notices = [];
    const inert = { clients: new Map([['first', target], ['other', other]]), sendOrCut: (...args) => notices.push(args), _afterPresence: async () => {} };
    assert.equal(closeRoom.call(inert, 42, 'removed'), 1);
    assert.equal(target.roomId, null); assert.equal(other.roomId, 43);
    assert.equal(notices.length, 1); assert.equal(notices[0][0], 'first');
    assert.equal(closeRoom.call(inert, 42, 'removed'), 0, 'repeating cleanup after detach is inert');
    console.log('agent-room-cleanup: unchanged, committed, held, refused, readback, new room and inert room-only cleanup passed');
})().catch(e => { console.error(e); process.exitCode = 1; });
