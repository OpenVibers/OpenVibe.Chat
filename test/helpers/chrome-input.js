'use strict';
/**
 * Real input for the Chrome checks that run on openvibe-shared/browser-harness pages (launch + openPage): a click is
 * the browser's own mouse press (or, asked for, a tap), typing is the browser's own text input, and every wait
 * is eventually(): a ceiling, never a guess.
 *
 * needChrome(label) is the start of such a test: OV_SKIP_BROWSER=1 skips on purpose, no Chrome skips (the runner
 * lists it ○), and with OV_REQUIRE_BROWSER=1 (or the browser lane's OV_REQUIRE_CHROME=1, which the runner applies only to
 * *-chrome files) a missing Chrome fails the test instead.
 */
const { findChrome, eventually, openPage } = require('openvibe-shared/browser-harness');

function needChrome(label) {
    if (process.env.OV_SKIP_BROWSER === '1') { console.log(`${label}: skipped (OV_SKIP_BROWSER=1)`); process.exit(0); }
    const bin = findChrome();
    if (bin) return bin;
    const required = ['OV_REQUIRE_BROWSER', 'OV_REQUIRE_CHROME'].find((k) => process.env[k] === '1');
    if (required) { console.error(`${label}: no Chrome, and ${required}=1 (set CHROME_BIN)`); process.exit(1); }
    console.log(`${label}: skipped (no Chrome; set CHROME_BIN)`);
    process.exit(0);
}

const q = (s) => JSON.stringify(s);
const frames = (n = 2) => `new Promise((r) => { let k = ${n}; const f = () => (--k ? requestAnimationFrame(f) : r(true)); requestAnimationFrame(f); })`;

/** Resolves once `expression` is truthy in the page (or throws the last reason after `timeout` ms). */
function until(page, expression, { timeout = 8000, label = expression } = {}) {
    return eventually(async () => {
        const v = await page.evaluate(expression);
        if (!v) throw new Error('timed out waiting for ' + label);
        return v;
    }, { timeout });
}

/** The centre of the n-th element matching `selector`, once it is shown, holds still for two frames and is the
 *  element a press there lands on (nothing drawn over it). */
async function target(page, selector, { nth = 0, timeout = 8000, hitTest = true } = {}) {
    return eventually(async () => {
        const at = await page.evaluate(`(async () => {
            const el = document.querySelectorAll(${q(selector)})[${nth}];
            if (!el) return 'missing';
            el.scrollIntoView({ block: 'center', inline: 'center' });
            const a = el.getBoundingClientRect();
            await ${frames()};
            const b = el.getBoundingClientRect();
            if (!b.width || !b.height || getComputedStyle(el).visibility === 'hidden') return 'not shown';
            if (a.x !== b.x || a.y !== b.y || a.width !== b.width || a.height !== b.height) return 'moving';
            const x = b.x + b.width / 2, y = b.y + b.height / 2, hit = document.elementFromPoint(x, y);
            if (${hitTest} && !(hit && (hit === el || el.contains(hit)))) return 'covered by ' + (hit ? hit.outerHTML.slice(0, 80) : 'nothing');
            return { x, y };
        })()`);
        if (typeof at === 'string') throw new Error(`${selector}: ${at}`);
        return at;
    }, { timeout });
}

/** A left mouse click on the element (what a phone sends after a tap, too); { touch: true } sends the tap itself. */
async function click(page, selector, opts = {}) {
    const { x, y } = await target(page, selector, opts);
    if (opts.touch) {
        await page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        return;
    }
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
}

/** Replaces what the field holds with `text`, typed as text input into the focused field. */
async function type(page, selector, text) {
    await click(page, selector);
    await until(page, `document.activeElement === document.querySelector(${q(selector)})`, { timeout: 3000, label: selector + ' focused' });
    await page.evaluate(`document.activeElement.select ? document.activeElement.select() : document.execCommand('selectAll'); true`);
    if (text) await page.send('Input.insertText', { text });
    else await press(page, 'Backspace');
}

