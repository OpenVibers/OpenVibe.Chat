'use strict';
/**
 * The embeddable channel page in a real browser (M8-PIPCHAT review round): direct and framed, guest and
 * signed-in, phone and desktop, dark and light. The composer stays disabled until the socket confirms
 * auth for this channel, a sent line lands and clears the draft on the room's echo, an edit frame (which
 * carries the edited row as an object) updates the line, the newest history starts on screen, a guest
 * reads without a composer in frame and out of it, and the standalone page is one full-width column.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
let chromium;
try { ({ chromium } = require('/home/workstation/openvibe/work/OpenVibe.Games/node_modules/playwright')); } catch { /* optional browser harness */ }
if (!chromium || !fs.existsSync('/usr/bin/google-chrome')) { console.log('channel-embed Chrome: skipped (Chrome unavailable)'); process.exit(0); }
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('channel-embed-chrome');
let h, alice, them, browser, hostSrv, hostOrigin;

const freePort = () => new Promise((ok) => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });

async function sendFrom(frame, text) {
    await frame.evaluate((txt) => {
        const input = document.getElementById('oc-input');
        const form = document.getElementById('oc-compose');
        input.focus();
        input.value = txt;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        form.requestSubmit();
    }, text);
}
/**
 * Submit until the line lands in the room. A submit inside the rejoin window (stream_changed / socket
 * close sets confirmed=false) is refused with the draft kept and a note — the designed behaviour — so a
 * single one-shot submit races it under load. While the draft is still there and the row has not landed,
 * submit again once the composer re-arms: exactly what a person retrying does. The draft assertion after
 * this stays strict (the input must clear on the room's echo).
 */
async function sendUntilRow(frame, text, timeoutMs = 120000) {
    const deadline = Date.now() + timeoutMs;
    let lastSubmitAt = 0;
    while (Date.now() < deadline) {
        const state = await frame.evaluate((txt) => {
            const input = document.getElementById('oc-input');
            // A masked spoiler renders without its || pipes, so probe for the text as rendered.
            const probe = txt.replace(/\|\|/g, '');
            return {
                landed: [...document.querySelectorAll('#oc-feed [data-id]')].some((r) => r.textContent.includes(probe)),
                draft: input ? input.value : null,
                armed: !!(input && !input.disabled),
            };
        }, text).catch(() => null);
        if (state && state.landed) return;
        // Never resubmit over an in-flight send: the product replaces its pending record on a new submit, so
        // a slowmode refusal of the second copy would orphan the first copy's echo and strand the draft.
        // A retry is due only once the previous submit has had its outcome (the product's pending timer is
        // 8s; a refused-in-the-rejoin-window submit settles immediately but waiting out the window is safe).
        const retryDue = Date.now() - lastSubmitAt >= 10000;
        if (state && state.armed && state.draft === text && retryDue) {
            await frame.evaluate(() => document.getElementById('oc-compose').requestSubmit());
            lastSubmitAt = Date.now();
        } else if (state && state.armed && state.draft === '' && lastSubmitAt === 0) {
            await frame.evaluate((txt) => {
                const i = document.getElementById('oc-input');
                i.focus(); i.value = txt;
                i.dispatchEvent(new Event('input', { bubbles: true }));
                document.getElementById('oc-compose').requestSubmit();
            }, text).catch(() => {});
            lastSubmitAt = Date.now();
        }
        await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`sendUntilRow: "${text}" never landed`);
}
const rowWith = (frame, text) => frame.evaluate((txt) => {
    const rows = [...document.querySelectorAll('#oc-feed [data-id]')];
    const row = rows.find((r) => r.textContent.includes(txt));
    return row ? { id: row.dataset.id, text: row.textContent } : null;
}, text);

