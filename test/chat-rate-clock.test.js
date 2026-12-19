'use strict';
const assert = require('assert');
const chatServer = require('../server/chat/chat-server');
(async () => {
    const prev = process.env.NODE_ENV;
    try {
        chatServer._testNow = () => 12345;
        process.env.NODE_ENV = 'production';
        const prodNow = chatServer._now();
        assert.ok(prodNow > 1e12 && prodNow !== 12345, 'production ignores the test rate clock');
        chatServer._testTrack(new Promise(() => {}));
        assert.strictEqual(chatServer._testActive, 0, 'production does not track test message work');
        let prodIdle = false;
        await chatServer._testWaitIdle().then(() => { prodIdle = true; });
        assert.strictEqual(prodIdle, true, 'production idle barrier resolves without test tracking');
        process.env.NODE_ENV = 'test';
        assert.strictEqual(chatServer._now(), 12345, 'test mode uses the injected rate clock');
        let finish;
        const tracked = chatServer._testTrack(new Promise((r) => { finish = r; }));
        let idle = false;
        const waiting = chatServer._testWaitIdle().then(() => { idle = true; });
        await Promise.resolve();
        assert.strictEqual(idle, false, 'test mode waits for tracked message work');
        finish();
        await waiting;
        await tracked;
        assert.strictEqual(idle, true, 'test idle barrier resolves when work completes');
    } finally {
        delete chatServer._testNow;
        process.env.NODE_ENV = prev;
    }
    console.log('chat rate clock: OK');
})().catch((err) => { console.error(err); process.exitCode = 1; });
