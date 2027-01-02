'use strict';
/**
 * Paid lines stand out on Global, in a real Chrome at 390 and 1280 px, dark and light (openre.chat.message `paid`, `gift`,
 * `member_months` from OpenRestream; openvibe-shared/ov-relay-lines.js + .css, server/web/pages.js, public/web/chat.js, chat.css):
 *
 *   - the amount in the writer's currency is one solid chip before the words ($5.00, ¥1,000, 500 bits), the line sits on a
 *     tinted ground with an edge in the platform's colour, and its words are larger by tier in three steps
 *   - a gift and a membership's months are a quiet note, with no paid ground
 *   - words, chip and note read at 4.5:1 or more in both themes; nothing moves and nothing is blurred
 *   - a long name and a long amount stay inside the row; ten paid lines in a minute stay apart and readable; no sideways
 *     scroll; a paid line that comes while the page is open looks the same (drawn by the browser)
 *   - a channel's room (/channel/:name, channel-embed.js) draws a live, a backfilled and a reloaded paid line the same way
 * SHOT_DIR=<dir> writes a picture of each.
 */
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const b = require('openvibe-shared/browser-harness');
const { needChrome, warm } = require('./helpers/chrome-input');
needChrome('paid lines Chrome');
const { boot, suite } = require('./helpers');
const { freePort } = require('./helpers/free-port');

const t = suite('paid-lines-chrome');
const paper = require('openvibe-shared/builtin-themes').BUILTIN_THEMES.find((x) => x.id === 'paper');
const PICK = `localStorage.setItem('ov_theme', ${JSON.stringify(JSON.stringify({ id: paper.id, variables: paper.variables, at: Date.now() }))});`;
const SECRET = 'r'.repeat(64);
const STD = `std_${ids.ulid()}`, SES = `ses_${ids.ulid()}`;
const LONG_NAME = 'Maximiliana-Alexandrovna-'.repeat(4);
let h, browser, seq = 0, n = 0;

function deliver(type, payload, subject) {
    const event = { event_id: ids.newId('event'), event_type: type, version: 1, source: 'openre', actor: { type: 'service', id: 'openre' },
        timestamp: new Date().toISOString(), priority: 'low', visibility: 'internal', subject, payload };
    const raw = JSON.stringify({ event, seq: ++seq });
    return h.http('POST', '/internal/events', { raw, headers: { 'Content-Type': 'application/json', 'X-OpenVibe-Event-Id': event.event_id, ...signDeliveryHeaders(raw, SECRET) } });
}
async function say(platform, text, extra = {}, name = 'Sam') {
    const id = `pl-${++n}`;
    const r = await deliver('openre.chat.message', { session_id: SES, stream_id: STD, destination_id: `dst_${ids.ulid()}`, platform, room: 'plroom', id, text,
        emotes: [], reply_to: null, born_at: new Date().toISOString(), echo: false,
        writer: { id: `${platform}-${name}`, login: name.toLowerCase().slice(0, 25), name, color: null, picture: null, owner: false, badges: [] }, ...extra },
    { type: 'chat_line', id: `${platform}:${id}` });
    assert.equal(r.body.outcome, 'shown', `${text}: ${r.text}`);
}
const usd = (cents, tier) => ({ paid: { kind: 'super_chat', amount_minor: cents, currency: 'USD', ...(tier ? { tier } : {}) } });

