'use strict';
const assert = require('assert');
const path = require('path');
const { runPartitionWorker } = require('./helpers/partition-worker');

const fixture = path.join(__dirname, 'helpers', 'partition-worker-fixture.js');
const envFor = (mode) => ({ M3_WORKER_MODE: mode });

(async () => {
    const normal = runPartitionWorker({ script: fixture, part: 0, of: 4, env: envFor('normal') });
    assert.deepStrictEqual(await normal.done, { answered: 3, statuses: { 200: 3 }, totalPaths: 4, paths: ['/a', '/b', '/c', '/d'] });

    const errored = runPartitionWorker({ script: fixture, part: 1, of: 4, env: envFor('error') });
    await assert.rejects(errored.done, /exited 2/);

    const cancelled = runPartitionWorker({ script: fixture, part: 2, of: 4, env: envFor('cancel') });
    await new Promise((resolve) => cancelled.child.once('message', resolve));
    cancelled.child.kill('SIGTERM');
    await assert.rejects(cancelled.done, /exited on SIGTERM/);

    const timed = runPartitionWorker({ script: fixture, part: 3, of: 4, env: envFor('hang'), timeoutMs: 100 });
    await assert.rejects(timed.done, /timed out/);
    console.log('partition-cleanup: normal-error-cancel-timeout ok');
})().catch((e) => { console.error(e); process.exit(1); });
