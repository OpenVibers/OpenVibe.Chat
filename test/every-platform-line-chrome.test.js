'use strict';
/**
 * One line of every platform OpenRestream reads, in a real Chrome on Global, at 390 and 1280 px, dark and light: each
 * came the real way (openre.chat.message from Events, server/chat/openre-lines.js) and is drawn by the real page. Each row
 * wears its platform's mark (its logo, or its letters) titled with its name, and shows the person's own name without the
 * "[Label] " in front; a platform Chat does not list yet wears the general mark, titled with the catalogue's name, also on a
 * line that comes while the page is open (drawn by public/web/chat.js, not the server). A writer's own brackets stay, on
 * both ("[Twitch] Sam" on Vaughn Live). No sideways scroll.
 * SHOT_DIR=<dir> writes a picture of each.
 */
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const b = require('openvibe-shared/browser-harness');
const { needChrome, warm } = require('./helpers/chrome-input');
needChrome('every platform line Chrome');
const { boot, suite } = require('./helpers');
const { freePort } = require('./helpers/free-port');

const t = suite('every-platform-line-chrome');
const paper = require('openvibe-shared/builtin-themes').BUILTIN_THEMES.find((x) => x.id === 'paper');
const PICK = `localStorage.setItem('ov_theme', ${JSON.stringify(JSON.stringify({ id: paper.id, variables: paper.variables, at: Date.now() }))});`;
const SECRET = 'p'.repeat(64);
const STD = `std_${ids.ulid()}`, SES = `ses_${ids.ulid()}`;
// [the catalogue's id, the platform's name on the mark, the id Chat keeps]
const EACH = [['twitch', 'Twitch'], ['telegram', 'Telegram'], ['rumble', 'Rumble'], ['goodgame', 'GoodGame'], ['owncast', 'Owncast'],
    ['peertube', 'PeerTube'], ['zap-stream', 'Nostr', 'nostr'], ['twitcasting', 'TwitCasting'], ['discord', 'Discord'],
    // Not listed: the catalogue's name (the page hands it over), else its own id.
    ['vaughn-live', 'Vaughn Live', 'vaughnlive'], ['newplace', 'newplace']];
let h, browser, seq = 0;

function deliver(type, payload, subject) {
    const event = { event_id: ids.newId('event'), event_type: type, version: 1, source: 'openre', actor: { type: 'service', id: 'openre' },
        timestamp: new Date().toISOString(), priority: 'low', visibility: 'internal', subject, payload };
    const raw = JSON.stringify({ event, seq: ++seq });
    return h.http('POST', '/internal/events', { raw, headers: { 'Content-Type': 'application/json', 'X-OpenVibe-Event-Id': event.event_id, ...signDeliveryHeaders(raw, SECRET) } });
}

function say(platform, id, text, name = 'Sam') {
    const dest = ['telegram', 'discord'].includes(platform) ? `chp_${ids.ulid()}` : `dst_${ids.ulid()}`;
    return deliver('openre.chat.message', { session_id: SES, stream_id: STD, destination_id: dest, platform, room: 'pfroom', id,
        text, emotes: [], reply_to: null, born_at: new Date().toISOString(), echo: false,
        writer: { id: `${platform}-w`, login: 'sam', name, color: null, picture: null, owner: false, badges: [] } }, { type: 'chat_line', id: `${platform}:${id}` });
}

t('boot: a live stream, and one line of every platform from OpenRestream', async () => {
    // The page's own origin may open the socket: a line that comes while it is open reaches it.
    const port = await freePort();
    h = await boot({ env: { PORT: String(port), ALLOWED_ORIGINS: `http://127.0.0.1:${port}`, CHAT_EVENTS_SECRET: SECRET, CHAT_OPENRE_LINES: 'on' } });
    const streamer = h.addUser('pfstreamer', { role: 'streamer' });
    const channel = h.addChannel(streamer.id);
    h.addStream(streamer.id, channel, { managed: { id: 91, slug: 'main', title: 'Main' } });
    await h.ctx.sync();
    const s = await deliver('openre.session.started', { session_id: SES, stream_id: STD, owner: { type: 'user', id: 'usr_01J9ANN0000000000000000AAA' },
        external_refs: [{ service: 'live', type: 'managed_stream', id: '91', label: null }] }, { type: 'ingest_session', id: SES, revision: 1 });
    assert.equal(s.body.outcome, 'noted', s.text);
    for (const [platform] of EACH) {
        const r = await say(platform, `${platform}-1`, `a line on ${platform}`);
        assert.equal(r.body.outcome, 'shown', `${platform}: ${r.text}`);
    }
    // A Vaughn Live writer whose own name is "[Twitch] Sam": the name is theirs, whole (only our own label comes off).
    assert.equal((await say('vaughn-live', 'vaughn-live-own', 'a line on vaughnown', '[Twitch] Sam')).body.outcome, 'shown');
    browser = await b.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    await warm(browser, [`${h.base}/`]);
});