const KEYS = { Escape: 27, Enter: 13, Backspace: 8 };
async function press(page, key) {
    const base = { key, code: key, windowsVirtualKeyCode: KEYS[key], nativeVirtualKeyCode: KEYS[key] };
    await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

/** Scrolls the element under `selector` with the mouse wheel (deltaY < 0 is up). */
async function wheel(page, selector, deltaY) {
    const { x, y } = await target(page, selector, { hitTest: false });
    await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY });
}

/** prefers-color-scheme for the page. */
const scheme = (page, value) => page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value }] });
/** A cookie for `url` in the page's browser context. */
const cookie = (page, name, value, url) => page.send('Network.setCookie', { name, value, url });

/**
 * Answers the page's requests to `patterns` (Fetch wildcards) with handle({ url, method, headers, body }) →
 * { status, headers, body } | null (null lets it through). A CORS preflight to them is allowed, as a server that
 * answers the request would.
 */
async function route(page, patterns, handle) {
    page.on('Fetch.requestPaused', async ({ requestId, request }) => {
        const headers = Object.fromEntries(Object.entries(request.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
        let r;
        if (request.method === 'OPTIONS' && headers['access-control-request-method']) {
            r = { status: 204, headers: { 'access-control-allow-origin': headers.origin || '*', 'access-control-allow-methods': headers['access-control-request-method'],
                'access-control-allow-headers': headers['access-control-request-headers'] || '' } };
        } else {
            try { r = await handle({ url: request.url, method: request.method, headers, body: request.postData }); } catch (e) { r = { status: 500, body: String(e) }; }
        }
        if (!r) return page.send('Fetch.continueRequest', { requestId }).catch(() => {});
        await page.send('Fetch.fulfillRequest', {
            requestId, responseCode: r.status || 200,
            responseHeaders: Object.entries(r.headers || {}).map(([name, value]) => ({ name, value: String(value) })),
            body: Buffer.from(r.body == null ? '' : typeof r.body === 'string' ? r.body : JSON.stringify(r.body)).toString('base64'),
        }).catch(() => {});
    });
    await page.send('Fetch.enable', { patterns: patterns.map((urlPattern) => ({ urlPattern, requestStage: 'Request' })) });
}

// What a page asks for in one load and not in the next: the bar's wallet takes its style only when the balances are still
// in the bar as purse.js runs, a race of two answers (warm-up-chrome, 12-31: not in the warm-up, then in the check).
const RACED = ['/shared/purse.css'];

/**
 * Opens each of `urls` once, in a browser context of its own that is thrown away afterwards, before the checks open it.
 * A fresh server process minifies each script and style on its first request and blocks its event loop while it does
 * (seconds on a loaded runner), and the page asks for most of them only once it runs. Paid here, under `timeout`, that
 * one-time cost cannot fall inside a check's own ceiling and turn it red with nothing wrong. `token` signs the page in
 * as the check will (a signed-in page loads more). A page that has not loaded within `timeout` fails here, by name.
 */
async function warm(browser, urls, { token, width = 1280, height = 800, timeout = 40000 } = {}) {
    for (const url of [].concat(urls)) {
        const ctx = await browser.newContext();
        try {
            const page = await openPage(browser, ctx, { width, height });
            if (token) await cookie(page, 'ov_token', token, new URL(url).origin);
            await page.goto(url, { quietMs: 300, minMs: 0, maxMs: timeout });
            await until(page, `document.readyState === 'complete'`, { timeout, label: `${new URL(url).pathname} loaded (warm-up)` });
            await page.settle({ quietMs: 300, minMs: 0, maxMs: timeout });
            for (const file of RACED) await fetch(new URL(file, url)).then((r) => r.arrayBuffer());
            await page.close();
        } finally { await ctx.dispose(); }
    }
}

/** The exceptions the page threw (the harness also records console and network errors). */
const pageErrors = (page) => page.state.errors.filter((e) => e.source === 'exception').map((e) => e.text);

module.exports = { needChrome, until, target, click, type, press, wheel, scheme, cookie, route, warm, pageErrors, frames };
