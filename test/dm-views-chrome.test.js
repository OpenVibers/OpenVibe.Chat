'use strict';
/**
 * Scrolling older DM history into view sends receipts for the delivered older messages (views plan step 5).
 * The first page delivers the newest 50 messages; scrolling to the top loads and delivers the 51st (oldest),
 * which must be marked seen then, not only on the initial page render.
 */
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const b = require('openvibe-shared/browser-harness');
const { ids } = require('openvibe-contracts');
const { boot } = require('./helpers');

if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) {
    console.log('dm-views-chrome: skipped (no Chrome)');
    process.exit(0);
}

(async () => {
    // Same-origin browser POSTs carry an Origin header: allow the fixture's exact loopback origin and fix its port.
    const port = await new Promise((resolve, reject) => {
        const s = net.createServer();
        s.once('error', reject);
        s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    });
    const h = await boot({ env: { PORT: String(port), ALLOWED_ORIGINS: `http://127.0.0.1:${port}` } });
    const alice = h.addUser('alice', { subject: ids.newId('user') });
    const bob = h.addUser('bob', { subject: ids.newId('user') });
    for (const u of [alice, bob]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
    const created = await require('../server/chat/dm').getOrCreateDirect(alice.id, bob.id);
    const conv = created && typeof created === 'object' ? created.id : created;
    for (let i = 0; i < 51; i++) {
        await h.db.run(`INSERT INTO dm_messages (conversation_id, sender_id, message, sender_subject_id) VALUES (?, ?, ?, ?)`,
            [conv, bob.id, `scroll ${i}`, bob.subject_id]);
    }
    const stats = async () => (await h.http('GET', `/api/dm/conversations/${conv}/stats`, { token: alice.token })).body;
    const browser = await b.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-dm-views-')) });
    try {
        const context = await browser.newContext();
        const p = await b.openPage(browser, context, { width: 1280, height: 850 });
        await p.send('Network.setCookie', { name: 'ov_token', value: alice.token, url: h.base });
        await p.goto(`${h.base}/messages/${conv}`, { maxMs: 15000 });
        await b.eventually(async () => {
            const st = await stats();
            assert.strictEqual(st.seen, 50, `the page delivers 50 of 51 (seen ${st.seen})`);
        }, { timeout: 8000 });

        await b.eventually(async () => {
            // chat.js assigns OpenVibeChatCards synchronously while loading, after startDm() attaches history paging.
            const ready = await p.evaluate(`(() => { const f = document.getElementById('oc-feed'); return !!(window.OvChatHistory && window.OpenVibeChatCards && f); })()`);
            assert.strictEqual(ready, true, 'DM history paging is attached before scrolling');
        }, { timeout: 30000 });
        // Scrolling near the top prefetches the older page; scroll restoration leaves the new row above the viewport,
        // so it stays unread until it is actually scrolled into view.
        await p.evaluate(`(() => { const f = document.getElementById('oc-feed'); f.scrollTop = 0; f.dispatchEvent(new Event('scroll')); })()`);
        await b.eventually(async () => {
            const count = await p.evaluate(`document.querySelectorAll('#oc-feed [data-id]').length`);
            assert.strictEqual(count, 51, 'scrolling near the top prefetches the 51st message');
        }, { timeout: 8000 });
        await new Promise((r) => setTimeout(r, 500));
        let st = await stats();
        assert.strictEqual(st.seen, 50, 'a prefetched row left off-screen stays unread');
        const offscreen = await p.evaluate(`(() => { const f = document.getElementById('oc-feed'); const row = f.querySelector('[data-id="1"]'); const a = f.getBoundingClientRect(), b = row.getBoundingClientRect(); return (b.top + b.bottom) / 2 < a.top; })()`);
        assert.strictEqual(offscreen, true, 'scroll restoration keeps the prefetched row above the viewport');
        // Now bring the row into view: its first two receipt POSTs fail (transient 500), so it stays pending and
        // retries with backoff; the third succeeds.
        await p.evaluate(`(() => {
            const orig = window.fetch;
            window.__origFetch = orig;
            window.__readAttempts = [];
            window.fetch = function (url, opts) {
                if (String(url).includes('/read') && opts && opts.method === 'POST') {
                    window.__readAttempts.push(performance.now());
                    if (window.__readAttempts.length <= 2) return Promise.resolve(new Response('{}', { status: 500 }));
                }
                return orig.call(this, url, opts);
            };
        })()`);
        await p.evaluate(`(() => { const f = document.getElementById('oc-feed'); f.scrollTop = 0; f.dispatchEvent(new Event('scroll')); })()`);
        await b.eventually(async () => {
            const visible = await p.evaluate(`(() => { const f = document.getElementById('oc-feed'); const row = f.querySelector('[data-id="1"]'); const a = f.getBoundingClientRect(), b = row.getBoundingClientRect(); const mid = (b.top + b.bottom) / 2; return mid >= a.top && mid <= a.bottom; })()`);
            assert.strictEqual(visible, true, 'the 51st message is scrolled into view');
            assert.ok(await p.evaluate('window.__readAttempts.length >= 1'), 'a receipt POST was attempted');
        }, { timeout: 8000 });
        let afterFail = await stats();
        if (await p.evaluate('window.__readAttempts.length === 1')) assert.strictEqual(afterFail.seen, 50, 'a failed receipt leaves the row pending, not locally sent');
        // Scroll away while the failed receipt is still pending: the retry must still deliver the observed id.
        await p.evaluate(`(() => { const f = document.getElementById('oc-feed'); f.scrollTop = f.scrollHeight; f.dispatchEvent(new Event('scroll')); })()`);
        await new Promise((r) => setTimeout(r, 50));
        assert.strictEqual(await p.evaluate(`(() => { const f = document.getElementById('oc-feed'); const row = f.querySelector('[data-id="1"]'); const a = f.getBoundingClientRect(), b = row.getBoundingClientRect(); return (b.top + b.bottom) / 2 < a.top; })()`), true, 'the failed row is scrolled out of view before the retry');
        await b.eventually(async () => {
            assert.ok(await p.evaluate('window.__readAttempts.length >= 2'), 'the pending receipt retries after failure even after scrolling away');
        }, { timeout: 8000 });
        assert.ok(await p.evaluate('window.__readAttempts[1] - window.__readAttempts[0] >= 750'), 'the first transient retry waits about a second (backoff)');
        await b.eventually(async () => {
            assert.ok(await p.evaluate('window.__readAttempts.length >= 3'), 'a second transient failure backs off longer and retries');
            const s2 = await stats();
            assert.strictEqual(s2.seen, 51, 'scrolling away does not lose the observed message receipt');
        }, { timeout: 8000 });
        assert.ok(await p.evaluate('window.__readAttempts[2] - window.__readAttempts[1] >= 1500'), 'the second transient retry waits longer than the first (exponential backoff)');

        // A permanent permission failure stops immediately: no every-second retry loop.
        await p.evaluate(`(() => {
            window.__denyAttempts = 0;
            window.fetch = function (url, opts) {
                if (String(url).includes('/read') && opts && opts.method === 'POST') {
                    window.__denyAttempts++;
                    return Promise.resolve(new Response('{}', { status: 403 }));
                }
                return window.__origFetch.call(this, url, opts);
            };
        })()`);
        await h.db.run(`INSERT INTO dm_messages (conversation_id, sender_id, message, sender_subject_id) VALUES (?, ?, ?, ?)`,
            [conv, bob.id, 'after permission denied', bob.subject_id]);
        await p.evaluate(`(() => {
            document.dispatchEvent(new Event('visibilitychange'));
            const f = document.getElementById('oc-feed'); f.scrollTop = f.scrollHeight; f.dispatchEvent(new Event('scroll'));
        })()`);
        await b.eventually(async () => {
            assert.ok(await p.evaluate('window.__denyAttempts >= 1'), 'a receipt POST was made for the new message');
            assert.ok(await p.evaluate(`(() => { const row = [...document.querySelectorAll('#oc-feed [data-id]')].find((x) => x.textContent.includes('after permission denied')); if (!row) return false; const f = document.getElementById('oc-feed'); const a = f.getBoundingClientRect(), b = row.getBoundingClientRect(); const mid = (b.top + b.bottom) / 2; return mid >= a.top && mid <= a.bottom; })()`), 'the denied message is in view');
        }, { timeout: 10000 });
        await new Promise((r) => setTimeout(r, 2500));
        assert.strictEqual(await p.evaluate('window.__denyAttempts'), 1, '401/403 stops the receipt retry loop instead of posting every second');
        assert.strictEqual((await stats()).seen, 51, 'a denied receipt marks nothing seen');
        console.log('dm-views-chrome: prefetched rows stay unread until scrolled into view, failed receipts retry with backoff even after scrolling away, and 401/403 stops retrying');
    } finally {
        await browser.close().catch(() => {});
        await h.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