// Every paid row on the page, measured: its chip, note, steps, contrast (over the ground it really sits on) and motion.
const MEASURE = `(() => {
    const rgba = (c) => {
        let m = /^rgba?\\(([^)]+)\\)/.exec(c);
        if (m) { const v = m[1].split(/[\\s,/]+/).filter(Boolean).map(Number); return [v[0], v[1], v[2], v[3] ?? 1]; }
        m = /^color\\(srgb ([^)]+)\\)/.exec(c);
        if (m) { const v = m[1].split(/[\\s/]+/).filter(Boolean).map(Number); return [v[0] * 255, v[1] * 255, v[2] * 255, v[3] ?? 1]; }
        return [0, 0, 0, 0];
    };
    const ground = (el) => {
        const layers = [];
        for (let x = el; x; x = x.parentElement) layers.unshift(rgba(getComputedStyle(x).backgroundColor));
        return layers.reduce((acc, [r, g, b, a]) => [r * a + acc[0] * (1 - a), g * a + acc[1] * (1 - a), b * a + acc[2] * (1 - a)], [255, 255, 255]);
    };
    const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
    const over = (fg, bg) => { const [r, g, b, a] = rgba(fg); return [r * a + bg[0] * (1 - a), g * a + bg[1] * (1 - a), b * a + bg[2] * (1 - a)]; };
    const contrast = (el) => { const bg = ground(el), fg = over(getComputedStyle(el).color, bg), [x, y] = [lum(fg), lum(bg)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
    const still = (el) => { const s = getComputedStyle(el); return s.animationName === 'none' && s.backdropFilter === 'none' && s.filter === 'none'; };
    return [...document.querySelectorAll('.oc-msg')].filter((li) => li.getBoundingClientRect().height > 0 && li.querySelector('.oc-text')).map((li) => {
        const text = li.querySelector('.oc-text'), chip = li.querySelector('.ovln-chip'), note = li.querySelector('.ovln-note');
        const r = li.getBoundingClientRect(), cr = chip && chip.getBoundingClientRect();
        return {
            words: text.textContent, paid: li.classList.contains('ovln-paid'), step: (/ovln-paid--(\\d)/.exec(li.className) || [])[1] || null,
            chip: chip ? chip.textContent : null, chipFirst: !!chip && text.firstElementChild === chip, note: note ? note.textContent : null,
            edge: getComputedStyle(li).boxShadow, pc: li.style.getPropertyValue('--pc'), size: parseFloat(getComputedStyle(text).fontSize),
            top: r.top, bottom: r.bottom, right: r.right, chipInside: !cr || (cr.left >= r.left - 0.5 && cr.right <= r.right + 0.5 && cr.right <= innerWidth),
            textContrast: contrast(text), chipContrast: chip ? contrast(chip) : 99, chipSolid: chip ? rgba(getComputedStyle(chip).backgroundColor)[3] === 1 : true,
            noteContrast: note ? contrast(note) : 99, still: still(li) && (!chip || still(chip)),
        };
    });
})()`;

t('boot: a live stream, its paid, gifted and plain lines from OpenRestream', async () => {
    const port = await freePort();
    h = await boot({ env: { PORT: String(port), ALLOWED_ORIGINS: `http://127.0.0.1:${port}`, CHAT_EVENTS_SECRET: SECRET, CHAT_OPENRE_LINES: 'on' } });
    const streamer = h.addUser('plstreamer', { role: 'streamer' });
    const channel = h.addChannel(streamer.id);
    h.addStream(streamer.id, channel, { managed: { id: 94, slug: 'main', title: 'Main' } });
    await h.ctx.sync();
    const s = await deliver('openre.session.started', { session_id: SES, stream_id: STD, owner: { type: 'user', id: 'usr_01J9ANN0000000000000000AAA' },
        external_refs: [{ service: 'live', type: 'managed_stream', id: '94', label: null }] }, { type: 'ingest_session', id: SES, revision: 1 });
    assert.equal(s.body.outcome, 'noted', s.text);
    await say('youtube', 'thanks for the stream', usd(500, 2));
    await say('youtube', 'big one from japan', { paid: { kind: 'super_chat', amount_minor: 1000, currency: 'JPY', tier: 5 } }, 'Aiko');
    await say('twitch', 'cheer for the clutch', { paid: { kind: 'bits', bits: 500, tier: 3 } }, 'Pat');
    await say('twitch', 'ten for the room', { gift: { count: 10, tier: 1 } }, 'Gifter');
    await say('twitch', 'fourteen months already', { member_months: 14 }, 'Lou');
    await say('youtube', `a long name and a long amount ${'and many words '.repeat(6)}`, { paid: { kind: 'super_chat', amount_minor: 99999999999999, currency: 'IDR', tier: 4 } }, LONG_NAME);
    await say('twitch', 'just a plain line', {}, 'Plain');
    // Ten paid lines in a minute, from ten people.
    for (let i = 1; i <= 10; i++) await say('youtube', `rush ${i} of ten`, usd(100 * i, (i % 5) + 1), `Fan ${i}`);
    browser = await b.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    await warm(browser, [`${h.base}/`]);
});