t('Global draws each line with its platform\'s mark and the person\'s name, at 390 and 1280, dark and light', async () => {
    for (const width of [390, 1280]) for (const scheme of ['light', 'dark']) {
        const ctx = await browser.newContext();
        const pg = await b.openPage(browser, ctx, { width, height: 900 });
        const L = `${width}px ${scheme}`;
        try {
            await pg.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
            if (scheme === 'light') await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: PICK });
            await pg.goto(`${h.base}/`, { quietMs: 200, minMs: 0 });
            await b.eventually(async () => assert.ok(await pg.evaluate(`document.readyState === 'complete' && [...document.querySelectorAll('.oc-msg .oc-text')].some((x) => /a line on newplace/.test(x.textContent))`)), { timeout: 10000 });
            // Global folds a stream room's run to its newest line: opened, every line shows.
            await pg.evaluate(`(() => { const t = document.querySelector('.oc-global-room-toggle[aria-expanded="false"]'); if (t) t.click(); })()`);
            await b.eventually(async () => assert.ok(await pg.evaluate(`[...document.querySelectorAll('.oc-msg')].filter((li) => /a line on /.test(li.textContent) && li.getBoundingClientRect().height > 0).length >= ${EACH.length}`), `every line opens: ${L}`));
            const rows = await pg.evaluate(`(() => Object.fromEntries([...document.querySelectorAll('.oc-msg')].map((li) => {
                const text = (li.querySelector('.oc-text') || {}).textContent || '';
                const m = /a line on (\\S+)/.exec(text);
                if (!m) return null;
                const plat = li.querySelector('.oc-plat');
                if (!li.getBoundingClientRect().height) return null;
                return [m[1], { title: plat && plat.title, mark: plat && plat.textContent.trim(), logo: !!(plat && plat.querySelector('svg')),
                    name: ((li.querySelector('.oc-relay-name .oc-name-text') || li.querySelector('.oc-relay-name') || {}).textContent || '').trim() }];
            }).filter(Boolean)))()`);
            for (const [platform, name] of EACH) {
                const r = rows[platform];
                assert.ok(r, `${platform} is drawn: ${L}`);
                assert.equal(r.title, `From ${name}`, `${platform}'s mark: ${L}`);
                assert.ok(r.logo || r.mark, `${platform} wears a logo or its letters: ${L}`);
                assert.match(r.name, /^Sam$/, `${platform} shows the person's own name: ${L}`);
            }
            assert.equal(rows.vaughnown && rows.vaughnown.name, '[Twitch] Sam', `a writer's own brackets stay: ${L}`);
            assert.equal(rows.vaughnown.title, 'From Vaughn Live', `${L}`);
            assert.equal(rows.goodgame.mark, 'GG');
            assert.equal(rows.newplace.mark, 'NE', 'a platform not listed wears the general mark');
            // A line that comes while the page is open is drawn by the browser (public/web/chat.js), with the same name.
            for (const [platform, name] of [['vaughn-live', 'Vaughn Live'], ['goodgame', 'GoodGame'], ['newplace', 'newplace']]) {
                const text = `now on ${platform} ${width} ${scheme}`;
                assert.equal((await say(platform, `${platform}-${width}-${scheme}`, text)).body.outcome, 'shown', `${platform} live: ${L}`);
                await b.eventually(async () => assert.equal(await pg.evaluate(`(() => { const li = [...document.querySelectorAll('.oc-msg')].find((x) => x.textContent.includes(${JSON.stringify(text)}));
                    const p = li && li.querySelector('.oc-plat'); return p ? p.title : null; })()`), `From ${name}`, `${platform} live: ${L}`), { timeout: 10000 });
            }
            // The browser names a live line as the server does: GoodGame's Pat is Pat, Vaughn Live's "[Twitch] Sam" stays whole.
            const liveName = (text) => pg.evaluate(`(() => { const li = [...document.querySelectorAll('.oc-msg')].find((x) => x.textContent.includes(${JSON.stringify(text)}));
                const n = li && (li.querySelector('.oc-relay-name .oc-name-text') || li.querySelector('.oc-relay-name')); return n ? n.textContent.trim() : null; })()`);
            for (const [platform, name, want] of [['vaughn-live', '[Twitch] Sam', '[Twitch] Sam'], ['goodgame', 'Pat', 'Pat']]) {
                const text = `named on ${platform} ${width} ${scheme}`;
                assert.equal((await say(platform, `${platform}-named-${width}-${scheme}`, text, name)).body.outcome, 'shown', `${platform} named: ${L}`);
                await b.eventually(async () => assert.equal(await liveName(text), want, `${platform} live name: ${L}`), { timeout: 10000 });
            }
            const m = await pg.evaluate(`(() => ({
                wide: document.documentElement.scrollWidth <= innerWidth,
                ground: (() => { const d = document.createElement('i'); d.style.color = 'var(--bg-primary)'; document.body.append(d); const [r, g, b] = getComputedStyle(d).color.match(/[0-9.]+/g).map(Number); d.remove(); return (r + g + b) / 3; })(),
            }))()`);
            assert.ok(m.wide, `no sideways scroll: ${L}`);
            assert.ok(scheme === 'light' ? m.ground > 160 : m.ground < 90, `the ${scheme} look (${m.ground}): ${L}`);
            if (process.env.SHOT_DIR) {
                const { data } = await pg.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
                require('node:fs').writeFileSync(require('node:path').join(process.env.SHOT_DIR, `every-platform-${width}-${scheme}.png`), Buffer.from(data, 'base64'));
            }
        } finally { await pg.close(); await ctx.dispose(); }
    }
});

t.run(async () => { if (browser) await browser.close(); if (h && h.close) await h.close(); });
