'use strict';
/**
 * Scrolling older DM history into view sends receipts for the delivered older messages (views plan step 5).
 * The first page delivers the newest 50 messages; scrolling to the top loads and delivers the 51st (oldest),
 * which must be marked seen then, not only on the initial page render.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const b = require('openvibe-shared/browser-harness');
const { boot } = require('./helpers');
const fast = require('./helpers/browser');

if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) {
    console.log('dm-views-chrome: skipped (no Chrome)');
    process.exit(0);
}

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-dm-views-'));
    let browser = null, warm = null, p = null, h = null;
    try {
    // Same-origin browser POSTs carry an Origin header: allow the fixture's exact loopback origin and fix its port.
    const port = await fast.freePort();
    // Warm Chrome and open its page while the server boots; the page clock runs timers/backoff 60× faster.
    const browserP = b.launch({ tmpDir: tmp });
    fast.cacheSharedMinify();
    const bootP = boot({ env: { PORT: String(port), ALLOWED_ORIGINS: `http://127.0.0.1:${port}` } });
    const started = await fast.bootWithBrowser(browserP, bootP, async (browser) => {
        const p = await fast.openPage(browser, null, { width: 1280, height: 850, initScript: fast.fastClockScript() });
        return { page: p, warm: await fast.warmPage(p) };
    });
    browser = started.browser; warm = started.warm; p = started.page; h = started.booted;
    await warm.ready;
    await warm.close(); warm = null;
    const { ids } = require('openvibe-contracts');
    const alice = h.addUser('alice', { subject: ids.newId('user') });
    const bob = h.addUser('bob', { subject: ids.newId('user') });
    for (const u of [alice, bob]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
    const created = await require('../server/chat/dm').getOrCreateDirect(alice.id, bob.id);
    const conv = created && typeof created === 'object' ? created.id : created;
    /** Insert `count` DM rows in one statement (the same rows and ids as one-by-one inserts, without 500 round trips). */
    const insertDmMessages = async (sender, makeText, count) => {
        const values = [], params = [];
        for (let i = 0; i < count; i++) {
            values.push('(?, ?, ?, ?)');
            params.push(conv, sender.id, makeText(i), sender.subject_id);
        }
        const rows = await h.db.all(`INSERT INTO dm_messages (conversation_id, sender_id, message, sender_subject_id) VALUES ${values.join(', ')} RETURNING id`, params);
        return rows.map((row) => Number(row.id)).sort((a, b2) => a - b2);
    };
    await insertDmMessages(bob, (i) => `scroll ${i}`, 51);
    const stats = async () => (await h.http('GET', `/api/dm/conversations/${conv}/stats`, { token: alice.token })).body;
    const seenInDb = async () => Number((await h.db.get('SELECT COUNT(*) AS c FROM dm_messages WHERE conversation_id = ? AND seen_at IS NOT NULL', [conv])).c);
        await p.send('Network.setCookie', { name: 'ov_token', value: alice.token, url: h.base });
        assert.strictEqual(await p.goto(`${h.base}/messages/${conv}`), true, 'the DM document commits');
        await b.eventually(async () => {
            const st = await stats();
            assert.strictEqual(st.seen, 50, `the page delivers 50 of 51 (seen ${st.seen})`);
        }, { timeout: 8000 });

        // chat.js assigns OpenVibeChatCards synchronously while loading, after startDm() attaches history paging.
        const ready = await fast.waitFor(p, `(() => { const f = document.getElementById('oc-feed'); return !!(window.OvChatHistory && window.OpenVibeChatCards && f); })()`, { timeout: 30000, clockScale: fast.FAST_CLOCK_SCALE });
        assert.strictEqual(ready, true, 'DM history paging is attached before scrolling');
        // Scrolling near the top prefetches the older page; scroll restoration leaves the new row above the viewport,
        // so it stays unread until it is actually scrolled into view.
        await p.evaluate(`(() => { const f = document.getElementById('oc-feed'); f.scrollTop = 0; f.dispatchEvent(new Event('scroll')); })()`);
        const count = await fast.waitFor(p, `(() => { const n = document.querySelectorAll('#oc-feed [data-id]').length; return n === 51 ? n : null; })()`, { timeout: 8000, clockScale: fast.FAST_CLOCK_SCALE });
        assert.strictEqual(count, 51, 'scrolling near the top prefetches the 51st message');
        await fast.virtualWait(500);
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
            window.__retryDelays = [];
            const fastSetTimeout = window.setTimeout;
            window.setTimeout = function (fn, ms, ...args) {
                const delay = Number(ms) || 0;
                if (window.__holdBackoff && delay >= 500) {
                    window.__holdBackoff = false;
                    window.__retryDelays.push(delay);
                    window.__fireRetry = () => fastSetTimeout(fn, 0, ...args);
                    window.__retryScheduled = true;
                    return 0;
                }
                if (window.__captureBackoff && delay >= 500) {
                    window.__captureBackoff = false;
                    window.__retryDelays.push(delay);
                }
                return fastSetTimeout(fn, ms, ...args);
            };
            window.fetch = function (url, opts) {
                const sameRoute = new URL(url, location.href).pathname === '/api/dm/conversations/${conv}/read';
                if (sameRoute && opts && opts.method === 'POST' && JSON.parse(opts.body).message_ids.includes(1)) {
                    window.__readAttempts.push(performance.now());
                    const attempt = window.__readAttempts.length;
                    if (attempt === 1) {
                        window.__holdBackoff = true;
                        return Promise.resolve(new Response('{}', { status: 500 }));
                    }
                    if (attempt === 2) {
                        const f = document.getElementById('oc-feed'), row = f.querySelector('[data-id="1"]');
                        const a = f.getBoundingClientRect(), r = row.getBoundingClientRect();
                        window.__offscreenAtRetry = (r.top + r.bottom) / 2 < a.top;
                        window.__captureBackoff = true;
                        return Promise.resolve(new Response('{}', { status: 500 }));
                    }
                }
                return orig.call(this, url, opts);
            };
        })()`);
        // Other already-delivered rows can still produce client receipts after a scroll. They must reach
        // the real route without consuming either failure or becoming a timing sample for the oldest row.
        const other = await p.evaluate(`(async () => {
            const response = await fetch('/api/dm/conversations/${conv}/read', { method: 'POST', credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message_ids: [2] }) });
            return { status: response.status, accepted: (await response.json()).accepted || [] };
        })()`);
        assert.deepStrictEqual(other, { status: 200, accepted: [2] }, 'another receipt batch is not a retry for row 1');
        await p.evaluate(`(() => { const f = document.getElementById('oc-feed'); f.scrollTop = 0; f.dispatchEvent(new Event('scroll')); })()`);
        const visible = await fast.waitFor(p, `(() => { const f = document.getElementById('oc-feed'); const row = f.querySelector('[data-id="1"]'); const a = f.getBoundingClientRect(), b = row.getBoundingClientRect(); const mid = (b.top + b.bottom) / 2; return mid >= a.top && mid <= a.bottom; })()`, { timeout: 8000, clockScale: fast.FAST_CLOCK_SCALE });
        assert.strictEqual(visible, true, 'the 51st message is scrolled into view');
        const attempted = await fast.waitFor(p, `window.__readAttempts.length >= 1`, { timeout: 8000, clockScale: fast.FAST_CLOCK_SCALE });
        assert.ok(attempted, 'a receipt POST was attempted');
        let afterFail = await stats();
        if (await p.evaluate('window.__readAttempts.length === 1')) assert.strictEqual(afterFail.seen, 50, 'a failed receipt leaves the row pending, not locally sent');
        const scheduled = await fast.waitFor(p, `window.__retryScheduled || null`, { timeout: 8000, clockScale: fast.FAST_CLOCK_SCALE });
        assert.ok(scheduled, 'the failed receipt schedules its retry before scrolling away');
        // Scroll away while the failed receipt is pending and its retry is held at the fixture gate.
        await p.evaluate(`(() => { const f = document.getElementById('oc-feed'); f.scrollTop = f.scrollHeight; f.dispatchEvent(new Event('scroll')); })()`);
        assert.strictEqual(await p.evaluate(`(() => { const f = document.getElementById('oc-feed'); const row = f.querySelector('[data-id="1"]'); const a = f.getBoundingClientRect(), b = row.getBoundingClientRect(); return (b.top + b.bottom) / 2 < a.top; })()`), true, 'the failed row is scrolled out of view before the retry');
        await p.evaluate('window.__fireRetry()');
        const retried = await fast.waitFor(p, `window.__readAttempts.length >= 2 ? { ok: true, gap: window.__retryDelays[0], offscreen: window.__offscreenAtRetry } : null`, { timeout: 8000, clockScale: fast.FAST_CLOCK_SCALE });
        assert.ok(retried && retried.ok, 'the pending receipt retries after failure even after scrolling away');
        assert.strictEqual(retried && retried.offscreen, true, 'the retry starts while the row is still offscreen');
        assert.ok(retried && retried.gap >= 750, 'the first transient retry schedules about a second of backoff');
        const retriedTwice = await fast.waitFor(p, `window.__readAttempts.length >= 3 ? { ok: true, gap: window.__retryDelays[1] } : null`, { timeout: 8000, clockScale: fast.FAST_CLOCK_SCALE });
        assert.ok(retriedTwice && retriedTwice.ok, 'a second transient failure backs off longer and retries');
        await b.eventually(async () => {
            const s2 = await stats();
            assert.strictEqual(s2.seen, 51, 'scrolling away does not lose the observed message receipt');
        }, { timeout: 8000 });
        assert.ok(retriedTwice && retriedTwice.gap >= 1500, 'the second transient retry schedules a longer backoff than the first');

        // A permanent permission failure stops immediately: no every-second retry loop; receipts stay suspended for the
        // conversation (newly visible rows are not sent) until an authenticated conversation read succeeds again.
        const olderRead = await p.evaluate(`(() => {
            window.__readPosts = [];
            window.__rejectNextRead = true;
            window.__readsDenied = false;
            window.__holdOlderRead = true;
            window.fetch = function (url, opts) {
                const u = String(url);
                if (u.includes('/read') && opts && opts.method === 'POST') {
                    window.__readPosts.push(performance.now());
                    if (window.__rejectNextRead) {
                        window.__rejectNextRead = false;
                        window.__readsDenied = true;   // after the 403, reads fail too until the test restores access
                        return Promise.resolve(new Response('{}', { status: 403 }));
                    }
                }
                if (window.__holdOlderRead && u.includes('/messages?after=')) {
                    window.__holdOlderRead = false;
                    return new Promise((resolve) => {
                        window.__releaseOlderRead = () => resolve(new Response(JSON.stringify({ messages: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
                    });
                }
                if (window.__readsDenied && u.includes('/messages?')) return Promise.resolve(new Response('{}', { status: 403 }));
                return window.__origFetch.call(this, url, opts);
            };
            // A read request that starts before the receipt denial will return 200 after it: it must not resume receipts.
            document.dispatchEvent(new Event('visibilitychange'));
            return typeof window.__releaseOlderRead === 'function';
        })()`);
        assert.ok(olderRead, 'an older read is in flight');
        await h.db.run(`INSERT INTO dm_messages (conversation_id, sender_id, message, sender_subject_id) VALUES (?, ?, ?, ?)`,
            [conv, bob.id, 'after permission denied', bob.subject_id]);
        await p.evaluate(`(() => {
            document.dispatchEvent(new Event('visibilitychange'));
            const f = document.getElementById('oc-feed'); f.scrollTop = f.scrollHeight; f.dispatchEvent(new Event('scroll'));
        })()`);
        const readPosted = await fast.waitFor(p, `window.__readPosts.length >= 1`, { timeout: 10000, clockScale: fast.FAST_CLOCK_SCALE });
        assert.ok(readPosted, 'a receipt POST was made for the new message');
        const deniedVisible = await fast.waitFor(p, `(() => { const row = [...document.querySelectorAll('#oc-feed [data-id]')].find((x) => x.textContent.includes('after permission denied')); if (!row) return false; const f = document.getElementById('oc-feed'); const a = f.getBoundingClientRect(), b = row.getBoundingClientRect(); const mid = (b.top + b.bottom) / 2; return mid >= a.top && mid <= a.bottom; })()`, { timeout: 10000, clockScale: fast.FAST_CLOCK_SCALE });
        assert.ok(deniedVisible, 'the denied message is in view');
        await fast.virtualWait(2500);
        assert.strictEqual(await p.evaluate('window.__readPosts.length'), 1, '401/403 stops the receipt retry loop instead of posting every second');
        assert.strictEqual((await stats()).seen, 51, 'a denied receipt marks nothing seen');
        // The older read (started before the denial) returns 200 now: it is from the previous denial generation, so it must
        // not resume the parked batch.
        await p.evaluate('window.__releaseOlderRead()');
        await fast.virtualWait(300);
        // A newly visible row while suspended stays unsent too.
        const suspRes = await h.db.run(`INSERT INTO dm_messages (conversation_id, sender_id, message, sender_subject_id) VALUES (?, ?, ?, ?)`,
            [conv, bob.id, 'visible while suspended', bob.subject_id]);
        const suspId = Number(suspRes.lastInsertRowid);
        await p.evaluate(`((id) => {
            const f = document.getElementById('oc-feed');
            const li = document.createElement('li');
            li.className = 'oc-msg'; li.dataset.id = String(id); li.textContent = 'visible while suspended';
            f.appendChild(li); f.scrollTop = f.scrollHeight; f.dispatchEvent(new Event('scroll'));
        })(${suspId})`);
        await fast.virtualWait(700);
        assert.strictEqual(await p.evaluate('window.__readPosts.length'), 1, 'an older 200 read does not resume receipts; newly visible rows send nothing while suspended');
        assert.strictEqual((await stats()).seen, 51, 'the suspended row is not marked seen');
        // The denied/while-suspended receipts are parked, not lost: a read started after the denial (a new poll 200)
        // confirms access again and the parked rows send their receipts without being rendered anew.
        await p.evaluate(`(() => {
            window.__readsDenied = false;
            document.dispatchEvent(new Event('visibilitychange'));
        })()`);
        await b.eventually(async () => {
            assert.strictEqual((await stats()).seen, 53, 'after an authenticated read, the parked rows (the denied one and the suspended one) send their receipts');
        }, { timeout: 8000 });
        assert.strictEqual(await p.evaluate('window.__readPosts.length'), 3, 'after access was confirmed the parked receipt and the polled visible row each send once, with no retry loop');

        // A recovery batch of 501 ids is chunked to the server's 500 limit: all 501 are accepted and marked seen,
        // never leaving one silently unsaved while the client believes it was sent.
        const ids501 = await insertDmMessages(bob, (i) => `recovery one ${i}`, 501);
        await p.evaluate(`((ids) => {
            window.__recoverBatches = [];
            window.fetch = function (url, opts) {
                const u = String(url);
                if (u.includes('/messages?after=')) return Promise.resolve(new Response(JSON.stringify({ messages: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
                if (u.includes('/read') && opts && opts.method === 'POST') {
                    try { window.__recoverBatches.push(JSON.parse(opts.body).message_ids.length); } catch (e) { /* */ }
                }
                return window.__origFetch.call(this, url, opts);
            };
            const feed = document.getElementById('oc-feed');
            feed.style.cssText = 'position:fixed;left:0;right:0;top:0;height:600px;max-height:none;z-index:9999;display:block;gap:0;padding:0';
            feed.replaceChildren(...ids.map((id) => {
                const li = document.createElement('li');
                li.className = 'oc-msg'; li.dataset.id = String(id);
                li.style.cssText = 'display:block;height:1px;min-height:1px;max-height:1px;padding:0;margin:0;border:0;line-height:0;font-size:0;overflow:hidden';
                li.textContent = 'x';
                return li;
            }));
            feed.scrollTop = 0; feed.dispatchEvent(new Event('scroll'));
        })(${JSON.stringify(ids501)})`);
        await b.eventually(async () => {
            const seen = await seenInDb();
            assert.strictEqual(seen, 554, `the 501-id recovery batch marks all 501 seen (seen ${seen})`);
        }, { timeout: 10000, interval: 250 });
        const batches = await p.evaluate('window.__recoverBatches');
        assert.deepStrictEqual(batches.slice().sort((a, b) => a - b), [1, 500], '501 ids are sent as batches of at most 500');
        assert.strictEqual(batches.reduce((a, b) => a + b, 0), 501);

        // A denied batch must not cancel the transient retry of another batch: the 500-id batch fails 500 once and
        // retries; the 1-id batch is denied 403 and parked; after an authenticated read confirms access it retries too.
        const idsMix = await insertDmMessages(bob, (i) => `recovery two ${i}`, 501);
        await p.evaluate(`((ids) => {
            window.__mixAttempts = 0;
            window.fetch = function (url, opts) {
                const u = String(url);
                if (u.includes('/messages?after=')) return Promise.resolve(new Response(JSON.stringify({ messages: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
                if (u.includes('/read') && opts && opts.method === 'POST') {
                    window.__mixAttempts++;
                    if (window.__mixAttempts === 1) return Promise.resolve(new Response('{}', { status: 500 }));
                    if (window.__mixAttempts === 2) return Promise.resolve(new Response('{}', { status: 403 }));
                }
                return window.__origFetch.call(this, url, opts);
            };
            const feed = document.getElementById('oc-feed');
            feed.replaceChildren(...ids.map((id) => {
                const li = document.createElement('li');
                li.className = 'oc-msg'; li.dataset.id = String(id);
                li.style.cssText = 'display:block;height:1px;min-height:1px;max-height:1px;padding:0;margin:0;border:0;line-height:0;font-size:0;overflow:hidden';
                li.textContent = 'x';
                return li;
            }));
            feed.scrollTop = 0; feed.dispatchEvent(new Event('scroll'));
        })(${JSON.stringify(idsMix)})`);
        await b.eventually(async () => {
            const seen = await seenInDb();
            assert.strictEqual(seen, 1055, `the transient batch retries and the parked denied id retries after access is confirmed (seen ${seen})`);
        }, { timeout: 10000, interval: 250 });
        const mixRetried = await fast.waitFor(p, `window.__mixAttempts >= 3`, { timeout: 10000, clockScale: fast.FAST_CLOCK_SCALE });
        assert.ok(mixRetried, 'the transient batch retried after the denied one');
        await fast.virtualWait(1500);
        assert.strictEqual(await seenInDb(), 1055, 'no extra receipts after the parked id was accepted');
        assert.ok(await p.evaluate('window.__mixAttempts <= 4'), 'no retry loop after the denial and its reauthorization retry');

        // A 200 without an explicit `accepted` list acknowledges nothing: the id stays retryable until a response names it.
        const unackRes = await h.db.run(`INSERT INTO dm_messages (conversation_id, sender_id, message, sender_subject_id) VALUES (?, ?, ?, ?)`,
            [conv, bob.id, 'needs explicit acknowledgement', bob.subject_id]);
        const unackId = Number(unackRes.lastInsertRowid);
        await p.evaluate(`((id) => {
            window.__unackAttempts = 0;
            window.fetch = function (url, opts) {
                const u = String(url);
                if (u.includes('/messages?after=')) return Promise.resolve(new Response(JSON.stringify({ messages: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
                if (u.includes('/read') && opts && opts.method === 'POST') {
                    window.__unackAttempts++;
                    if (window.__unackAttempts === 1) return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
                }
                return window.__origFetch.call(this, url, opts);
            };
            const feed = document.getElementById('oc-feed');
            const li = document.createElement('li');
            li.className = 'oc-msg'; li.dataset.id = String(id);
            li.style.cssText = 'display:block;height:1px;min-height:1px;max-height:1px;padding:0;margin:0;border:0;line-height:0;font-size:0;overflow:hidden';
            li.textContent = 'x';
            feed.replaceChildren(li);
            feed.scrollTop = 0; feed.dispatchEvent(new Event('scroll'));
        })(${unackId})`);
        await b.eventually(async () => {
            assert.strictEqual(await seenInDb(), 1056, 'an unacknowledged id retries until the server explicitly accepts it');
        }, { timeout: 8000, interval: 250 });
        assert.strictEqual(await p.evaluate('window.__unackAttempts'), 2, 'the bare 200 did not clear the id; it retried once');
        console.log('dm-views-chrome: prefetched rows stay unread until scrolled into view, failed receipts retry with backoff even after scrolling away, 401/403 parks and suspends receipts until a read started after the denial succeeds, bare 200s clear nothing, 501 ids chunk to 500 and a denial does not cancel a sibling retry');
    } finally {
        await fast.teardown(p, warm, browser, h);
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
