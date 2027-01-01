'use strict';
/**
 * A relayed person in Global (12-16, Task K): names Live relays from other platforms ("[Kick] someone", "[Twitch] someone")
 * have no OpenVibe account. Clicking one opens the small relay card in the person-card style — the platform mark and
 * name, where the line was said, and one personal action, "Hide their lines". Hidden lines are this browser's choice,
 * kept per platform+name in localStorage ('ov-chat-hidden-relays'), collapse to a "N hidden line(s)" row and expand on
 * click; Undo brings them back.
 *   node test/global-relay-hidden.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.js'), 'utf8');
assert.ok(js.includes("var HIDDEN_RELAY_KEY = 'ov-chat-hidden-relays';"), 'the hide list has its own localStorage key');
assert.ok(js.includes("'Hide their lines'"), 'the card action says Hide their lines');
assert.ok(js.includes("'Said in '"), 'the card says where the line was said');
assert.ok(js.includes("data-relay-platform"), 'live lines carry the platform for the card');
assert.ok(js.includes('oc-hidden-row') && js.includes("' hidden '"), 'hidden lines collapse to a counted row');
assert.ok(js.includes('oc-new-pill'), 'new lines while scrolled up have a pill');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.css'), 'utf8');
assert.match(css, /\.oc-hidden-row \{/);
assert.match(css, /\.oc-new-pill-row \{ position: sticky;/);
assert.match(css, /\.oc-pcard-hide \{/);

const b = require('openvibe-shared/browser-harness');
const { needChrome, until, click, press, scheme, cookie, warm, pageErrors } = require('./helpers/chrome-input');
needChrome('global-relay-hidden (static checks passed)');
const { boot, suite } = require('./helpers');
const t = suite('global-relay-hidden');

let h, browser, viewer, streamer, streamId;
const RUN = `${process.pid}-${Date.now()}`;
const NAME = `someone${process.pid}`;
const KEY = `kick:${NAME.toLowerCase()}`;
const sender = (body) => h.http('POST', '/internal/chat/messages', { body, token: h.serviceToken(['chat.message.send']) });

t('boot', async () => {
    h = await boot();
    const { globalMessage } = require('../server/web/pages');
    const base = { id: 8, timestamp: '2026-12-16T08:00:00Z', message: 'hello', role: 'user' };
    const relay = globalMessage({ ...base, username: '[Kick] someone', display_name: '[Kick] someone', stream_channel: 'alex' });
    assert.match(relay, /<button type="button" class="oc-name oc-anon oc-relay-name" data-relay-platform="kick" data-relay-name="someone" aria-haspopup="dialog">/, 'a relayed name is a button for the relay card');
    assert.match(relay, /data-relay-id="kick:someone"/, 'the line carries its platform:name key');
    assert.ok(!relay.includes('[Kick]'), 'the platform prefix is not shown as the name');
    assert.match(relay, /title="From Kick"/, 'the platform mark names Kick');
    const twitch = globalMessage({ ...base, username: '[Twitch] someone', display_name: '[Twitch] someone' });
    assert.match(twitch, /data-relay-platform="twitch" data-relay-name="someone"/);
    assert.match(twitch, /title="From Twitch"/);
    const anon = globalMessage({ ...base, user_id: null, username: 'guest', display_name: 'guest' });
    assert.ok(!/oc-relay-name|data-relay-id/.test(anon), 'a plain anonymous line is not a relay');
    viewer = h.addUser('relayviewer', { display_name: 'Relay Viewer' });
    const ann = h.addUser('relayann', { display_name: 'Ann' });
    streamer = h.addUser('relaystreamer', { role: 'streamer', display_name: 'Alex' });
    const ch = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, ch, { title: 'Relay stream' });
    await h.ctx.sync();
    assert.strictEqual((await sender({ key: `relay-hidden:base:${RUN}`, user_id: viewer.id, username: viewer.username, message: `base line ${RUN}` })).status, 200);
    assert.strictEqual((await sender({ key: `relay-hidden:one:${RUN}`, stream_id: streamId, username: `[Kick] ${NAME}`, message: `hidden line ${RUN}`, source_platform: 'kick', mirror: true })).status, 200);
    assert.strictEqual((await sender({ key: `relay-hidden:other:${RUN}`, stream_id: streamId, username: `[Kick] other${process.pid}`, message: `visible line ${RUN}`, source_platform: 'kick', mirror: true })).status, 200);
    browser = await b.launch();
    // The first request of a fresh process minifies each asset (seconds under load): paid here, not in a page's ceiling.
    await warm(browser, `${h.base}/`, { token: viewer.token });
});

t('the relay card, hide, collapse, expand and Undo', async () => {
    const ctx = await browser.newContext();
    const pg = await b.openPage(browser, ctx, { width: 1280, height: 800 });
    await scheme(pg, 'dark');
    await cookie(pg, 'ov_token', viewer.token, h.base);
    await pg.goto(`${h.base}/`, { quietMs: 150, minMs: 0 });
    const BTN = `button.oc-relay-name[data-relay-name="${NAME}"]`;
    const CARD = `!!document.querySelector('.oc-pcard--relay')?.getClientRects().length`;
    const HIDE = '.oc-pcard--relay button.oc-pcard-hide';
    await until(pg, `!!document.querySelector(${JSON.stringify(BTN)})`, { label: 'the relayed name' });
    await click(pg, BTN);
    await until(pg, CARD, { timeout: 3000, label: 'the relay card' });
    const card = await pg.evaluate(`(() => {
        const c = document.querySelector('.oc-pcard--relay');
        return {
            cls: c.className, name: c.querySelector('.oc-pcard-name').textContent,
            handle: c.querySelector('.oc-pcard-handle').textContent,
            logo: c.querySelector('.oc-pcard-av .oc-plat').getAttribute('title'),
            mark: c.querySelector('.oc-pcard-av .oc-plat').textContent,
            where: c.querySelector('.oc-pcard-where') ? c.querySelector('.oc-pcard-where').textContent.replace(/\\s+/g, ' ').trim() : '',
            acts: [...c.querySelectorAll('.oc-pcard-act')].map((x) => x.textContent.trim()),
        };
    })()`);
    assert.strictEqual(card.name, NAME);
    assert.strictEqual(card.handle, 'Kick');
    assert.strictEqual(card.logo, 'From Kick');
    assert.strictEqual(card.mark, 'From Kick', 'the mark is the Kick logo, titled');
    assert.match(card.where, /^Said in .*Alex/, 'the card says where the line was said');
    assert.deepStrictEqual(card.acts, ['Hide their lines'], 'one action, hiding their lines');

    // Global names a room once, on the room card's first line; a later line in the same card was said there too.
    const lines = await pg.evaluate(`[...document.querySelectorAll('.oc-global-room .oc-msg')].map((li) => ({
        relay: li.dataset.relayId || '', tag: !!li.querySelector('.oc-global-room-link'),
    }))`);
    const later = lines.find((l, i) => i > 0 && l.relay && !l.tag);
    assert.ok(later, 'a relayed line that is not the first of its room card: ' + JSON.stringify(lines));
    await press(pg, 'Escape');
    await until(pg, '!' + CARD, { timeout: 3000, label: 'Escape closes the card' });
    await click(pg, `.oc-msg[data-relay-id="${later.relay}"] button.oc-relay-name`);
    await until(pg, CARD, { timeout: 3000, label: 'the later line\'s card' });
    const laterWhere = await pg.evaluate(`(() => {
        const w = document.querySelector('.oc-pcard--relay .oc-pcard-where');
        return w ? w.textContent.replace(/\\s+/g, ' ').trim() : '';
    })()`);
    assert.match(laterWhere, /^Said in Alex’s room$/, 'a later line in the room card says where it was said too');
    await press(pg, 'Escape');
    await until(pg, '!' + CARD, { timeout: 3000, label: 'Escape closes the card' });
    await click(pg, BTN);
    await until(pg, CARD, { timeout: 3000, label: 'the relay card again' });

    await click(pg, HIDE);
    await until(pg, `!!document.querySelector('.oc-hidden-row')`, { timeout: 3000, label: 'the hidden row' });
    const look = (key) => pg.evaluate(`(() => {
        const line = document.querySelector('.oc-msg[data-relay-id="${key}"]');
        const toast = document.querySelector('.oc-toast');
        return {
            ls: localStorage.getItem('ov-chat-hidden-relays'),
            hidden: getComputedStyle(line).display === 'none',
            rows: document.querySelectorAll('.oc-hidden-row').length,
            row: document.querySelector('.oc-hidden-row') ? document.querySelector('.oc-hidden-row').textContent.trim() : null,
            toast: toast ? toast.textContent.replace(/\\s+/g, ' ').trim() : null,
        };
    })()`);
    let state = await look(KEY);
    assert.strictEqual(state.ls, JSON.stringify([KEY]), 'hidden per platform+name in localStorage');
    assert.strictEqual(state.hidden, true, 'the relayed line is hidden');
    assert.strictEqual(state.row, '1 hidden line', 'a one-line row says how many are hidden');
    assert.match(state.toast, /Undo/, 'a toast offers Undo');

    // Expand on click: the line comes back; the hide key stays until Undo.
    await click(pg, '.oc-hidden-toggle');
    await b.eventually(async () => {
        state = await look(KEY);
        assert.deepStrictEqual([state.rows, state.hidden], [0, false], 'clicking the row expands the hidden lines');
    }, { timeout: 3000 });
    assert.strictEqual(state.ls, JSON.stringify([KEY]), 'expanding is not unhiding');

    // Hide again, then Undo from the toast.
    await click(pg, BTN);
    await click(pg, HIDE);
    await click(pg, '.oc-toast-act');
    await b.eventually(async () => {
        const s = await look(KEY);
        assert.deepStrictEqual({ ls: s.ls, rows: s.rows, hidden: s.hidden, toast: !!s.toast }, { ls: null, rows: 0, hidden: false, toast: false }, 'Undo brings the lines back and clears the key');
    }, { timeout: 3000 });

    // A reload with the person hidden collapses the server-rendered lines at once.
    await click(pg, BTN);
    await click(pg, HIDE);
    await until(pg, `localStorage.getItem('ov-chat-hidden-relays') === ${JSON.stringify(JSON.stringify([KEY]))}`, { timeout: 3000, label: 'hidden again' });
    await pg.evaluate('window.__beforeReload = true');
    await pg.send('Page.reload');
    await until(pg, `!window.__beforeReload && !!document.querySelector('.oc-hidden-row')`, { timeout: 5000, label: 'the hidden row after a reload' });
    const reloaded = await look(KEY);
    assert.deepStrictEqual({ row: reloaded.row, hidden: reloaded.hidden }, { row: '1 hidden line', hidden: true }, 'the saved hide applies after a reload');
    assert.deepStrictEqual(pageErrors(pg), [], 'no page errors');
    await pg.close(); await ctx.dispose();
});

t.run(async () => { if (browser) await browser.close(); if (h && h.close) await h.close(); });