t('paid lines stand out and stay readable at 390 and 1280, dark and light', async () => {
    for (const width of [390, 1280]) for (const scheme of ['light', 'dark']) {
        const ctx = await browser.newContext();
        const pg = await b.openPage(browser, ctx, { width, height: 900 });
        const L = `${width}px ${scheme}`;
        try {
            await pg.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
            if (scheme === 'light') await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: PICK });
            await pg.goto(`${h.base}/`, { quietMs: 200, minMs: 0 });
            await b.eventually(async () => assert.ok(await pg.evaluate(`document.readyState === 'complete' && !!window.OVRelayLines && [...document.querySelectorAll('.oc-msg .oc-text')].some((x) => /rush 10 of ten/.test(x.textContent))`)), { timeout: 10000 });
            // A paid line while the page is open: the browser draws it (public/web/chat.js).
            const now = `live rush ${width} ${scheme}`;
            await say('youtube', now, usd(2500, 4), 'Late');
            await b.eventually(async () => assert.ok(await pg.evaluate(`[...document.querySelectorAll('.oc-msg .oc-text')].some((x) => x.textContent.includes(${JSON.stringify(now)}))`)), { timeout: 10000 });
            // Global folds a stream room's run to its newest line: opened, every line shows.
            await pg.evaluate(`(() => { const t = document.querySelector('.oc-global-room-toggle[aria-expanded="false"]'); if (t) t.click(); })()`);
            await b.eventually(async () => assert.ok((await pg.evaluate(MEASURE)).filter((r) => /rush \d+ of ten/.test(r.words)).length === 10, `every line opens: ${L}`));
            const rows = await pg.evaluate(MEASURE);
            const row = (re) => { const r = rows.find((x) => re.test(x.words)); assert.ok(r, `${re} is drawn: ${L}`); return r; };

            const usdRow = row(/thanks for the stream/);
            assert.equal(usdRow.chip, '$5.00', L);
            assert.ok(usdRow.paid && usdRow.chipFirst, `the chip comes before the words: ${L}`);
            assert.equal(usdRow.pc, '#ff0000', `the edge is YouTube's: ${L}`);
            assert.match(usdRow.edge, /inset/, `an edge: ${L}`);
            assert.equal(row(/big one from japan/).chip, '¥1,000', L);
            assert.equal(row(/cheer for the clutch/).chip, '500 bits', L);
            assert.equal(row(/cheer for the clutch/).pc, '#9146ff', `the edge is Twitch's: ${L}`);
            // IDR's minor unit as ISO 4217 has it (2 digits; Intl shows none), the way amount_minor is read everywhere.
            assert.match(row(/a long name/).chip, /^IDR\s999,999,999,999\.99$/, `${row(/a long name/).chip}: ${L}`);
            const live = row(new RegExp(now));
            assert.deepEqual([live.chip, live.paid, live.step, live.chipFirst], ['$25.00', true, '3', true], `a line while open looks the same: ${L}`);

            const gift = row(/ten for the room/), months = row(/fourteen months already/), plain = row(/just a plain line/);
            assert.deepEqual([gift.note, gift.paid, gift.chip], ['gifted 10 subs', false, null], `a gift is a quiet note: ${L}`);
            assert.deepEqual([months.note, months.paid], ['member for 14 months', false], L);
            assert.deepEqual([plain.paid, plain.chip, plain.note], [false, null, null], L);

            // Three steps, not five: tier 1-2, 3, 4-5; step 1 is the size of any line.
            const sizes = { 1: usdRow.size, 2: row(/cheer for the clutch/).size, 3: row(/big one from japan/).size };
            assert.deepEqual(['1', '2', '3'].map((s) => row(new RegExp({ 1: 'thanks for', 2: 'cheer for', 3: 'big one' }[s])).step), ['1', '2', '3'], L);
            assert.ok(sizes[1] === plain.size && sizes[2] > sizes[1] && sizes[3] > sizes[2] && sizes[3] <= plain.size * 1.2, `${JSON.stringify(sizes)}: ${L}`);
            assert.deepEqual([...new Set(rows.filter((r) => r.paid).map((r) => r.step))].sort(), ['1', '2', '3'], L);

            for (const r of rows.filter((x) => x.paid || x.note)) {
                const what = `${r.words.slice(0, 40)}: ${L}`;
                assert.ok(r.textContrast >= 4.5, `words at ${r.textContrast.toFixed(2)}:1: ${what}`);
                assert.ok(r.chipContrast >= 4.5, `chip at ${r.chipContrast.toFixed(2)}:1: ${what}`);
                assert.ok(r.noteContrast >= 4.5, `note at ${r.noteContrast.toFixed(2)}:1: ${what}`);
                assert.ok(r.chipSolid, `one solid chip: ${what}`);
                assert.ok(r.still, `nothing moves or blurs: ${what}`);
                assert.ok(r.chipInside && r.right <= width + 0.5, `inside the row: ${what}`);
            }
            // Ten in a minute: each its own row, apart, in order.
            const rush = rows.filter((r) => /rush \d+ of ten/.test(r.words));
            for (let i = 1; i < rush.length; i++) assert.ok(rush[i].top >= rush[i - 1].bottom - 0.5, `rows do not overlap: ${L}`);
            assert.ok(rush.every((r) => r.paid && r.chip && r.bottom - r.top < (width < 600 ? 140 : 90)), `each rush row stays short: ${L}`);
            assert.ok(await pg.evaluate('document.documentElement.scrollWidth <= innerWidth'), `no sideways scroll: ${L}`);
            const groundLevel = await pg.evaluate(`(() => { const d = document.createElement('i'); d.style.color = 'var(--bg-primary)'; document.body.append(d); const [r, g, b] = getComputedStyle(d).color.match(/[0-9.]+/g).map(Number); d.remove(); return (r + g + b) / 3; })()`);
            assert.ok(scheme === 'light' ? groundLevel > 160 : groundLevel < 90, `the ${scheme} look (${groundLevel}): ${L}`);
            if (process.env.SHOT_DIR) {
                const { data } = await pg.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
                require('node:fs').writeFileSync(require('node:path').join(process.env.SHOT_DIR, `paid-lines-${width}-${scheme}.png`), Buffer.from(data, 'base64'));
            }
        } finally { await pg.close(); await ctx.dispose(); }
    }
});

