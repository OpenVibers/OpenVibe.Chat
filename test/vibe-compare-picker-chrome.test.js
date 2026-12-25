'use strict';
// The pinned Shared picker used to turn [Auto, Economy] into a singleton Economy POST.
// Run the actual Shared assets and Chat composer against inert local handlers.
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const chrome = require('openvibe-shared/browser-harness');
const { render } = require('openvibe-shared/ov-ai-choice');

if (process.env.OV_SKIP_BROWSER === '1' || !chrome.findChrome()) {
    console.log('vibe-compare-picker-chrome: skipped (Chrome unavailable)');
    process.exit(0);
}
const AUTO = 'openvibe/auto', ECONOMY = 'openvibe/economy', BALANCED = 'openvibe/balanced', SECOND = 'fixture/second-model';
const options = [[AUTO, 'Auto'], [ECONOMY, 'Economy'], [BALANCED, 'Balanced'], [SECOND, 'Second fixture model']].map(([model, name]) => ({ model, name, source: 'openvibe' }));
const byPath = new Map();
const shared = path.dirname(require.resolve('openvibe-shared/browser-harness'));
for (const name of ['ov-ai-choice.js', 'ov-ai-choice.css', 'theme-loader.js', 'kit.css']) byPath.set('/' + name, fs.readFileSync(path.join(shared, name)));
byPath.set('/web/vibe.js', fs.readFileSync(path.join(__dirname, '../public/web/vibe.js')));
const picker = render({ task: 'chat.reply', label: 'Vibe', endpoint: '/api/vibe/choices', saveEndpoint: '/api/vibe/choices', compare: 3, sources: ['openvibe'] });
const posts = [];
const pageState = { chat: { view: 'vibe', signedIn: true, room: 'fixture', models: [], enabled: true } };
const roomPath = '/vibe/fixture', newPath = '/vibe', messagesPath = '/api/chat/rooms/fixture/messages', agentPath = '/api/chat/vibe/fixture/ask';
const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://fixture.test'), p = u.pathname;
    const json = (body, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && byPath.has(p)) {
        res.writeHead(200, { 'Content-Type': p.endsWith('.css') ? 'text/css' : 'application/javascript' });
        return res.end(byPath.get(p));
    }
    if (req.method === 'GET' && p === '/api/vibe/choices') {
        return json({ choice: options[0], recommended: options[0], options: { openvibe: options } });
    }
    if (req.method === 'POST' && ['/api/vibe/settings', '/api/vibe/ask', '/api/vibe/pick', messagesPath, agentPath].includes(p)) {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        posts.push({ path: p, body: JSON.parse(raw) });
        if (p === '/api/vibe/settings') return json({ ok: true });
        if (p === '/api/vibe/pick') return json({ chat: { slug: 'fixture' }, model: ECONOMY });
        // Stop at the real outbound request, not at a provider or another page.
        return json({ error: 'Fictional fixture does not run models' }, 422);
    }
    if (req.method !== 'GET' || (p !== roomPath && p !== newPath)) { res.writeHead(404); return res.end(); }
    // New chat renders the same page without a room (server/web/vibe-pages.js).
    const state = p === newPath ? { chat: { ...pageState.chat, room: null } } : pageState;
    const theme = u.searchParams.get('theme') === 'paper' ? 'paper' : 'abyss';
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
        + '<script>localStorage.setItem("ov_theme",JSON.stringify({id:' + JSON.stringify(theme) + '}));</script><script src="/theme-loader.js"></script>'
        + '<link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/ov-ai-choice.css">'
        + '<main id="vb"><div data-ovt><ol class="ovt-thread" data-ovt-thread></ol><form id="vb-composer" method="post">'
        + '<div class="vb-model-picker">' + picker + '</div><textarea id="vb-system-prompt"></textarea>'
        + '<input id="vb-temperature" type="number" min="0" max="2" step="0.1"><textarea data-ovt-text required></textarea>'
        + '<input type="radio" name="mode" value="chat" checked><input type="radio" name="mode" value="research">'
        + '<button data-ovt-send type="submit">Send</button></form>'
        + '<div data-vb-question="41"><button data-vb-pick="' + ECONOMY + '" data-vb-message="41">Continue with this one</button></div>'
        + '</div></main><script>window.__OV_PAGE=' + JSON.stringify(state) + '</script>'
        + '<script src="/ov-ai-choice.js" defer></script><script src="/web/vibe.js" defer></script>');
});

// Compare offers concrete models only; Auto and Economy remain standalone routes.
const MODES = { edits: ['compare'], raw: AUTO, settings: [[]], models: [] };
const CONCRETE = { edits: ['compare', 'Balanced', 'Second fixture model'], raw: [BALANCED, SECOND], settings: [[], [BALANCED], [BALANCED, SECOND]], models: [BALANCED, SECOND] };
const extras = [
    CONCRETE,
    { edits: ['Economy'], raw: ECONOMY, settings: [[ECONOMY]], models: [ECONOMY] },
    { edits: ['Economy', 'compare'], raw: ECONOMY, settings: [[ECONOMY], [ECONOMY]], models: [ECONOMY] },
    { ...CONCRETE, resume: true, models: [ECONOMY] },
];
const RESEARCH = { ...CONCRETE, mode: true };
const CLEAR = { edits: ['Economy', 'Auto'], raw: AUTO, settings: [[ECONOMY], []], clear: true };
// New chat has no room to save into, and its send must start a new chat rather than resume the latest one.
const NEW_CHAT = [
    { ...MODES, page: newPath, settings: [], fresh: true },
    { ...CONCRETE, page: newPath, settings: [], fresh: true },
];