t('boot', async () => {
    const chatPort = await freePort();
    hostOrigin = 'http://127.0.0.1:3999';
    h = await boot({ env: { PORT: String(chatPort), ALLOWED_ORIGINS: `http://127.0.0.1:${chatPort},${hostOrigin}`, CHAT_WEB_URL: `http://127.0.0.1:${chatPort}` } });
    alice = h.addUser('alice', { subject: ids.newId('user') });
    them = h.addUser('channelstar', { display_name: 'Channel Star', subject: ids.newId('user') });
    for (const u of [alice, them]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
    await h.db.run(
        "INSERT INTO chat_messages (user_id, username, subject_id, message, message_type, channel_user_id, is_global) VALUES (?, ?, ?, ?, 'chat', ?, 0)",
        [them.id, them.username, them.subject_id, 'hello channel room', them.id]);
    await h.db.run('INSERT INTO ctx_streams (id, user_id, channel_id, is_live) VALUES (9701, ?, NULL, 1)', [them.id]);
    // A minimal host page speaking the embed bootstrap (hello -> token); the frame does the rest itself.
    hostSrv = http.createServer((req, res) => {
        const guest = req.url.includes('guest');
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<!doctype html><body style="margin:0"><iframe id="f" src="${h.base}/embed/app?path=/channel/channelstar" style="width:100%;height:100dvh;border:0"></iframe><script>
addEventListener('message', (e) => { if (e.data && e.data.type === 'ov-chat-hello') { e.source.postMessage({ type: 'ov-chat-theme', vars: {}, scheme: 'dark', blend: true, shell: 'channel' }, e.origin); e.source.postMessage({ type: 'ov-chat-token', token: ${guest ? 'null' : `'${alice.token}'`} }, e.origin); } });
</script></body>`);
    });
    await new Promise((ok, bad) => { hostSrv.once('error', bad); hostSrv.listen(3999, '127.0.0.1', ok); });
    browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--enable-features=PartitionedCookiesByDefault'] });
});

t('direct, signed in (390 dark): composer arms on auth, send lands, draft clears, an edit frame updates the line', async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'dark' });
    await ctx.addCookies([{ name: 'ov_token', value: alice.token, url: h.base }]);
    const pg = await ctx.newPage();
    await pg.goto(`${h.base}/channel/channelstar`, { waitUntil: 'commit', timeout: 30000 });
    await pg.waitForFunction(() => { const i = document.getElementById('oc-input'); return i && !i.disabled; }, null, { timeout: 120000 });
    const atBottom = await pg.evaluate(() => {
        const feed = document.getElementById('oc-feed');
        const rows = feed.querySelectorAll('[data-id]');
        const last = rows[rows.length - 1].getBoundingClientRect();
        const box = feed.getBoundingClientRect();
        return { scrollAllTheWay: feed.scrollHeight - feed.scrollTop - feed.clientHeight < 4, lastInView: last.bottom <= box.bottom + 2 && last.top >= box.top - 2 };
    });
    assert.ok(atBottom.lastInView, `newest history starts on screen (${JSON.stringify(atBottom)})`);
    await sendUntilRow(pg, 'hi from chrome direct');
    // Patient but strict: the draft must clear on the room's echo (no catch-all) — under heavy machine
    // load the echo can lag the product's own 8s pending timer, hence the wider window.
    try {
        await pg.waitForFunction(() => document.getElementById('oc-input').value === '', null, { timeout: 60000 });
    } catch (err) {
        const dump = await pg.evaluate(() => ({
            draft: (document.getElementById('oc-input') || {}).value,
            disabled: (document.getElementById('oc-input') || {}).disabled,
            note: (document.getElementById('oc-channel-note') || {}).textContent || '',
            rows: [...document.querySelectorAll('#oc-feed [data-id]')].map((r) => r.textContent.trim().slice(0, 50)),
        })).catch(() => null);
        console.log('  draft-clear state at timeout:', JSON.stringify(dump));
        throw err;
    }
    const sent = await rowWith(pg, 'hi from chrome direct');
    assert.ok(sent && sent.id !== '0', 'the sent line is in the room with a server id');
    const patched = await h.http('PATCH', `/api/chat/messages/${sent.id}`, { token: alice.token, body: { message: 'edited ||new-secret|| in chrome' } });
    assert.strictEqual(patched.status, 200, `the edit is accepted (${patched.status})`);
    // The masked row reads "edited new-secret in chrome": the spoiler sits between the two halves.
    await pg.waitForFunction(() => [...document.querySelectorAll('#oc-feed [data-id]')].some((r) => r.textContent.includes('edited') && r.textContent.includes('in chrome')), null, { timeout: 30000 });
    await pg.waitForFunction(() => [...document.querySelectorAll('#oc-feed .oc-spoiler')].some((s) => s.textContent.includes('new-secret')), null, { timeout: 30000 });
    const editedSpoiler = await pg.evaluate(() => { const s = [...document.querySelectorAll('#oc-feed .oc-spoiler')].find((x) => x.textContent.includes('new-secret')); return s ? { masked: !s.classList.contains('revealed'), tabindex: s.getAttribute('tabindex') } : null; });
    assert.ok(editedSpoiler && editedSpoiler.masked && editedSpoiler.tabindex === '0', 'an edited spoiler renders masked like a new one');
    await sendUntilRow(pg, 'look ||secret-words|| here');
    await pg.waitForFunction(() => [...document.querySelectorAll('#oc-feed .oc-spoiler')].some((s) => s.textContent.includes('secret-words')), null, { timeout: 30000 });
    // Mobile: All chats must show the side pane (never both panes hidden).
    await pg.click('.oc-tolist');
    await pg.waitForFunction(() => { const s = document.querySelector('.oc-side'); return s && getComputedStyle(s).display !== 'none' && s.getBoundingClientRect().width > 0; }, null, { timeout: 20000 });
    await ctx.close();
});

t('direct, signed out (1280 light): read-only, sign-in offered, conversation takes the full width', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });
    const pg = await ctx.newPage();
    await pg.goto(`${h.base}/channel/channelstar`, { waitUntil: 'commit', timeout: 30000 });
    await pg.waitForFunction(() => document.body.innerText.includes('hello channel room'), null, { timeout: 60000 });
    const layout = await pg.evaluate(() => {
        const side = document.querySelector('.oc-side');
        const main = document.querySelector('.oc-col-main');
        const signin = document.querySelector('.oc-channel-signin a');
        return {
            hasComposer: !!document.getElementById('oc-compose'),
            sideHidden: !side || getComputedStyle(side).display === 'none',
            mainWidth: main ? Math.round(main.getBoundingClientRect().width) : 0,
            signinHref: signin ? signin.getAttribute('href') : '',
        };
    });
    assert.strictEqual(layout.hasComposer, false, 'a guest gets no composer');
    assert.ok(layout.sideHidden, 'the standalone page drops the app side list');
    assert.ok(layout.mainWidth > 700, `the conversation takes the desktop width (${layout.mainWidth}px, not a 240px rail)`);
    assert.ok(layout.signinHref.includes('/auth/login'), `sign-in points at the real login (${layout.signinHref})`);
    await ctx.close();
});

t('direct, signed in, JavaScript off: the served composer is disabled before any JS can arm it', async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'dark', javaScriptEnabled: false });
    await ctx.addCookies([{ name: 'ov_token', value: alice.token, url: h.base }]);
    const pg = await ctx.newPage();
    await pg.goto(`${h.base}/channel/channelstar`, { waitUntil: 'commit', timeout: 30000 });
    await pg.waitForSelector('#oc-input', { timeout: 30000 });
    const state = await pg.evaluate(() => ({
        inputDisabled: document.getElementById('oc-input') ? document.getElementById('oc-input').disabled : null,
        sendDisabled: document.querySelector('#oc-compose .oc-send') ? document.querySelector('#oc-compose .oc-send').disabled : null,
    })).catch(() => null);
    assert.ok(state && state.inputDisabled === true && state.sendDisabled === true, `Send starts disabled in the HTML (${JSON.stringify(state)})`);
    await ctx.close();
});

t('framed, signed out (390): the room reads read-only inside the bootstrap frame', async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'dark' });
    const pg = await ctx.newPage();
    await pg.goto(`${hostOrigin}/?guest`, { waitUntil: 'commit', timeout: 30000 });
    await pg.waitForFunction(() => document.querySelector('iframe') && /\/channel\/channelstar/.test(document.querySelector('iframe').src), null, { timeout: 15000 }).catch(() => {});
    let frame = null;
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline && !frame) {
        frame = pg.frames().find((f) => f.url().includes('/channel/channelstar')) || null;
        if (!frame) await pg.waitForTimeout(300);
    }
    assert.ok(frame, 'the bootstrap lands on the channel room');
    await frame.waitForFunction(() => document.body && document.body.innerText.includes('hello channel room'), null, { timeout: 60000 });
    const guest = await frame.evaluate(() => ({ composer: !!document.getElementById('oc-compose'), signin: !!document.querySelector('.oc-channel-signin a') }));
    assert.strictEqual(guest.composer, false, 'framed guest: no composer');
    assert.ok(guest.signin, 'framed guest: the sign-in offer is there for the host to answer');
    await ctx.close();
});

t('framed, signed in (1280): the bootstrap token arms the composer and a send lands', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark' });
    const pg = await ctx.newPage();
    let serverSock = null;
    const canRouteWs = typeof pg.routeWebSocket === 'function';
    if (canRouteWs) {
        await pg.routeWebSocket(/\/ws\/chat/, async (ws) => {
            const server = await ws.connectToServer();
            serverSock = server;
            ws.onMessage((m) => server.send(m));
            server.onMessage((m) => ws.send(m));
        });
    }
    await pg.goto(`${hostOrigin}/`, { waitUntil: 'commit', timeout: 30000 });
    let frame = null;
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline && !frame) {
        frame = pg.frames().find((f) => f.url().includes('/channel/channelstar')) || null;
        if (!frame) await pg.waitForTimeout(300);
    }
    assert.ok(frame, 'the bootstrap lands on the channel room');
    await frame.waitForFunction(() => { const i = document.getElementById('oc-input'); return i && !i.disabled; }, null, { timeout: 120000 });
    await sendUntilRow(frame, 'hi from frame');
    if (canRouteWs && serverSock) {
        // Drop the socket server-side, say a line while the client is away, and expect the reconnect
        // backfill (history API) to deliver it — the socket alone only streams from the join on.
        const dropped = serverSock;
        dropped.close();
        await new Promise((ok, bad) => {
            const other = new WebSocket(`ws${h.base.slice(4)}/ws/chat`);
            other.onopen = () => other.send(JSON.stringify({ type: 'join', channel: 'channelstar', token: alice.token }));
            other.onmessage = (ev) => { try { const m = JSON.parse(ev.data); if (m.type === 'auth') other.send(JSON.stringify({ type: 'chat', message: 'missed while away' })); if (m.type === 'chat' && m.message === 'missed while away') { other.close(); ok(); } } catch { /* keep waiting */ } };
            other.onerror = bad;
            setTimeout(() => bad(new Error('second client never saw its own line')), 15000);
        });
        await frame.waitForFunction(() => [...document.querySelectorAll('#oc-feed [data-id]')].some((r) => r.textContent.includes('missed while away')), null, { timeout: 60000 });
    } else {
        console.log('  (reconnect backfill skipped: routeWebSocket unavailable)');
    }
    await ctx.close();
});

t.run(async () => { if (browser) await browser.close(); if (hostSrv) hostSrv.close(); if (h && h.close) await h.close(); });
