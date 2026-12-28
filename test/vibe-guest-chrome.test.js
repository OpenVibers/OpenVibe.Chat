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
const { findChrome } = require('openvibe-shared/browser-harness');
const { boot, suite } = require('./helpers');
let chromium;
try { ({ chromium } = require('/home/workstation/openvibe/work/OpenVibe.Games/node_modules/playwright')); } catch { /* optional browser harness */ }
if (!chromium) try { ({ chromium } = require('playwright')); } catch { /* optional browser harness */ }
const t = suite('vibe guest Chrome');
const chrome = findChrome();
if (process.env.OV_SKIP_BROWSER === '1' || !chromium || !chrome) { console.log('vibe guest Chrome: skipped (Chrome unavailable)'); process.exit(0); }
const STUB = `window.__asks = []; window.OpenVibeGuestAsk = {
  ask: function (text, o) { window.__asks.push([text, o && o.site]);
    if (window.__mode === 'limit') return Promise.reject(Object.assign(new Error("That was today's 3 guest questions. Sign in (free) to ask up to 100 a day."), { status: 429, code: 'guest.limit' }));
    return Promise.resolve({ answer: '**Yes.** Press Go live on openvibe.live.', model: 'cheap', left: 2 }); },
  limited: function (e) { return !!e && (e.status === 429 || e.status === 503); } };`;
