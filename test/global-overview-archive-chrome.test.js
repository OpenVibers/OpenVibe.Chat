'use strict';
// With the chat archive on (the default), Global's quiet line under the head is the Full day link to /logs/global/<day>
// (insight-block dayStrip), not an overview opener. Then nothing replaces the sparkle: it stays at every width and
// opens the overview & timeline dialog, and Escape gives focus back to it. The title still follows the 600px breakpoint.
// The archive-off contract (the quiet line opens the overview, the sparkle only from 900px) is test/helpers/global-overview-chrome.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const b = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) {
    console.log('global-overview-archive-chrome: skipped (no Chrome)');
    process.exit(0);
}
const { boot } = require('./helpers');
const { ids } = require('openvibe-contracts');

const inspect = '(' + function () {
    const summary = document.querySelector('.oc-insight--spark > summary'), dialog = document.querySelector('#oc-global-timeline');
    const line = document.querySelector('.oc-global-quiet-open'), h = document.querySelector('#oc-h'), live = h?.querySelector('.oc-live');
    return {
        width: innerWidth, scripted: document.documentElement.classList.contains('oc-js'),
        app: Boolean(document.querySelector('.oc-global-toolbar')),
        title: h?.innerText.replace(live?.innerText || '', '').trim(),
        lineTag: line?.tagName, lineHref: line?.getAttribute('href'), openers: document.querySelectorAll('[data-oc-ticker]').length,
        bound: Boolean(document.querySelector('.oc-insight--ticker-bound')),
        sparkle: Boolean(summary?.getClientRects().length),
        dialogOpen: Boolean(dialog?.open), inDialog: Boolean(dialog?.contains(document.activeElement)),
        onSparkle: document.activeElement === summary,
    };
}.toString() + ')()';

async function key(page, name, vk) {
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code: name, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
        ...(name === 'Enter' ? { text: '\r' } : {}) });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code: name, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
}

(async () => {
    let h, chrome;
    const scratch = globalThis.__ovChatTestDbReady || globalThis.__ovChatTestDb ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'ov-overview-archive-'));
    const standaloneDb = scratch ? { CHAT_PGLITE_DIR: path.join(scratch, 'db'), DATABASE_URL: '', DATABASE_DIRECT_URL: '' } : {};
    try {
        const booking = http.createServer();
        await new Promise(resolve => booking.listen(0, '127.0.0.1', resolve));
        const chatPort = booking.address().port;
        await new Promise(resolve => booking.close(resolve));
        // CHAT_ARCHIVE_PAGES unset: the archive is on (server/config.js archivePages).
        h = await boot({ env: { ...standaloneDb, PORT: String(chatPort), CHAT_WEB_URL: 'http://127.0.0.1:' + chatPort, LIVE_TIMEOUT_MS: '15000' } });
        const me = h.addUser('archiveoverview', { display_name: 'Archive Overview', subject: ids.newId('user') });
        h.netModules.subjects.add(me.subject_id);
        await h.ctx.upsertUser(h.live.users.get(me.id));
        const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
        const day = now.slice(0, 10);
        // A moment and an overview that both cite a public Global line, so the page draws them (global-timeline.js, chat-ai).
        const id = Number((await h.db.run(`INSERT INTO chat_messages (user_id, subject_id, username, message, message_type, is_global, timestamp)
            VALUES (?, ?, ?, ?, 'chat', 1, ?)`, [me.id, me.subject_id, me.username, 'Who has a good soup recipe for tonight?', now])).lastInsertRowid);
        const [row] = await h.db.getPublicGlobalTimelineSources([id]);
        assert.ok(row, 'the seeded line is a public Global source');
        await h.db.addChatTimelineEvents('global', 0, [{ ts: now, label: 'A new topic in Global', kind: 'moment', message_id: id }]);
        await h.db.upsertChatAiSummary({
            scope: 'global', window: 'global', overview: 'The room discussed soup.', people: 2, window_message_count: 3, window_end: now,
            global_sources_json: JSON.stringify([[id, require('../server/ai/chat-ai')._sourceStamp(row)]]),
        });
        chrome = await b.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        let cells = 0;
        for (const who of ['member', 'guest']) {
            const ctx = await chrome.newContext();
            let page;
            try {
                page = await b.openPage(chrome, ctx, { width: 390, height: 844 });
                await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
                if (who === 'member') assert.ok((await page.send('Network.setCookie', { name: 'ov_token', value: me.token, url: h.base })).success);
                await page.goto(h.base, { maxMs: 15000, quietMs: 60 });
                await b.eventually(async () => {
                    const ready = await page.evaluate(inspect);
                    assert.equal(ready.scripted, true, who + ' scripts ran');
                    assert.equal(ready.app, who === 'member', who + ' a member gets the app, a guest the plain page');
                    assert.equal(ready.lineTag, 'A', who + ' the quiet line is a link');
                }, { timeout: 20000 });
                for (const width of [390, 899, 1280]) {
                    const cell = who + '/' + width;
                    await page.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: false });
                    await page.evaluate('document.querySelector(".oc-insight--spark").closest(".oc-room-title, .oc-chan-head").scrollIntoView({ block: "start" })');
                    const start = await page.evaluate(inspect);
                    assert.equal(start.width, width, cell + ' CSS viewport');
                    assert.equal(start.title, width < 600 ? 'Global' : 'Global chat', cell + ' heading breakpoint');
                    assert.equal(start.lineHref, '/logs/global/' + day, cell + ' the quiet line is the Full day link');
                    assert.equal(start.openers, 0, cell + ' no other banner claims to open the overview');
                    assert.equal(start.bound, false, cell + ' nothing replaced the sparkle');
                    assert.equal(start.sparkle, true, cell + ' the sparkle stays: it is the only overview opener');
                    await page.evaluate('document.querySelector(".oc-insight--spark > summary").focus()');
                    await key(page, 'Enter', 13);
                    await b.eventually(async () => {
                        const open = await page.evaluate(inspect);
                        assert.equal(open.dialogOpen, true, cell + ' the sparkle opens the overview & timeline dialog');
                        assert.equal(open.inDialog, true, cell + ' focus is in the dialog');
                    });
                    await key(page, 'Escape', 27);
                    await b.eventually(async () => {
                        const closed = await page.evaluate(inspect);
                        assert.equal(closed.dialogOpen, false, cell + ' Escape closes the dialog');
                        assert.equal(closed.onSparkle, true, cell + ' focus returns to the sparkle');
                    });
                    cells++;
                }
            } finally { try { if (page) await page.close(); } finally { await ctx.dispose(); } }
        }
        assert.equal(cells, 6);
        console.log('global-overview-archive-chrome: ' + cells + ' member/guest cells at 390, 899 and 1280px with the archive on');
    } finally {
        if (chrome) await chrome.close();
        if (h) await h.close();
        if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
    }
})().then(() => process.exit(0), err => { console.error(err); process.exit(1); });
