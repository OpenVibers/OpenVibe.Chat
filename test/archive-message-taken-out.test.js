'use strict';
// The public archive's single-message response uses only the existing public taken-out decision.
// Fictional response metadata; no service, storage, identity or real message is read.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../server/archive/api.js'), 'utf8');
const express = require('express');

async function response({ config = null, removed = false, found = null } = {}) {
    let asked = 0;
    const archive = { message: async () => found, removed: async () => { asked++; if (removed === null) throw Error('unknown'); return removed; } };
    // Use the real Express router and its actual handler, without mounting a service or performing auth/storage.
    const module = { exports: {} };
    const only = name => {
        if (name === 'express') return express;
        if (name === 'express-rate-limit') return () => (_req, _res, next) => next();
        if (name === './archive') return { createChatArchive: () => archive };
        if (name === './claims-api') return { mountRelayClaimRoutes() {} };
        if (name === '../auth/auth') return {};
        if (name === '../db/database') return {};
        // Whether a page's people said no to AI training: nobody did here (archive-ai-training.test.js tries the real one).
        if (name === 'openvibe-shared/agent-layer') return { noTraining() {} };
        if (name === './ai-training') return { pageTrains: async () => true };
        throw Error('unexpected dependency ' + name);
    };
    vm.runInNewContext(source, { module, require: only, URL, URLSearchParams, process: { env: {} } });
    const router = module.exports.createArchiveApi({ config });
    const route = router.stack.find(layer => layer.route?.path === '/messages/:id');
    assert.ok(route, 'the single-message handler is mounted');
    let status = 200, body;
    const res = { status: code => { status = code; return res; }, json: value => { body = value; } };
    await route.route.stack[0].handle({ query: {}, params: { id: 'c1' } }, res, error => { throw error; });
    return { status, body: JSON.parse(JSON.stringify(body)), asked };
}

const open = { logsOrigin: { open: true }, archivePages: { enabled: true, staffOnly: false } };

(async () => {
    const ordinary = { ok: false, error: 'Message not found in the public archive' };
    const takenOut = { ok: false, error: 'This line was taken out of the log', removed: true };
    assert.deepEqual(await response({ config: open, removed: true }), { status: 404, body: takenOut, asked: 1 });
    assert.deepEqual(await response({ removed: true }), { status: 404, body: ordinary, asked: 0 });
    assert.deepEqual(await response({ config: { ...open, logsOrigin: { open: false } }, removed: true }), { status: 404, body: ordinary, asked: 0 });
    assert.deepEqual(await response({ config: { ...open, archivePages: { enabled: true, staffOnly: true } }, removed: true }), { status: 404, body: ordinary, asked: 0 });
    assert.deepEqual(await response({ config: { ...open, archivePages: { enabled: false, staffOnly: false } }, removed: true }), { status: 404, body: ordinary, asked: 0 });
    assert.deepEqual(await response({ config: open, removed: null }), { status: 404, body: ordinary, asked: 1 });
    assert.deepEqual(await response({ config: open, removed: false }), { status: 404, body: ordinary, asked: 1 });
    const found = { message: { ref: 'c1', text: 'Sample public line' }, before: [], after: [] };
    assert.deepEqual(await response({ config: open, found }), { status: 200, body: { ok: true, ...found }, asked: 0 });
    console.log('archive-message-taken-out: public status only, ordinary not-found and visible response unchanged');
})().catch(e => { console.error(e); process.exitCode = 1; });
