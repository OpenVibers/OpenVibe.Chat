'use strict';
// Send directly from a saved Chat room before opening Shared's picker. Provider calls are recorded by inert stubs.
const assert = require('node:assert/strict');
const net = require('node:net');
const { ids } = require('openvibe-contracts');
const chrome = require('openvibe-shared/browser-harness');
const { boot } = require('./helpers');
if (process.env.OV_SKIP_BROWSER === '1' || !chrome.findChrome()) {
    console.log('vibe-compare-routing-chrome: skipped (Chrome unavailable)');
    process.exit(0);
}

const AUTO = 'openvibe/auto', LEGACY_AUTO = 'openvibe', ECONOMY = 'openvibe/economy', CHEAP = 'openvibe/cheapest';
const ONE = 'maker/one', TWO = 'maker/two';
(async () => {
    const port = await new Promise(resolve => {
        const reservation = net.createServer().listen(0, '127.0.0.1', () => {
            const port = reservation.address().port;
            reservation.close(() => resolve(port));
        });
    });
    const origin = 'http://127.0.0.1:' + port;
    const h = await boot({ env: { CHAT_WEB_URL: origin, ALLOWED_ORIGINS: origin, PORT: String(port) } });
    // Use the real room page's SSR state and real browser script, without booting unrelated shared shell assets.
    // All API requests still go to the actual Chat routes under the same origin and session.
    const fixtures = new Map();
    const app = h.server.listeners('request')[0];
    h.server.removeListener('request', app);
    h.server.on('request', (req, res) => {
        const html = req.method === 'GET' && fixtures.get(req.url);
        if (!html) return app(req, res);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.end(html);
    });
    const client = require('../server/ai/client'), vibe = require('../server/rooms/vibe'), compare = require('../server/rooms/vibe-compare');
    const seen = [];
    client._setClient({ runs: { create: async () => ({ run: { status: 'succeeded', output: {
        choices: [{ message: { content: 'Stubbed ordinary Vibe answer.' }, finish_reason: 'stop' }],
    } } }) } });
    client._setComplete(async ({ model }) => {
        seen.push(model);
        return { text: 'Stubbed model answer.', provider: 'test', ms: 0, cost_usd: 0, run_id: 'fixture-run' };
    });
    const browser = await chrome.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    try {
        const fixturesToSend = [
            [390, [AUTO, ONE, ECONOMY], [ONE]],
            [1280, [LEGACY_AUTO, TWO, ECONOMY], [TWO]],
            [390, [AUTO, ONE, CHEAP], [ONE]],
            [1280, [CHEAP, TWO, ONE], [TWO, ONE]],
            [390, [AUTO, CHEAP], []],
            [1280, [CHEAP], [CHEAP]],
            [390, [], [ONE], [ECONOMY, ONE, LEGACY_AUTO]],
            [1280, [], [TWO], [LEGACY_AUTO, ECONOMY, TWO]],
            // New chat comparing only routing modes is ordinary Vibe, still in a new chat.
            [390, [], [], [AUTO, CHEAP]],
            [1280, [], [], [LEGACY_AUTO, ECONOMY]],
        ];
        for (const [i, [width, saved, sent, queryModels]] of fixturesToSend.entries()) {
            const person = h.addUser('fixturecompare' + i, { subject: ids.newId('user') });
            const user = h.live.users.get(person.id);
            await h.ctx.upsertUser(user);
            const room = queryModels ? null : await vibe.createRoom(user, 'Fictional saved room');
            // New chat while another chat moved in the last six hours: the server would resume that one without fresh.
            const recent = queryModels ? await vibe.createRoom(user, 'Fictional recent chat') : null;
            const savedRow = () => h.db.get('SELECT models::text AS models, system_prompt, temperature FROM vibe_chat_settings WHERE room_id = ?', [room.id]);
            if (room) await compare.saveSettings(room, { models: saved, system_prompt: 'Saved locally', temperature: 0.4 });
            const before = room && await savedRow();
            const path = queryModels ? '/vibe?' + new URLSearchParams({ models: queryModels.join(',') }) : '/vibe/' + room.slug;
            const rendered = await fetch(h.base + path, { headers: { Cookie: 'ov_token=' + person.token } });
            assert.equal(rendered.status, 200);
            const html = await rendered.text();
            const modelState = /window\.__OV_PAGE = (\{[^\n]*\});/.exec(html)?.[1];
            assert.ok(modelState, 'the actual room rendered its Vibe page state');
            assert.deepEqual(JSON.parse(modelState).chat.models, saved);
            fixtures.set(path, `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<main id="vb"><div data-ovt><form method="post" id="vb-composer" action="${path}">
<textarea id="vb-system-prompt"></textarea><input id="vb-temperature" type="number" min="0" max="2" step="0.1">
<textarea data-ovt-text required></textarea><button data-ovt-send type="submit">Send</button></form></div></main>
<script>window.__OV_PAGE = ${modelState};</script><script src="/web/vibe.js" defer></script>`);
            const ctx = await browser.newContext(), pg = await chrome.openPage(browser, ctx, { width, height: 844, block: ['https://*/*'] });
            const requests = [];
            pg.on('Network.requestWillBeSent', ({ request }) => {
                if (/^\/api\/vibe\/(ask|settings|choices\/)/.test(new URL(request.url).pathname)) {
                    requests.push({ path: new URL(request.url).pathname, method: request.method, payload: JSON.parse(request.postData || '{}') });
                }
            });
            const cursor = seen.length;
            try {
                await pg.send('Network.setCookie', { name: 'ov_token', value: person.token, url: h.base });
                await pg.goto(h.base + path, { quietMs: 150, maxMs: 5000 });
                await chrome.eventually(async () => {
                    assert.equal(await pg.evaluate("document.readyState", 4000), 'complete');
                    assert.ok(pg.state.urls.some(url => /\/web\/vibe\.js(?:\?|$)/.test(url)));
                    assert.equal(await pg.evaluate("document.querySelector('#vb-composer [data-ovt-text]').disabled", 4000), false);
                }, { timeout: 15000 });
                assert.deepEqual(await pg.evaluate('window.__OV_PAGE.chat.models'), saved, 'SSR injects the actual unmodified saved list');
                await pg.evaluate(`(() => {
                    const form = document.getElementById('vb-composer');
                    const text = form.querySelector('[data-ovt-text]');
                    text.value = 'Send a fictional model question immediately.';
                    text.dispatchEvent(new Event('input', { bubbles: true }));
                    if (!form.checkValidity()) throw new Error('The fixture composer is invalid');
                    form.requestSubmit(form.querySelector('[data-ovt-send]'));
                    return window.__OV_PAGE.chat.models;
                })()`).then(models => assert.deepEqual(models, saved, 'sending does not mutate the page settings array'));
                await chrome.eventually(async () => {
                    const sends = requests.filter(r => r.path === '/api/vibe/ask');
                    assert.equal(sends.length, 1, JSON.stringify({ urls: pg.state.urls.slice(-16), errors: pg.state.errors.slice(-8) }));
                    assert.deepEqual(sends[0].payload.models, sent, `${width}px ${JSON.stringify(queryModels || saved)}`);
                    assert.equal(sends[0].payload.slug, room ? room.slug : null);
                    const r = await h.http('GET', room ? `/api/vibe/chat?slug=${room.slug}` : '/api/vibe/chat', { token: person.token });
                    const asked = r.body?.messages?.find(m => m.from === 'you');
                    assert.ok(asked);
                    if (recent) assert.notEqual(r.body.chat.slug, recent.slug, 'New chat did not post into the recent chat');
                    assert.equal(sends[0].payload.fresh, room ? undefined : true, 'only New chat asks for a new chat');
                    if (sent.length) assert.deepEqual(asked.answers?.map(a => [a.model, a.status]), sent.map(m => [m, 'finished']));
                    else {
                        assert.equal(asked.answers, undefined);
                        assert.ok(r.body.messages.some(m => m.from === 'vibe' && m.text === 'Stubbed ordinary Vibe answer.'));
                    }
                });
                assert.deepEqual([...seen.slice(cursor)].sort(), [...sent].sort(), 'the provider stub received exactly the selected lanes');
                assert.deepEqual(requests.filter(r => r.method === 'PUT' || r.path === '/api/vibe/settings'), [], 'sending made no picker or settings save request');
                if (room) assert.deepEqual(await savedRow(), before, 'the stored list and answer settings did not change');
                if (recent) {
                    const kept = await h.http('GET', `/api/vibe/chat?slug=${recent.slug}`, { token: person.token });
                    assert.equal(kept.status, 200, kept.text);
                    assert.deepEqual(kept.body.messages, [], 'the recent chat is left as it was');
                    assert.deepEqual((await compare.settings(recent)).models, [], 'and its settings too');
                }
            } finally { await pg.close(); await ctx.dispose(); }
        }
        console.log('vibe-compare-routing-chrome: 6 saved-room sends and 4 New chat model links at 390/1280 (never into the recent chat), untouched picker, 0/1/2 concrete lanes and a single Cheapest');
    } finally {
        client._setComplete(null); client._setClient(null);
        await browser.close();
        await h.close();
    }
})().then(() => process.exit(0), err => { console.error(err); process.exit(1); });
