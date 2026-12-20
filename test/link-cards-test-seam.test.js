'use strict';
const assert = require('assert');
const linkCards = require('../server/chat/link-cards');
(async () => {
    const prevEnv = process.env.NODE_ENV;
    const prevUrl = process.env.CHAT_LINK_VIDEO_URL;
    const savedFetch = globalThis.fetch;
    try {
        linkCards._reset();
        process.env.NODE_ENV = 'production';
        process.env.CHAT_LINK_VIDEO_URL = 'https://video.invalid';
        globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => null });
        linkCards._setRequest(async () => ({ ok: true, json: async () => ({ kind: 'video', title: 'MUST NOT BE USED' }) }));
        const prod = await linkCards.resolve('https://openvibe.video/watch?v=dQw4w9WgXcQ');
        assert.strictEqual(prod, null, 'production ignores the test request stub');
        process.env.NODE_ENV = 'test';
        linkCards._reset();
        linkCards._setRequest(async () => ({ ok: true, json: async () => ({ kind: 'video', title: 'Test card', channel: 'c', thumbnail_url: null, duration_seconds: 1 }) }));
        const card = await linkCards.resolve('https://openvibe.video/watch?v=dQw4w9WgXcQ');
        assert.ok(card && card.title === 'Test card', 'test mode uses the injected request');
    } finally {
        if (savedFetch) globalThis.fetch = savedFetch;
        linkCards._reset();
        process.env.NODE_ENV = prevEnv;
        if (prevUrl === undefined) delete process.env.CHAT_LINK_VIDEO_URL; else process.env.CHAT_LINK_VIDEO_URL = prevUrl;
    }
    console.log('link-cards test seam: OK');
})().catch((err) => { console.error(err); process.exitCode = 1; });