(async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    let browser;
    try {
        browser = await chrome.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        const origin = 'http://127.0.0.1:' + server.address().port;
        const views = [[390, 'paper', 'light'], [390, 'abyss', 'dark'], [1280, 'paper', 'light'], [1280, 'abyss', 'dark']];
        for (const [i, [width, theme, themeMode]] of views.entries()) {
            const ctx = await browser.newContext(), tab = await chrome.openPage(browser, ctx, { width, height: 844, block: ['https://*/*'] });
            try {
                for (const [j, test] of [MODES, extras[i], ...(i === 0 ? [CLEAR] : []), ...(i === 3 ? [RESEARCH] : []), ...NEW_CHAT].entries()) {
                    const start = posts.length;
                    await tab.goto(origin + (test.page || roomPath) + '?' + new URLSearchParams({ theme, case: j }), { quietMs: 125, maxMs: 7000 });
                    await chrome.eventually(async () => {
                        assert.ok(await tab.evaluate('document.querySelector("[data-ai-choice][data-ready]") != null'));
                        assert.deepEqual(await tab.evaluate('[innerWidth, document.documentElement.dataset.themeMode]'), [width, themeMode]);
                    });
                    await tab.evaluate('document.querySelector("[data-ai-open]").click()');
                    await chrome.eventually(async () => assert.equal(await tab.evaluate('document.querySelectorAll(".ov-ai-option").length'), 4));
                    assert.equal(posts.length, start, 'mount and open are not room edits');
                    for (const edit of test.edits) {
                        if (edit === 'compare') {
                            await tab.evaluate('document.querySelector(".ov-ai-switch").click()');
                            await chrome.eventually(async () => assert.deepEqual(await tab.evaluate('[...document.querySelectorAll(".ov-ai-option")].map(b => b.querySelector("strong").firstChild.textContent.trim()).sort()'), ['Balanced', 'Second fixture model'], 'Compare lists concrete models only'));
                        }
                        else await tab.evaluate('[...document.querySelectorAll(".ov-ai-option")].find(b => b.querySelector("strong").firstChild.textContent.trim() === ' + JSON.stringify(edit) + ').click()');
                    }
                    const selected = await tab.evaluate('JSON.parse(document.querySelector("[data-ai-value]").value)');
                    assert.deepEqual(Array.isArray(selected) ? selected.map(c => c.model) : selected.model, test.raw, 'the pinned picker produced the expected route or concrete selection');
                    await chrome.eventually(() => assert.equal(posts.length, start + test.settings.length));
                    await tab.evaluate('document.querySelector(".ov-ai-x").click()');
                    if (test.resume) {
                        await tab.evaluate('document.querySelector("[data-vb-pick]").click()');
                        await chrome.eventually(async () => assert.equal(await tab.evaluate('document.querySelector("[data-ai-label]").textContent.toLowerCase()'), 'economy'));
                        assert.deepEqual(posts.at(-1), { path: '/api/vibe/pick', body: { message_id: 41, model: ECONOMY } });
                    }
                    const beforeSend = posts.length;
                    if (test.mode) await tab.evaluate('document.querySelector("input[value=research]").checked = true');
                    await tab.evaluate('(() => { const form = document.getElementById("vb-composer"); form.querySelector("[data-ovt-text]").value = "Fictional test message"; form.requestSubmit(form.querySelector("[data-ovt-send]")); })()');
                    await chrome.eventually(() => assert.equal(posts.length, beforeSend + 1));
                    assert.equal(posts[beforeSend].path, test.clear ? messagesPath : test.mode ? agentPath : '/api/vibe/ask');
                    assert.deepEqual(posts[beforeSend].body.models, test.mode ? undefined : test.models, [width, themeMode, test.edits].join(' '));
                    if (test.mode) assert.equal(posts[beforeSend].body.mode, 'research');
                    else if (!test.clear) {
                        assert.equal(posts[beforeSend].body.slug, test.page === newPath ? null : 'fixture');
                        assert.equal(posts[beforeSend].body.fresh, test.fresh, 'New chat asks for a new chat; a room page names its room');
                    }
                    assert.deepEqual(posts.slice(start, start + test.settings.length).map(({ path, body }) => [path, body.models]),
                        test.settings.map(models => ['/api/vibe/settings', models]), 'explicit edits save the effective choice; sending never saves it');
                }
            } finally { await tab.close(); await ctx.dispose(); }
        }
        console.log('vibe-compare-picker-chrome: real picker at 390/1280 light/dark; no alias-only lanes, singleton and Continue preserved, Auto clears, New chat stays new');
    } finally {
        if (browser) await browser.close();
        await new Promise(resolve => server.close(resolve));
    }
})().then(() => process.exit(0), err => { console.error(err); process.exit(1); });