// A channel's room (/channel/:name) runs public/web/channel-embed.js, not chat.js: a paid line that comes while it is open,
// one it missed while its socket was down (the reconnect's backfill, syncRows → rowFor) and the same rows after a reload
// all look as the served rows do (server/web/pages.js globalMessage). The page's socket can drop chat frames on request
// (window.dropChat) and be closed (window.testChannelSocket), so the missed line reaches the page only through backfill.
const CHANNEL_SOCKET = `(() => {
    const W = window.WebSocket;
    window.WebSocket = class extends W {
        constructor(...a) { super(...a); window.testChannelSocket = this; }
        set onmessage(f) { super.onmessage = (e) => { if (window.dropChat && /"type":"chat"/.test(String(e.data))) return; f(e); }; }
        get onmessage() { return super.onmessage; }
    };
})();`;
t('channel-live-reload: a channel room draws a paid line as it comes, after a reconnect and after a reload', async () => {
    for (const [width, scheme] of [[390, 'light'], [1280, 'dark']]) {
        const ctx = await browser.newContext();
        const pg = await b.openPage(browser, ctx, { width, height: 900 });
        const L = `channel ${width}px ${scheme}`;
        const has = (words) => `[...document.querySelectorAll('#oc-feed .oc-msg .oc-text')].some((x) => x.textContent.includes(${JSON.stringify(words)}))`;
        try {
            await pg.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
            if (scheme === 'light') await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: PICK });
            await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: CHANNEL_SOCKET });
            await pg.goto(`${h.base}/channel/plstreamer`, { quietMs: 200, minMs: 0 });
            await b.eventually(async () => assert.ok(await pg.evaluate(`document.readyState === 'complete' && !!window.OVRelayLines && !!window.testChannelSocket && window.testChannelSocket.readyState === 1 && ${has('rush 10 of ten')}`), `the channel page is open: ${L}`), { timeout: 10000 });
            // The socket has joined the channel's room once a plain line arrives through it.
            const plainNow = `channel plain ${width} ${scheme}`, paidNow = `channel paid ${width} ${scheme}`, missed = `channel missed ${width} ${scheme}`;
            await b.eventually(async () => { await say('youtube', `${plainNow} ${++n}`, {}, 'Quiet'); assert.ok(await pg.evaluate(has(plainNow)), `the room is joined: ${L}`); }, { timeout: 10000 });
            await say('youtube', paidNow, usd(500, 2), 'Live');
            await b.eventually(async () => assert.ok(await pg.evaluate(has(paidNow)), `the live paid line arrives: ${L}`), { timeout: 10000 });
            const drawn = async (re) => { const r = (await pg.evaluate(MEASURE)).find((x) => re.test(x.words)); assert.ok(r, `${re} is drawn: ${L}`); return r; };
            const shape = (r) => [r.chip, r.paid, r.step, r.chipFirst, r.pc];
            const live = await drawn(new RegExp(paidNow));
            assert.deepEqual(shape(live), ['$5.00', true, '1', true, '#ff0000'], `a live paid line has its chip at once: ${L}`);
            assert.ok(live.textContrast >= 4.5 && live.chipContrast >= 4.5 && live.chipSolid && live.still && live.chipInside, `${JSON.stringify(live)}: ${L}`);
            const plain = await drawn(new RegExp(plainNow));
            assert.deepEqual([plain.paid, plain.chip, plain.note], [false, null, null], `a plain line has no chip: ${L}`);

            // Missed while the socket was down: only the reconnect's backfill brings it.
            await pg.evaluate('window.dropChat = true');
            await say('twitch', missed, { paid: { kind: 'bits', bits: 500, tier: 3 } }, 'Away');
            assert.equal(await pg.evaluate(has(missed)), false, `the frame was dropped: ${L}`);
            await pg.evaluate('window.dropChat = false; window.testChannelSocket.close()');
            await b.eventually(async () => assert.ok(await pg.evaluate(has(missed)), `the backfill brings the missed line: ${L}`), { timeout: 15000 });
            assert.deepEqual(shape(await drawn(new RegExp(missed))), ['500 bits', true, '2', true, '#9146ff'], `a backfilled paid line: ${L}`);
            assert.equal(await pg.evaluate(`[...document.querySelectorAll('#oc-feed .oc-msg')].filter((li) => li.textContent.includes(${JSON.stringify(paidNow)}))[0].querySelectorAll('.ovln-chip').length`), 1, `a kept row keeps one chip: ${L}`);

            // Reloaded, the served rows are the same.
            await pg.goto(`${h.base}/channel/plstreamer`, { quietMs: 200, minMs: 0 });
            await b.eventually(async () => assert.ok(await pg.evaluate(`document.readyState === 'complete' && ${has(missed)}`), `reloaded: ${L}`), { timeout: 10000 });
            assert.deepEqual(shape(await drawn(new RegExp(paidNow))), shape(live), `reloaded, the same row: ${L}`);
            assert.deepEqual(shape(await drawn(new RegExp(missed))), ['500 bits', true, '2', true, '#9146ff'], L);
            assert.deepEqual([(await drawn(new RegExp(plainNow))).paid, (await drawn(new RegExp(plainNow))).chip], [false, null], L);
            assert.ok(await pg.evaluate('document.documentElement.scrollWidth <= innerWidth'), `no sideways scroll: ${L}`);
        } finally { await pg.close(); await ctx.dispose(); }
    }
});

