'use strict';
/**
 * One person, known everywhere, in a real Chrome on Global at 390 and 1280 px, dark and light (server/chat/linked-people.js,
 * openvibe-shared's ov-relay-lines.js people() in public/web/chat.js and channel-embed.js): a Twitch line whose writer linked that account comes the real way (openre.chat.message
 * from Events) and becomes them where it stands: their OpenVibe name, marked for their worn items, their picture, the
 * platform's mark beside the name; pressing the name opens their card, which says "Writes on Twitch as sam_tv". Another
 * writer's line stays the platform's name. When they switch it off (the event), the line gets its platform name back.
 * No sideways scroll. SHOT_DIR=<dir> writes a picture of each.
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { ids } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const b = require('openvibe-shared/browser-harness');
const { needChrome, warm } = require('./helpers/chrome-input');
needChrome('linked people Chrome');
const { boot, suite } = require('./helpers');
const { freePort } = require('./helpers/free-port');

const t = suite('linked-people-chrome');
const paper = require('openvibe-shared/builtin-themes').BUILTIN_THEMES.find((x) => x.id === 'paper');
const PICK = `localStorage.setItem('ov_theme', ${JSON.stringify(JSON.stringify({ id: paper.id, variables: paper.variables, at: Date.now() }))});`;
const SECRET = 'q'.repeat(64);
const STD = `std_${ids.ulid()}`, SES = `ses_${ids.ulid()}`;
const SAM = `usr_${ids.ulid()}`;
const PERSON = { subject: SAM, username: 'sam', display_name: 'Sam Vibes', avatar_url: 'https://openvibe.media/o/med_01J9ANN0000000000000000BBB', proof: 'account' };
const HASH = crypto.createHash('sha256').update('twitch:501').digest('hex');
let h, browser, seq = 0, n = 0;

function deliver(type, payload, subject, source = 'openre') {
    const event = { event_id: ids.newId('event'), event_type: type, version: 1, source, actor: { type: 'service', id: source },
        timestamp: new Date().toISOString(), priority: 'low', visibility: 'internal', subject, payload };
    const raw = JSON.stringify({ event, seq: ++seq });
    return h.http('POST', '/internal/events', { raw, headers: { 'Content-Type': 'application/json', 'X-OpenVibe-Event-Id': event.event_id, ...signDeliveryHeaders(raw, SECRET) } });
}
function say(text, writer) {
    const id = `lpc-${++n}`;
    return deliver('openre.chat.message', { session_id: SES, stream_id: STD, destination_id: `dst_${ids.ulid()}`, platform: 'twitch', room: 'samroom', id,
        text, emotes: [], reply_to: null, born_at: new Date().toISOString(), echo: false,
        writer: { color: null, picture: null, owner: false, badges: [], ...writer } }, { type: 'chat_line', id: `twitch:${id}` });
}

t('boot: a live stream whose chat OpenRestream reads, and linked people on', async () => {
    const port = await freePort();
    h = await boot({ env: { PORT: String(port), ALLOWED_ORIGINS: `http://127.0.0.1:${port}`, CHAT_EVENTS_SECRET: SECRET, CHAT_OPENRE_LINES: 'on', CHAT_LINKED_PEOPLE: 'on' } });
    require('../server/chat/linked-people').tuning.waitMs = 100;
    const streamer = h.addUser('lpcstreamer', { role: 'streamer' });
    const channel = h.addChannel(streamer.id);
    h.addStream(streamer.id, channel, { managed: { id: 92, slug: 'main', title: 'Main' } });
    await h.ctx.sync();
    const s = await deliver('openre.session.started', { session_id: SES, stream_id: STD, owner: { type: 'user', id: 'usr_01J9ANN0000000000000000AAA' },
        external_refs: [{ service: 'live', type: 'managed_stream', id: '92', label: null }] }, { type: 'ingest_session', id: SES, revision: 1 });
    assert.equal(s.body.outcome, 'noted', s.text);
    assert.equal((await say('the first line', { id: '502', login: 'pat', name: 'pat' })).body.outcome, 'shown');
    browser = await b.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    await warm(browser, [`${h.base}/`]);
});

t('a linked writer\'s line becomes them, opens their card, and goes back when they switch it off: 390 and 1280, dark and light', async () => {
    for (const width of [390, 1280]) for (const scheme of ['light', 'dark']) {
        const ctx = await browser.newContext();
        const pg = await b.openPage(browser, ctx, { width, height: 900 });
        const L = `${width}px ${scheme}`;
        const row = (text) => `[...document.querySelectorAll('li.oc-msg')].filter((x) => (x.querySelector('.oc-text') || {}).textContent === ${JSON.stringify(text)})`;
        try {
            // Switched on (again): Network answers the person, and its event makes Chat forget the "nobody" it kept.
            h.netLinked.people.set('twitch:501', PERSON);
            assert.equal((await deliver('network.identity.linked_person.changed', { platform: 'twitch', account_hash: HASH }, { type: 'linked_account', id: HASH }, 'network')).status, 200);
            await pg.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
            if (scheme === 'light') await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: PICK });
            await pg.goto(`${h.base}/`, { quietMs: 200, minMs: 0 });
            await b.eventually(async () => assert.ok(await pg.evaluate(`document.readyState === 'complete' && ${row('the first line')}.length === 1`)), { timeout: 10000 });
            const pat = `pat ${width} ${scheme}`, sam = `sam ${width} ${scheme}`;
            assert.equal((await say(pat, { id: '502', login: 'pat', name: 'pat' })).body.outcome, 'shown');
            assert.equal((await say(sam, { id: '501', login: 'sam_tv', name: 'sam_tv' })).body.outcome, 'shown');
            await b.eventually(async () => assert.equal(await pg.evaluate(`(() => { const a = ${row(sam)}[0]?.querySelector('a.oc-name.oc-linked-name'); return a ? a.dataset.subject : null; })()`), SAM, `becomes the person: ${L}`), { timeout: 10000 });
            const drawn = await pg.evaluate(`(() => { const li = ${row(sam)}[0], a = li.querySelector('a.oc-name');
                return { rows: ${row(sam)}.length, name: a.querySelector('.oc-name-text').textContent, worn: a.querySelector('.oc-name-text').getAttribute('data-ov-subject'),
                    mark: [...li.querySelectorAll('.oc-plat, .ovln-mark')].map((m) => m.title), face: li.style.getPropertyValue('--av-img'),
                    other: !!${row(pat)}[0].querySelector('button.oc-relay-name'), wide: document.documentElement.scrollWidth <= innerWidth,
                    ground: (() => { const d = document.createElement('i'); d.style.color = 'var(--bg-primary)'; document.body.append(d); const [r, g, b] = getComputedStyle(d).color.match(/[0-9.]+/g).map(Number); d.remove(); return (r + g + b) / 3; })() }; })()`);
            assert.equal(drawn.rows, 1, `the line stays one line where it came: ${L}`);
            assert.equal(drawn.name, 'Sam Vibes', L);
            assert.equal(drawn.worn, SAM, `marked for their worn items: ${L}`);
            assert.deepEqual(drawn.mark, ['From Twitch'], `the platform's mark beside the name, once: ${L}`);
            assert.ok(drawn.face.includes(PERSON.avatar_url), `their picture: ${L}`);
            assert.ok(drawn.other, `another writer stays the platform's name: ${L}`);
            assert.ok(drawn.wide, `no sideways scroll: ${L}`);
            assert.ok(scheme === 'light' ? drawn.ground > 160 : drawn.ground < 90, `the ${scheme} look (${drawn.ground}): ${L}`);
            // Global may fold the room's run; the newest line (Sam's) is the one on top, and its name opens the card.
            // Shared's card reads the person from Network, which this test has not: what the page hands it is read instead
            // (Shared draws `where` under the name, ov-user.js ovu-where). Without Shared's card, Chat's own card says it.
            await pg.evaluate(`(() => { window.__cardAsked = []; const s = window.OpenVibeUserCard; if (s && typeof s.show === 'function') { const o = s.show.bind(s);
                s.show = (who, at, opts) => { window.__cardAsked.push([who, opts && opts.where]); return o(who, at, opts); }; } })()`);
            await pg.evaluate(`${row(sam)}[0].querySelector('a.oc-name').click()`);
            await b.eventually(async () => {
                const c = await pg.evaluate(`({ asked: window.__cardAsked, own: (document.querySelector('.oc-pcard .oc-pcard-as') || {}).textContent || null })`);
                const shared = c.asked.find((x) => x[0] === SAM);
                assert.ok(c.own === 'Writes on Twitch as sam_tv' || (shared && /(^| · )Writes on Twitch as sam_tv$/.test(shared[1])), `the card says where they write: ${L} ${JSON.stringify(c)}`);
            }, { timeout: 10000 });
            if (process.env.SHOT_DIR) {
                const { data } = await pg.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
                require('node:fs').writeFileSync(require('node:path').join(process.env.SHOT_DIR, `linked-people-${width}-${scheme}.png`), Buffer.from(data, 'base64'));
            }
            await pg.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
            // Switched off: Network forgets the link, the event comes, and the line is the platform's again.
            h.netLinked.people.delete('twitch:501');
            const off = await deliver('network.identity.linked_person.changed', { platform: 'twitch', account_hash: HASH }, { type: 'linked_account', id: HASH }, 'network');
            assert.equal(off.body.outcome, 'forgotten', off.text);
            await b.eventually(async () => assert.equal(await pg.evaluate(`(() => { const x = ${row(sam)}[0]?.querySelector('button.oc-relay-name .oc-name-text'); return x ? x.textContent : null; })()`), 'sam_tv', `back to the platform's name: ${L}`), { timeout: 10000 });
            assert.equal(await pg.evaluate(`${row(sam)}[0].querySelector('a.oc-name') === null`), true, L);
        } finally { await pg.close(); await ctx.dispose(); }
    }
});

t('rename-after-51: a rename reaches all 51 lines Global keeps of that writer, and leaves another writer alone (390 px)', async () => {
    const RAE = `usr_${ids.ulid()}`, KIT = `usr_${ids.ulid()}`;
    h.netLinked.people.set('twitch:521', { subject: RAE, username: 'rae', display_name: 'Sam Vibes', avatar_url: null });
    h.netLinked.people.set('twitch:522', { subject: KIT, username: 'kit', display_name: 'Kit', avatar_url: null });
    const ctx = await browser.newContext();
    const pg = await b.openPage(browser, ctx, { width: 390, height: 900 });
    const names = (prefix) => `[...document.querySelectorAll('li.oc-msg')].filter((x) => ((x.querySelector('.oc-text') || {}).textContent || '').startsWith(${JSON.stringify(prefix)}))
        .map((x) => { const a = x.querySelector('a.oc-name.oc-linked-name .oc-name-text'); return a ? a.textContent : null; })`;
    try {
        await pg.goto(`${h.base}/`, { quietMs: 200, minMs: 0 });
        await b.eventually(async () => assert.ok(await pg.evaluate(`document.readyState === 'complete' && ${names('the first line')}.length === 1`)), { timeout: 10000 });
        for (let i = 1; i <= 51; i++) assert.equal((await say(`rae line ${i}`, { id: '521', login: 'rae_tv', name: 'rae_tv' })).body.outcome, 'shown');
        assert.equal((await say('kit line', { id: '522', login: 'kit_tv', name: 'kit_tv' })).body.outcome, 'shown');
        await b.eventually(async () => {
            const shown = await pg.evaluate(names('rae line '));
            assert.deepEqual(shown, Array(51).fill('Sam Vibes'), `all 51 lines are Rae: ${JSON.stringify(shown)}`);
            assert.deepEqual(await pg.evaluate(names('kit line')), ['Kit']);
        }, { timeout: 15000 });
        // They change their name on OpenVibe: Network says so, and every one of the 51 lines takes it, the oldest too.
        h.netLinked.people.set('twitch:521', { subject: RAE, username: 'rae', display_name: 'New label', avatar_url: null });
        const hash = crypto.createHash('sha256').update('twitch:521').digest('hex');
        assert.equal((await deliver('network.identity.linked_person.changed', { platform: 'twitch', account_hash: hash }, { type: 'linked_account', id: hash }, 'network')).body.outcome, 'forgotten');
        await b.eventually(async () => {
            const shown = await pg.evaluate(names('rae line '));
            assert.deepEqual(shown, Array(51).fill('New label'), `all 51 lines follow the rename: ${JSON.stringify(shown)}`);
        }, { timeout: 15000 });
        assert.deepEqual(await pg.evaluate(names('kit line')), ['Kit'], 'another writer stays who they are');
        assert.equal(await pg.evaluate('document.documentElement.scrollWidth <= innerWidth'), true, 'no sideways scroll');
    } finally { await pg.close(); await ctx.dispose(); }
});

t('a linked writer\'s line already on Global when the page loads is drawn as them at once: 390 and 1280, dark and light', async () => {
    const linked = require('../server/chat/linked-people');
    const LEE = `usr_${ids.ulid()}`;
    h.netLinked.people.set('twitch:503', { subject: LEE, username: 'lee', display_name: 'Lee Ray', avatar_url: null, proof: 'account' });
    for (const width of [390, 1280]) for (const scheme of ['light', 'dark']) {
        const L = `${width}px ${scheme}`, text = `lee before ${width} ${scheme}`;
        assert.equal((await say(text, { id: '503', login: 'lee_tv', name: 'lee_tv' })).body.outcome, 'shown');
        await linked._flushNow();   // known now: its frame went out before this page was opened
        const ctx = await browser.newContext();
        const pg = await b.openPage(browser, ctx, { width, height: 900 });
        try {
            await pg.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
            if (scheme === 'light') await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: PICK });
            await pg.goto(`${h.base}/`, { quietMs: 200, minMs: 0 });
            const row = `[...document.querySelectorAll('li.oc-msg')].find((x) => (x.querySelector('.oc-text') || {}).textContent === ${JSON.stringify(text)})`;
            await b.eventually(async () => assert.equal(await pg.evaluate(`document.readyState === 'complete' && !!${row}`), true), { timeout: 10000 });
            const drawn = await pg.evaluate(`(() => { const a = ${row}.querySelector('a.oc-name.oc-linked-name');
                return { subject: a && a.dataset.subject, name: a && a.querySelector('.oc-name-text').textContent, as: a && a.getAttribute('data-writes-as'),
                    // The page sets a first page's marks just after the name (is-end), as it does for every relayed line.
                    mark: (${row}.querySelector('.oc-plat') || {}).title || null, wide: document.documentElement.scrollWidth <= innerWidth }; })()`);
            assert.deepEqual(drawn, { subject: LEE, name: 'Lee Ray', as: 'Writes on Twitch as lee_tv', mark: 'From Twitch', wide: true }, L);
        } finally { await pg.close(); await ctx.dispose(); }
    }
});

// A channel's room (/channel/:name) runs public/web/channel-embed.js, not chat.js: the same line-person frame makes a
// linked writer's line there them too, drawn by the same openvibe-shared ov-relay-lines.js people().
t('a channel room draws a linked writer\'s line as them too: 390 dark and 1280 light', async () => {
    for (const [width, scheme] of [[390, 'dark'], [1280, 'light']]) {
        const L = `channel ${width}px ${scheme}`, id = `51${width}`, RAY = `usr_${ids.ulid()}`;
        h.netLinked.people.set(`twitch:${id}`, { subject: RAY, username: 'ray', display_name: 'Ray Lane', avatar_url: null, proof: 'account' });
        const ctx = await browser.newContext();
        const pg = await b.openPage(browser, ctx, { width, height: 900 });
        const row = (text) => `[...document.querySelectorAll('#oc-feed li.oc-msg')].find((x) => ((x.querySelector('.oc-text') || {}).textContent || '').startsWith(${JSON.stringify(text)}))`;
        try {
            await pg.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
            if (scheme === 'light') await pg.send('Page.addScriptToEvaluateOnNewDocument', { source: PICK });
            await pg.goto(`${h.base}/channel/lpcstreamer`, { quietMs: 200, minMs: 0 });
            await b.eventually(async () => assert.ok(await pg.evaluate(`document.readyState === 'complete' && !!window.OVRelayLines`), L), { timeout: 10000 });
            // The socket has joined the room once a line of an unlinked writer arrives through it.
            let k = 0;
            await b.eventually(async () => { await say(`channel pat ${width} ${++k}`, { id: '502', login: 'pat', name: 'pat' }); assert.ok(await pg.evaluate(`!!${row(`channel pat ${width}`)}`), `joined: ${L}`); }, { timeout: 10000 });
            const text = `channel ray ${width} ${scheme}`;
            assert.equal((await say(text, { id, login: 'ray_tv', name: 'ray_tv' })).body.outcome, 'shown');
            await b.eventually(async () => assert.equal(await pg.evaluate(`(() => { const a = ${row(text)}?.querySelector('a.oc-name.oc-linked-name'); return a ? a.dataset.subject : null; })()`), RAY, `becomes them: ${L}`), { timeout: 10000 });
            const drawn = await pg.evaluate(`(() => { const a = ${row(text)}.querySelector('a.oc-linked-name');
                return { name: a.querySelector('.oc-name-text').textContent, as: a.getAttribute('data-writes-as'),
                    other: !!${row(`channel pat ${width}`)}.querySelector('.oc-relay-name:not(a)'), wide: document.documentElement.scrollWidth <= innerWidth }; })()`);
            assert.deepEqual(drawn, { name: 'Ray Lane', as: 'Writes on Twitch as ray_tv', other: true, wide: true }, L);
        } finally { await pg.close(); await ctx.dispose(); }
    }
});

t.run(async () => { if (browser) await browser.close(); if (h && h.close) await h.close(); });