let h, browser;
t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    browser = await chromium.launch({ executablePath: chrome, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
});
t('a guest is answered in the thread; the limit says to sign in', async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await page.route('**/shared/ov-guest-ask.js', (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: STUB }));
    await page.goto(h.base + '/vibe', { waitUntil: 'load' });
    const box = page.locator('#vb-composer [data-ovt-text]');
    assert.equal(await box.getAttribute('placeholder'), 'Ask Vibe: three free questions a day');
    await box.fill('Can I stream without OBS?');
    await page.locator('#vb-composer [data-ovt-send]').click();
    await page.locator('.vb-guest-note').waitFor({ timeout: 5000 });
    assert.equal(await page.locator('.ovt-you .ovt-bubble').last().getAttribute('data-raw'), 'Can I stream without OBS?');
    assert.equal(await page.locator('.ovt-answer strong').first().innerText(), 'Yes.', 'the answer is rendered');
    assert.match(await page.locator('.vb-guest-note').innerText(), /^2 more today as an anon\. Sign in \(free\) for 100 a day$/);
    assert.equal(await page.locator('.vb-guest-signin').getAttribute('href'), '/auth/login?next=%2Fvibe');
    assert.equal(new URL(page.url()).pathname, '/vibe', 'the visitor stays');
    assert.deepEqual(await page.evaluate(() => window.__asks), [['Can I stream without OBS?', 'chat']]);
    assert.equal(await box.inputValue(), '', 'the box is cleared');

    await page.evaluate(() => { window.__mode = 'limit'; });
    await box.fill('And clips?');
    // The send button comes back in with its own motion as the words are typed; the form is sent the way the button
    // sends it (a click at the moment it moves lands on the form).
    await page.evaluate(() => document.getElementById('vb-composer').requestSubmit(document.querySelector('#vb-composer [data-ovt-send]')));
    await page.locator('.vb-guest-note.oc-error').waitFor({ timeout: 5000 });
    assert.match(await page.locator('.vb-guest-note.oc-error').innerText(), /Sign in \(free\) to ask up to 100 a day\. Sign in \(free\)$/);
    assert.equal(await box.inputValue(), '', 'a limit does not put the words back');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    await page.close();
});
t('a guest who picked three models is told Auto answered, and the sign-in carries the picks (12-08)', async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await page.route('**/shared/ov-guest-ask.js', (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: STUB }));
    await page.route('**/api/vibe/models', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ models: [] }) }));
    await page.goto(h.base + '/vibe?models=a-model,b-model,c-model', { waitUntil: 'load' });
    // The model chip is Shared's (ov-ai-choice, 12-12); the guest's line sits beside it.
    assert.match(await page.locator('.vb-model-guest').innerText(), /As an anon, Vibe answers with Auto\. Sign in \(free\) to pick models/);
    const box = page.locator('#vb-composer [data-ovt-text]');
    await box.fill('Which is fastest?');
    await page.evaluate(() => document.getElementById('vb-composer').requestSubmit(document.querySelector('#vb-composer [data-ovt-send]')));
    await page.locator('.vb-guest-note').waitFor({ timeout: 5000 });
    assert.match(await page.locator('.vb-guest-note').innerText(), /^Answered by Auto as an anon, not the 3 models you picked\. 2 more today as an anon\. Sign in \(free\) to ask them side by side$/);
    assert.equal(await page.locator('.vb-guest-signin').getAttribute('href'), '/auth/login?next=' + encodeURIComponent('/vibe?models=a-model,b-model,c-model'));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    await page.close();
});
// OpenVibe.Network's guest ask, stood in for (its replies as server/frame/guest-ask.js writes them, plan #329). The
// challenge is a real one: the page's ov-guest-ask.js solves it with WebCrypto.
function network(page, reply) {
    const salt = 'salt329', number = 7;
    const challenge = { algorithm: 'SHA-256', salt, maxnumber: 50, challenge: crypto.createHash('sha256').update(salt + number).digest('hex'), signature: 'x' };
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET, POST' };
    const posts = [];
    return page.route('https://openvibe.network/api/frame/ask/guest**', (route) => {
        const r = route.request();
        if (r.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
        if (r.method() === 'GET') return route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify(challenge) });
        posts.push(JSON.parse(r.postData()));
        const [status, body] = reply();
        return route.fulfill({ status, contentType: 'application/json', headers: cors, body: JSON.stringify(body) });
    }).then(() => posts);
}
async function ask(page, words, n) {
    const box = page.locator('#vb-composer [data-ovt-text]');
    await box.fill(words);
    await page.evaluate(() => document.getElementById('vb-composer').requestSubmit(document.querySelector('#vb-composer [data-ovt-send]')));
    await page.waitForFunction((k) => document.querySelectorAll('.vb-guest-note').length >= k, n, { timeout: 8000 });
    return { box, note: page.locator('.vb-guest-note').last() };
}
for (const [width, scheme] of [[390, 'dark'], [1280, 'light']]) {
    t(`a refusal is muted and keeps its words out; an empty reply is muted and puts them back (${width} px, ${scheme})`, async () => {
        const page = await browser.newPage({ viewport: { width, height: 844 }, colorScheme: scheme, ...(width < 500 ? { isMobile: true, hasTouch: true } : {}) });
        let next;
        const posts = await network(page, () => next);
        await page.goto(h.base + '/vibe', { waitUntil: 'load' });

        // Refused by OpenVibe.AI's floor: it counted, and Network says so.
        next = [422, { error: 'Vibe will not answer that. That counted: 2 guest questions left today.', code: 'guest.answer_refused', counted: true, left: 2 }];
        let { box, note } = await ask(page, 'Something Vibe will not answer', 1);
        assert.equal(await note.innerText(), 'Vibe will not answer that. That counted: 2 anon questions left today. Sign in (free) to ask more');
        assert.equal(await note.evaluate((n) => n.classList.contains('is-none') && !n.classList.contains('oc-error') && n.getAttribute('role')), 'status', 'a refusal is muted, not an alert');
        assert.equal(await box.inputValue(), '', 'a refusal does not put the words back');
        assert.equal(await page.locator('.ovt-answer').count(), 0, 'a refusal is not drawn as an answer');
        assert.equal(posts.length, 1);

        // An empty reply: it did not count, so the words come back to be asked another way.
        next = [502, { error: 'Vibe had no answer to that. Try asking another way. That did not count: 2 guest questions left today.', code: 'guest.answer_empty', counted: false, left: 2 }];
        ({ box, note } = await ask(page, 'A question with no answer', 2));
        assert.equal(await note.innerText(), 'Vibe had no answer to that. Try asking another way. That did not count: 2 anon questions left today. Sign in (free) to ask more');
        assert.equal(await note.evaluate((n) => n.classList.contains('is-none') && !n.classList.contains('oc-error') && n.getAttribute('role')), 'status');
        assert.equal(await box.inputValue(), 'A question with no answer', 'an empty reply puts the words back');
        assert.equal(await page.locator('.ovt-answer').count(), 0);

        // A 200 with no words counted: the page says so from Network's fields, and the words come back.
        next = [200, { answer: '  ', model: 'cheap', counted: true, left: 1 }];
        ({ box, note } = await ask(page, 'Blank?', 3));
        assert.equal(await note.innerText(), 'Vibe had no answer to that. Try asking another way. That counted: 1 anon question left today. Sign in (free) to ask more');
        assert.equal(await note.evaluate((n) => n.classList.contains('is-none')), true);
        assert.equal(await box.inputValue(), 'Blank?');
        assert.equal(await page.locator('.ovt-answer').count(), 0, 'a blank 200 is not drawn as an answer');

        // A refusal that took the last one: still muted, only the sign-in, the words kept out.
        next = [422, { error: 'Vibe will not answer that. That counted: no guest questions left today.', code: 'guest.answer_refused', counted: true, left: 0 }];
        ({ box, note } = await ask(page, 'Again, the same', 4));
        assert.equal(await note.innerText(), 'Vibe will not answer that. That counted: no anon questions left today. Sign in (free)');
        assert.equal(await note.evaluate((n) => n.classList.contains('is-none') && !n.classList.contains('oc-error')), true);
        assert.equal(await box.inputValue(), '');

        // A plain failure is still an error, and its words come back for a try again.
        next = [502, { error: 'Vibe could not answer right now. Try again in a moment. That did not count: no guest questions left today.', code: 'guest.answer_failed', counted: false, left: 1 }];
        ({ box, note } = await ask(page, 'Try once more', 5));
        assert.equal(await note.evaluate((n) => n.classList.contains('oc-error') && !n.classList.contains('is-none') && n.getAttribute('role')), 'alert');
        assert.equal(await box.inputValue(), 'Try once more');

        const look = await page.locator('.vb-guest-note.is-none').first().evaluate((n) => { const c = getComputedStyle(n); return { color: c.color, body: getComputedStyle(document.body).color }; });
        assert.notEqual(look.color, look.body, 'muted: not the body\'s colour');
        const link = await page.locator('.vb-guest-note.is-none .vb-guest-signin').first().evaluate((a) => a.getAttribute('href'));
        assert.equal(link, '/auth/login?next=%2Fvibe');
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, 'no sideways scroll');
        await page.close();
    });
}
t('two sends at once, while the guest script loads, ask Network once', async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const posts = await network(page, () => [200, { answer: 'Once.', model: 'cheap', counted: true, left: 2 }]);
    await page.goto(h.base + '/vibe', { waitUntil: 'load' });
    await page.locator('#vb-composer [data-ovt-text]').fill('Only once?');
    await page.evaluate(() => { const f = document.getElementById('vb-composer'), b = f.querySelector('[data-ovt-send]'); f.requestSubmit(b); f.requestSubmit(b); });
    await page.locator('.vb-guest-note').waitFor({ timeout: 8000 });
    await page.waitForTimeout(500);
    assert.equal(posts.length, 1, 'one question asked');
    assert.equal(await page.locator('.ovt-you').count(), 1, 'one turn drawn');
    await page.close();
});
t('no guest core (an older openvibe-shared): sign in as before', async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.route('**/shared/ov-guest-ask.js', (route) => route.fulfill({ status: 404, body: '' }));
    await page.route('**/auth/login**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<p>sign in</p>' }));
    await page.goto(h.base + '/vibe', { waitUntil: 'load' });
    await page.locator('#vb-composer [data-ovt-text]').fill('Hello?');
    await page.locator('#vb-composer [data-ovt-send]').click();
    await page.waitForURL('**/auth/login?next=%2Fvibe', { timeout: 5000 });
    await page.close();
});
t('done', async () => { await browser.close(); await h.close(); });
t.run();
