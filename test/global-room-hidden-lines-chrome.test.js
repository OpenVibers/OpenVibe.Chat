'use strict';
/**
 * A folded room run in Global and the lines of a relay author the person hid (Chat #992 recheck): a "1 hidden line"
 * pill before the newest line stays folded with the run, and once the run is open it shows the line it says it shows.
 * A pill for lines newer than the newest shown one stands with it (12-31: the card shows the newest line).
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const b = require('openvibe-shared/browser-harness');
const { mark } = require('../server/web/global-room-feed');
const { boot } = require('./helpers');

if (!mark) { console.log('global-room-hidden-lines-chrome: skipped (the Shared pin has no room runs)'); process.exit(0); }
if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) {
    console.log('global-room-hidden-lines-chrome: skipped (no Chrome)'); process.exit(0);
}

const OWNER = 'usr_01KKCNDTNGJF6J0A5T9F902Z8A';
const wire = (id, text, extra = {}) => ({ type: 'chat', id, message_type: 'chat', message: text, username: 'Speaker' + id,
    timestamp: new Date().toISOString(), is_global: false, stream_channel: 'gravegatekeeper', stream_channel_name: 'GraveGateKeeper',
    stream_channel_subject: OWNER, channel_user_id: 100, source_stream_id: 200, stream_id: 200, ...extra });
const bot = (id, text) => wire(id, text, { username: 'botty', source_platform: 'twitch' });
function mockWire() {
    // Only the socket is a stand-in, so the test decides what arrives; the page, its scripts and its CSS are real.
    window.localStorage.setItem('ov-chat-hidden-relays', JSON.stringify(['twitch:botty']));
    window.WebSocket = class {
        constructor() { window.chatSocket = this; this.readyState = 1; setTimeout(() => this.onopen(), 0); }
        send(text) { if (JSON.parse(text).type === 'join') queueMicrotask(() => this.onmessage({ data: '{"type":"auth"}' })); }
        close() {}
    };
    window.receiveChat = (frame) => window.chatSocket.onmessage({ data: JSON.stringify(frame) });
}
// What a person sees in the newest run, top to bottom.
const SEEN = `Array.from([...document.querySelectorAll('#oc-feed > .oc-global-room')].at(-1)
    .querySelectorAll('.oc-msg, .oc-hidden-row, .oc-global-room-toggle'))
    .filter((x) => x.getClientRects().length && x.getBoundingClientRect().height > 0)
    .map((x) => x.classList.contains('oc-hidden-row') ? 'pill' : x.classList.contains('oc-global-room-toggle') ? 'toggle'
        : x.querySelector('.oc-text').textContent.trim())`;

(async () => {
    const h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-room-hidden-'));
    let browser;
    try {
        await require('../server/db/database').saveChatMessage({ message_type: 'chat', is_global: true, username: 'g', message: 'A Global line' });
        browser = await b.launch({ tmpDir: profile, args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'] });
        const c = await browser.newContext();
        const pg = await b.openPage(browser, c, { width: 390, height: 900,
            block: ['https://openvibe.*/*', 'https://*.openvibe.*/*', 'https://cdn*/*', 'https://fonts*/*', 'https://cdnjs.cloudflare.com/*'] });
        await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + mockWire.toString() + ')()' });
        await pg.goto(h.base + '/', { maxMs: 12000 });
        await b.eventually(async () => assert.ok(await pg.evaluate('!!window.chatSocket?.onmessage')), { timeout: 6000 });
        await pg.evaluate("document.documentElement.dataset.ovMotion = 'off'");
        for (const f of [wire(901, 'one'), wire(902, 'two'), bot(903, 'bot a'), wire(904, 'three'), bot(905, 'bot b'),
            wire(906, 'four'), wire(907, 'five')]) await pg.evaluate('receiveChat(' + JSON.stringify(f) + ')');

        // Folded: the newest line and the slim line. Both pills wait with the earlier lines they belong to.
        await b.eventually(async () => assert.deepEqual(await pg.evaluate(SEEN), ['five', 'toggle']), { timeout: 3000 });

        // Open: every pill is where its line is, and pressing the lower one shows "bot b".
        await pg.evaluate("[...document.querySelectorAll('.oc-global-room')].at(-1).querySelector('.oc-global-room-toggle').click()");
        assert.deepEqual(await pg.evaluate(SEEN), ['one', 'two', 'pill', 'three', 'pill', 'four', 'five', 'toggle']);
        await pg.evaluate("[...document.querySelectorAll('.oc-global-room')].at(-1).querySelectorAll('.oc-hidden-toggle')[1].click()");
        assert.deepEqual(await pg.evaluate(SEEN), ['one', 'two', 'pill', 'three', 'bot b', 'four', 'five', 'toggle']);

        // Folded again, then a new hidden line arrives after the newest: its pill stands under the newest line.
        await pg.evaluate("[...document.querySelectorAll('.oc-global-room')].at(-1).querySelector('.oc-global-room-toggle').click()");
        assert.deepEqual(await pg.evaluate(SEEN), ['five', 'toggle']);
        await pg.evaluate('receiveChat(' + JSON.stringify(bot(908, 'bot c')) + ')');
        assert.deepEqual(await pg.evaluate(SEEN), ['five', 'pill', 'toggle']);
        assert.equal(await pg.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth'), 0);
        console.log('global-room-hidden-lines-chrome: a hidden-line pill folds with its run and opens with it');
    } finally {
        if (browser) await browser.close();
        await h.close();
        fs.rmSync(profile, { recursive: true, force: true });
    }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
