'use strict';

const assert = require('node:assert/strict');
const { settleSocketWork, suite } = require('./helpers');
const t = suite('ws-barrier-order');

t('a receiver is fenced after sender processing and its detached effect', async () => {
    const steps = [];
    const senderDone = Promise.withResolvers();
    const effectStarted = Promise.withResolvers();
    const effectDone = Promise.withResolvers();
    const receiver = { readyState: 1, _dirty: false, _barrier: () => { steps.push('receiver'); } };
    const sender = {
        readyState: 1,
        _dirty: true,
        async _barrier() {
            steps.push('sender');
            await senderDone.promise;
            steps.push('handled');
        },
    };
    const done = settleSocketWork(new Set([receiver, sender]), async () => {
        steps.push('effect');
        effectStarted.resolve();
        await effectDone.promise;
        steps.push('effect done');
    }, [receiver]);
    assert.deepEqual(steps, ['sender']);
    senderDone.resolve();
    await effectStarted.promise;
    assert.deepEqual(steps, ['sender', 'handled', 'effect']);
    effectDone.resolve();
    await done;
    assert.deepEqual(steps, ['sender', 'handled', 'effect', 'effect done', 'receiver']);
});

t('a stalled detached effect rejects rather than claiming the receiver is quiet', async () => {
    let probed = false;
    const receiver = { _barrier: () => { probed = true; } };
    await assert.rejects(
        settleSocketWork([], () => new Promise(() => {}), [receiver], 10),
        /timed out waiting for tracked chat effects/,
    );
    assert.equal(probed, false);
});

t.run();
