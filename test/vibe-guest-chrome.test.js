'use strict';
/**
 * A guest asks Vibe on openvibe.chat/vibe (2026-11-20; the plan's §V.1 guests, the owner's register #801). Signed out,
 * the box said "you will sign in first" and sent the visitor to sign in. In a real Chrome, with openvibe-shared's guest
 * core (ov-guest-ask.js) stood in for:
 *   - a question is answered in the page's own thread (the answer rendered, how many are left, the sign-in link), and
 *     the visitor stays on /vibe;
 *   - the day's limit says so with the sign-in, and the words do not come back to the box;
 *   - with no guest core (an older openvibe-shared), the visitor signs in as before.
 * Plan #329 (12-24), with Shared's real ov-guest-ask.js and only OpenVibe.Network stood in for: a refusal is drawn muted
 * with Network's receipt and the sign-in, and its words stay out of the box (asking again would count again); an empty
 * reply (a 502 or a blank 200) is drawn muted and its words go back to the box; neither is drawn as an answer.
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const b = require('openvibe-shared/browser-harness');
const { boot, suite } = require('./helpers');
const { needChrome, until, click, type, scheme, route, warm } = require('./helpers/chrome-input');
needChrome('vibe guest Chrome');
const t = suite('vibe guest Chrome');
const STUB = `window.__asks = []; window.OpenVibeGuestAsk = {
  ask: function (text, o) { window.__asks.push([text, o && o.site]);
    if (window.__mode === 'limit') return Promise.reject(Object.assign(new Error("That was today's 3 guest questions. Sign in (free) to ask up to 100 a day."), { status: 429, code: 'guest.limit' }));
    return Promise.resolve({ answer: '**Yes.** Press Go live on openvibe.live.', model: 'cheap', left: 2 }); },
  limited: function (e) { return !!e && (e.status === 429 || e.status === 503); } };`;
const BOX = '#vb-composer [data-ovt-text]', SEND = '#vb-composer [data-ovt-send]';
const js = (body) => ({ headers: { 'content-type': 'application/javascript' }, body });
const text = (page, sel, nth = -1) => page.evaluate(`[...document.querySelectorAll(${JSON.stringify(sel)})].at(${nth})?.innerText`);
const value = (page) => page.evaluate(`document.querySelector(${JSON.stringify(BOX)}).value`);
const count = (page, sel) => page.evaluate(`document.querySelectorAll(${JSON.stringify(sel)}).length`);
let h, browser;
/** A page at `width` (a phone below 700 px: touch, mobile), its requests to `routes` (Fetch wildcard → handler) answered. */
async function open(width, routes = {}, colour) {
    const page = await b.openPage(browser, await browser.newContext(), { width, height: 844 });
    if (colour) await scheme(page, colour);
    const rules = Object.entries(routes).map(([pattern, fn]) => [new RegExp('^' + pattern.split('*').map((x) => x.replace(/[.?+^$()[\]{}|\\]/g, '\\$&')).join('.*') + '$'), fn]);
    if (rules.length) await route(page, Object.keys(routes), (r) => { const rule = rules.find(([re]) => re.test(r.url)); return rule ? rule[1](r) : null; });
    return page;
}
async function go(page, url) {
    await page.goto(url, { quietMs: 150, minMs: 0 });
    await until(page, `document.readyState === 'complete' && !!document.querySelector(${JSON.stringify(BOX)})`, { label: 'the composer' });
}
t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    browser = await b.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    // The first request of a fresh process minifies each asset (seconds under load): paid here, not in a page's ceiling.
    await warm(browser, [`${h.base}/vibe`, `${h.base}/vibe?models=a-model,b-model,c-model`], { width: 390, height: 844 });
});
t('a guest is answered in the thread; the limit says to sign in', async () => {
    const page = await open(390, { '*/shared/ov-guest-ask.js*': () => js(STUB) });
    await go(page, h.base + '/vibe');
    assert.equal(await page.evaluate(`document.querySelector(${JSON.stringify(BOX)}).getAttribute('placeholder')`), 'Ask Vibe: three free questions a day');
    await type(page, BOX, 'Can I stream without OBS?');
    await click(page, SEND);
    await until(page, `!!document.querySelector('.vb-guest-note')`, { timeout: 5000, label: 'the guest note' });
    assert.equal(await page.evaluate(`[...document.querySelectorAll('.ovt-you .ovt-bubble')].at(-1).getAttribute('data-raw')`), 'Can I stream without OBS?');
    assert.equal(await text(page, '.ovt-answer strong', 0), 'Yes.', 'the answer is rendered');
    assert.match(await text(page, '.vb-guest-note'), /^2 more today as an anon\. Sign in \(free\) for 100 a day$/);
    assert.equal(await page.evaluate(`document.querySelector('.vb-guest-signin').getAttribute('href')`), '/auth/login?next=%2Fvibe');
    assert.equal(await page.evaluate('location.pathname'), '/vibe', 'the visitor stays');
    assert.deepEqual(await page.evaluate('window.__asks'), [['Can I stream without OBS?', 'chat']]);
    assert.equal(await value(page), '', 'the box is cleared');

    await page.evaluate(`window.__mode = 'limit'`);
    // Sends are mouse presses (as a phone sends after a tap). A tap itself can lose its click here: openvibe-shared
    // appbar.js (4.579.0, watchTyping) ends the press on a timer after pointerup, which can run before the tap's
    // mousedown takes the focus off the box; the bar comes back, the page rises 58 px and the click lands on the form.
    await type(page, BOX, 'And clips?');
    await click(page, SEND);
    await until(page, `!!document.querySelector('.vb-guest-note.oc-error')`, { timeout: 5000, label: 'the limit note' });
    assert.match(await text(page, '.vb-guest-note.oc-error', 0), /Sign in \(free\) to ask up to 100 a day\. Sign in \(free\)$/);
    assert.equal(await value(page), '', 'a limit does not put the words back');
    assert.equal(await page.evaluate('document.documentElement.scrollWidth'), 390);
    await page.close();
});
t('a guest who picked three models is told Auto answered, and the sign-in carries the picks (12-08)', async () => {
    const page = await open(390, {
        '*/shared/ov-guest-ask.js*': () => js(STUB),
        '*/api/vibe/models*': () => ({ headers: { 'content-type': 'application/json' }, body: { models: [] } }),
    });
    await go(page, h.base + '/vibe?models=a-model,b-model,c-model');
    // The model chip is Shared's (ov-ai-choice, 12-12); the guest's line sits beside it.
    await b.eventually(async () => assert.match(await text(page, '.vb-model-guest', 0) || '', /As an anon, Vibe answers with Auto\. Sign in \(free\) to pick models/));
    await type(page, BOX, 'Which is fastest?');
    await click(page, SEND);
    await until(page, `!!document.querySelector('.vb-guest-note')`, { timeout: 5000, label: 'the guest note' });
    assert.match(await text(page, '.vb-guest-note'), /^Answered by Auto as an anon, not the 3 models you picked\. 2 more today as an anon\. Sign in \(free\) to ask them side by side$/);
    assert.equal(await page.evaluate(`document.querySelector('.vb-guest-signin').getAttribute('href')`), '/auth/login?next=' + encodeURIComponent('/vibe?models=a-model,b-model,c-model'));
    assert.equal(await page.evaluate('document.documentElement.scrollWidth'), 390);
    await page.close();
});
// OpenVibe.Network's guest ask, stood in for (its replies as server/frame/guest-ask.js writes them, plan #329). The
// challenge is a real one: the page's ov-guest-ask.js solves it with WebCrypto.
function network(reply, posts) {
    const salt = 'salt329', number = 7;
    const challenge = { algorithm: 'SHA-256', salt, maxnumber: 50, challenge: crypto.createHash('sha256').update(salt + number).digest('hex'), signature: 'x' };
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET, POST', 'Content-Type': 'application/json' };
    return { 'https://openvibe.network/api/frame/ask/guest*': (r) => {
        if (r.method === 'GET') return { headers: cors, body: challenge };
        posts.push(JSON.parse(r.body));
        const [status, body] = reply();
        return { status, headers: cors, body };
    } };
}
async function ask(page, words, n) {
    await type(page, BOX, words);
    await click(page, SEND);
    await until(page, `document.querySelectorAll('.vb-guest-note').length >= ${n}`, { label: `note ${n}` });
    const note = (expr) => page.evaluate(`((n) => ${expr})([...document.querySelectorAll('.vb-guest-note')].at(-1))`);
    return { note, said: () => text(page, '.vb-guest-note') };
}
for (const [width, colour] of [[390, 'dark'], [1280, 'light']]) {
    t(`a refusal is muted and keeps its words out; an empty reply is muted and puts them back (${width} px, ${colour})`, async () => {
        let next;
        const posts = [];
        const page = await open(width, network(() => next, posts), colour);
        await go(page, h.base + '/vibe');

        // Refused by OpenVibe.AI's floor: it counted, and Network says so.
        next = [422, { error: 'Vibe will not answer that. That counted: 2 guest questions left today.', code: 'guest.answer_refused', counted: true, left: 2 }];
        let { note, said } = await ask(page, 'Something Vibe will not answer', 1);
        assert.equal(await said(), 'Vibe will not answer that. That counted: 2 anon questions left today. Sign in (free) to ask more');
        assert.equal(await note(`n.classList.contains('is-none') && !n.classList.contains('oc-error') && n.getAttribute('role')`), 'status', 'a refusal is muted, not an alert');
        assert.equal(await value(page), '', 'a refusal does not put the words back');
        assert.equal(await count(page, '.ovt-answer'), 0, 'a refusal is not drawn as an answer');
        assert.equal(posts.length, 1);

        // An empty reply: it did not count, so the words come back to be asked another way.
        next = [502, { error: 'Vibe had no answer to that. Try asking another way. That did not count: 2 guest questions left today.', code: 'guest.answer_empty', counted: false, left: 2 }];
        ({ note, said } = await ask(page, 'A question with no answer', 2));
        assert.equal(await said(), 'Vibe had no answer to that. Try asking another way. That did not count: 2 anon questions left today. Sign in (free) to ask more');
        assert.equal(await note(`n.classList.contains('is-none') && !n.classList.contains('oc-error') && n.getAttribute('role')`), 'status');
        assert.equal(await value(page), 'A question with no answer', 'an empty reply puts the words back');
        assert.equal(await count(page, '.ovt-answer'), 0);

        // A 200 with no words counted: the page says so from Network's fields, and the words come back.
        next = [200, { answer: '  ', model: 'cheap', counted: true, left: 1 }];
        ({ note, said } = await ask(page, 'Blank?', 3));
        assert.equal(await said(), 'Vibe had no answer to that. Try asking another way. That counted: 1 anon question left today. Sign in (free) to ask more');
        assert.equal(await note(`n.classList.contains('is-none')`), true);
        assert.equal(await value(page), 'Blank?');
        assert.equal(await count(page, '.ovt-answer'), 0, 'a blank 200 is not drawn as an answer');

        // A refusal that took the last one: still muted, only the sign-in, the words kept out.
        next = [422, { error: 'Vibe will not answer that. That counted: no guest questions left today.', code: 'guest.answer_refused', counted: true, left: 0 }];
        ({ note, said } = await ask(page, 'Again, the same', 4));
        assert.equal(await said(), 'Vibe will not answer that. That counted: no anon questions left today. Sign in (free)');
        assert.equal(await note(`n.classList.contains('is-none') && !n.classList.contains('oc-error')`), true);
        assert.equal(await value(page), '');

        // A plain failure is still an error, and its words come back for a try again.
        next = [502, { error: 'Vibe could not answer right now. Try again in a moment. That did not count: no guest questions left today.', code: 'guest.answer_failed', counted: false, left: 1 }];
        ({ note } = await ask(page, 'Try once more', 5));
        assert.equal(await note(`n.classList.contains('oc-error') && !n.classList.contains('is-none') && n.getAttribute('role')`), 'alert');
        assert.equal(await value(page), 'Try once more');

        const look = await page.evaluate(`(() => { const n = document.querySelector('.vb-guest-note.is-none'); return { color: getComputedStyle(n).color, body: getComputedStyle(document.body).color }; })()`);
        assert.notEqual(look.color, look.body, 'muted: not the body\'s colour');
        assert.equal(await page.evaluate(`document.querySelector('.vb-guest-note.is-none .vb-guest-signin').getAttribute('href')`), '/auth/login?next=%2Fvibe');
        assert.equal(await page.evaluate('document.documentElement.scrollWidth'), width, 'no sideways scroll');
        await page.close();
    });
}
t('two sends at once, while the guest script loads, ask Network once', async () => {
    const posts = [];
    const page = await open(390, network(() => [200, { answer: 'Once.', model: 'cheap', counted: true, left: 2 }], posts));
    await go(page, h.base + '/vibe');
    await type(page, BOX, 'Only once?');
    // Two submits in one task, before the guest script can have loaded: the race this guards.
    await page.evaluate(`(() => { const f = document.getElementById('vb-composer'), s = f.querySelector('[data-ovt-send]'); f.requestSubmit(s); f.requestSubmit(s); })()`);
    await until(page, `!!document.querySelector('.vb-guest-note')`, { label: 'the guest note' });
    // Until the page's network has gone quiet: no second ask still on its way.
    await page.settle({ quietMs: 300, minMs: 0, maxMs: 5000 });
    assert.equal(posts.length, 1, 'one question asked');
    assert.equal(await count(page, '.ovt-you'), 1, 'one turn drawn');
    await page.close();
});
t('no guest core (an older openvibe-shared): sign in as before', async () => {
    const page = await open(390, {
        '*/shared/ov-guest-ask.js*': () => ({ status: 404, body: '' }),
        '*/auth/login*': () => ({ headers: { 'content-type': 'text/html' }, body: '<p>sign in</p>' }),
    });
    await go(page, h.base + '/vibe');
    await type(page, BOX, 'Hello?');
    await click(page, SEND);
    await until(page, `location.pathname + location.search === '/auth/login?next=%2Fvibe'`, { timeout: 5000, label: 'the sign-in page' });
    await page.close();
});
t('done', async () => { await browser.close(); await h.close(); });
t.run();