// The public log of the same lines (relay_log.paid; server/archive/look.js): the same chip and note, readable, inside the row.
const LOG_MEASURE = MEASURE.replace("document.querySelectorAll('.oc-msg')", "document.querySelectorAll('.ov-logs-line')")
    .replace("li.querySelector('.oc-text')).map", "li.querySelector('.ov-logs-text')).map")
    .replace("text = li.querySelector('.oc-text')", "text = li.querySelector('.ov-logs-text')");
t('the public log draws the same paid lines at 390 and 1280, dark and light', async () => {
    const day = new Date().toISOString().slice(0, 10);
    for (const width of [390, 1280]) for (const scheme of ['light', 'dark']) {
        const ctx = await browser.newContext();
        const pg = await b.openPage(browser, ctx, { width, height: 900 });
        const L = `log ${width}px ${scheme}`;
        try {
            await pg.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
            if (scheme === 'light') await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: PICK });
            await pg.goto(`${h.base}/logs/relay/youtube/plroom/${day}`, { quietMs: 200, minMs: 0 });
            const rows = await pg.evaluate(LOG_MEASURE);
            const row = (re) => { const r = rows.find((x) => re.test(x.words)); assert.ok(r, `${re} is drawn: ${L}`); return r; };
            assert.deepEqual([row(/thanks for the stream/).chip, row(/thanks for the stream/).paid, row(/thanks for the stream/).chipFirst], ['$5.00', true, true], L);
            assert.equal(row(/thanks for the stream/).pc, '#ff0000', `the edge is YouTube's: ${L}`);
            assert.match(row(/a long name/).chip, /^IDR\s999,999,999,999\.99$/, L);
            // On YouTube: $5.00, ¥1,000, the long IDR one, ten in the rush, the four that came while a page was open and the two
            // the channel's room got.
            const counted = await pg.evaluate(`document.querySelector('[data-paid-count]').textContent`);
            assert.equal(counted, '19 paid lines this day.', `counted, never summed: ${L}`);
            for (const r of rows.filter((x) => x.paid || x.note)) {
                const what = `${r.words.slice(0, 40)}: ${L}`;
                assert.ok(r.textContrast >= 4.5, `words at ${r.textContrast.toFixed(2)}:1: ${what}`);
                assert.ok(r.chipContrast >= 4.5, `chip at ${r.chipContrast.toFixed(2)}:1: ${what}`);
                assert.ok(r.noteContrast >= 4.5, `note at ${r.noteContrast.toFixed(2)}:1: ${what}`);
                assert.ok(r.chipSolid && r.still, `one solid chip, nothing moves: ${what}`);
                assert.ok(r.chipInside && r.right <= width + 0.5, `inside the row: ${what}`);
            }
            assert.ok(await pg.evaluate('document.documentElement.scrollWidth <= innerWidth'), `no sideways scroll: ${L}`);
            if (process.env.SHOT_DIR) {
                const { data } = await pg.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
                require('node:fs').writeFileSync(require('node:path').join(process.env.SHOT_DIR, `paid-log-${width}-${scheme}.png`), Buffer.from(data, 'base64'));
            }
        } finally { await pg.close(); await ctx.dispose(); }
    }
});

t.run(async () => { if (browser) await browser.close(); if (h && h.close) await h.close(); });
