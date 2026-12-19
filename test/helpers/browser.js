'use strict';
/**
 * Test-only browser helpers for the Chrome checks.
 *
 * - openPage(): a page over the browser-harness browser with only the setup the checks use
 *   (viewport/mobile emulation, user agent, optional init script). It skips the error/network/log
 *   bookkeeping browser-harness.openPage enables, which is several sequential protocol round trips
 *   and made opening a page cost ~1 s on a loaded runner. Tests poll the DOM and HTTP state
 *   themselves, so none of those listeners are needed.
 * - fastClockScript(): a page clock that runs timers and performance.now/Date.now at the same
 *   accelerated rate. A 1 s production backoff still waits 1 000 ms on the page clock; it just
 *   takes 1/60 of a real second, and the test's timing assertions (>= 750 ms, >= 1.5 s) keep the
 *   same meaning.
 * - skipMinify(): serve the shared browser JS/CSS raw in this test process instead of running
 *   terser/clean-css for every asset on the first page load (production serving is untouched).
 */
const http = require('http');

const FAST_CLOCK_SCALE = 60;
const USER_AGENT_SUFFIX = ' OpenVibe-BrowserCheck/1';
// The pages call openvibe.network for theme/frame/account chrome and avatar images; the checks assert
// Chat's own DOM and layout, not another site's responses. Failing those requests at once keeps the
// test from waiting on (or depending on) the network.
const EXTERNAL_BLOCK = Object.freeze(['*://openvibe.network/*', '*://*.openvibe.network/*']);

/** A free loopback port for a test server whose browser origin must match ALLOWED_ORIGINS. */
function freePort() {
    return new Promise((resolve, reject) => {
        const s = http.createServer();
        s.once('error', reject);
        s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    });
}

/** Serve shared browser assets unchanged in this test process (called before boot() loads server/). */
function skipMinify() {
    const Module = require('module');
    const minifyPath = require.resolve('openvibe-shared/minify');
    if (require.cache[minifyPath]) {
        const exports = require.cache[minifyPath].exports;
        exports.minifyJs = async (src) => String(src);
        exports.minifyCss = (src) => String(src);
        exports.minifyFile = async (name, data) => data;
        return;
    }
    // Put the pass-through in the module cache without loading terser/clean-css at all.
    const stub = new Module(minifyPath, module);
    stub.filename = minifyPath;
    stub.loaded = true;
    stub.exports = {
        minifyJs: async (src) => String(src),
        minifyCss: (src) => String(src),
        minifyFile: async (name, data) => data,
    };
    require.cache[minifyPath] = stub;
}

/** Real milliseconds for a wait the test expresses in virtual (page-clock) milliseconds. */
function virtualWait(ms) {
    return new Promise((resolve) => setTimeout(resolve, Math.max(1, Math.ceil(ms / FAST_CLOCK_SCALE))));
}

/** Page init script: timers and clocks run `scale` times faster, consistently. */
function fastClockScript(scale = FAST_CLOCK_SCALE) {
    return `(() => {
  const scale = ${Number(scale)};
  if (window.__ovFastClock) return;
  window.__ovFastClock = scale;
  const realSetTimeout = window.setTimeout.bind(window);
  const realClearTimeout = window.clearTimeout.bind(window);
  const realSetInterval = window.setInterval.bind(window);
  const realClearInterval = window.clearInterval.bind(window);
  const RealDate = Date;
  const realDateNow = RealDate.now.bind(RealDate);
  const realPerfNow = performance.now.bind(performance);
  const start = realDateNow();
  const perfStart = realPerfNow();
  const now = () => start + (realDateNow() - start) * scale;
  const perf = () => (realPerfNow() - perfStart) * scale;
  window.setTimeout = function (fn, ms, ...args) {
    if (typeof fn !== 'function') return realSetTimeout(fn, ms, ...args);
    return realSetTimeout(fn, Math.max(0, (Number(ms) || 0) / scale), ...args);
  };
  window.setInterval = function (fn, ms, ...args) {
    if (typeof fn !== 'function') return realSetInterval(fn, ms, ...args);
    return realSetInterval(fn, Math.max(1, (Number(ms) || 0) / scale), ...args);
  };
  window.clearTimeout = (id) => realClearTimeout(id);
  window.clearInterval = (id) => realClearInterval(id);
  function FastDate(...args) {
    if (!(this instanceof FastDate)) return new RealDate(now()).toString();
    if (args.length === 0) return new RealDate(now());
    return new RealDate(...args);
  }
  FastDate.prototype = RealDate.prototype;
  FastDate.now = now;
  FastDate.UTC = RealDate.UTC;
  FastDate.parse = RealDate.parse;
  Object.setPrototypeOf(FastDate, RealDate);
  window.Date = FastDate;
  try { Object.defineProperty(performance, 'now', { value: perf, configurable: true }); } catch (_) { performance.now = perf; }
})();`;
}

/**
 * A minimal page in `context` (or the browser's existing about:blank tab when context is null):
 * viewport, mobile/touch when the width is a phone, the harness UA suffix, an optional init script,
 * and evaluate/goto/close. `goto` waits (bounded by maxMs) until the navigation's new document is
 * the current one; callers already poll for the DOM state they need.
 */
async function openPage(browser, context, { width = 1280, height = 900, initScript = null, block = EXTERNAL_BLOCK } = {}) {
    let targetId;
    if (context) {
        ({ targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId: context.id }));
    } else {
        // Chrome was launched with about:blank: attach to that tab instead of spawning another renderer.
        const { targetInfos } = await browser.send('Target.getTargets');
        const existing = targetInfos.find((t) => t.type === 'page' && t.url === 'about:blank' && !t.attached);
        targetId = existing ? existing.targetId : (await browser.send('Target.createTarget', { url: 'about:blank' })).targetId;
    }
    const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params, timeoutMs) => browser.send(method, params, sessionId, timeoutMs);
    const setup = [];
    if (initScript || (Array.isArray(block) && block.length)) setup.push(send('Page.enable'));
    if (initScript) setup.push(send('Page.addScriptToEvaluateOnNewDocument', { source: initScript }));
    if (Array.isArray(block) && block.length) setup.push(send('Network.setBlockedURLs', { urls: block }));
    await Promise.all(setup);

    let touchOn = false;
    const applyViewport = async (w, h) => {
        const ua = w < 700 ? browser.userAgent.replace(/\([^)]*\)/, '(Linux; Android 10; K)').replace(/ Safari\//, ' Mobile Safari/') : browser.userAgent;
        const cmds = [
            send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 700 }),
            send('Network.setUserAgentOverride', { userAgent: ua + USER_AGENT_SUFFIX }),
        ];
        if (w < 700) { cmds.push(send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })); touchOn = true; }
        else if (touchOn) { cmds.push(send('Emulation.setTouchEmulationEnabled', { enabled: false, maxTouchPoints: 1 })); touchOn = false; }
        await Promise.all(cmds);
    };
    await applyViewport(width, height);

    const evaluate = async (expression, timeoutMs) => {
        const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, timeoutMs);
        if (r.exceptionDetails) {
            const d = r.exceptionDetails;
            const first = String((d.exception && d.exception.description) || d.text || '').split('\n')[0].slice(0, 300);
            throw new Error(first);
        }
        return r.result ? r.result.value : undefined;
    };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    /** Navigate and wait until the new document has committed (bounded; caller's polling does the rest). */
    const goto = async (url, { maxMs = 3000 } = {}) => {
        const marker = `${Date.now()}-${Math.random()}`;
        const before = await evaluate(`(window.__ovNavMarker = ${JSON.stringify(marker)}, performance.timeOrigin)`, maxMs).catch(() => null);
        const r = await send('Page.navigate', { url });
        if (r.errorText) return false;
        const start = Date.now();
        while (Date.now() - start < maxMs) {
            try {
                const cur = await evaluate('({ href: location.href, t: performance.timeOrigin, m: window.__ovNavMarker })', maxMs);
                if (cur && (cur.href === url || cur.href.startsWith(url + '?')) && cur.m !== marker && (before == null || cur.t !== before)) return true;
            } catch { /* the execution context is being replaced */ }
            await sleep(10);
        }
        return false;
    };
    const close = () => send('Target.closeTarget', { targetId }).catch(() => {});
    const state = {};
    return { send, evaluate, goto, close, state, targetId, sessionId, setViewport: applyViewport };
}

/**
 * Warm the browser's renderer process while the test server boots: the first real navigation pays
 * ~1 s of renderer/process startup, later navigations on the same 127.0.0.1 site reuse it. The
 * caller awaits `ready` and `close()` after boot. `ready` is bounded and never rejects.
 */
function warmPage(page, { timeout = 15000 } = {}) {
    return new Promise((resolve, reject) => {
        const server = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<!doctype html><html><body>warm<script>window.__ovWarm = 1;</script></body></html>');
        });
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const url = `http://127.0.0.1:${server.address().port}/`;
            const ready = page.goto(url, { maxMs: timeout }).catch(() => false);
            resolve({
                url,
                ready,
                close: () => new Promise((done) => {
                    if (server.closeAllConnections) server.closeAllConnections();
                    server.close(() => done());
                }),
            });
        });
    });
}

/** Poll `expression` in the page until it is truthy, with both the deadline and the protocol call bounded. */
function waitFor(page, expression, { timeout = 8000, every = 50, clockScale = 1 } = {}) {
    const source = `new Promise((resolve) => {
        const end = Date.now() + ${Number(timeout) * Number(clockScale)};
        const check = () => {
            let v = false;
            try { v = (${expression}); } catch (_) { v = false; }
            if (v) return resolve(v);
            if (Date.now() >= end) return resolve(false);
            setTimeout(check, ${Number(every) * Number(clockScale)});
        };
        check();
    })`;
    return page.evaluate(source, Number(timeout) + 2000);
}

module.exports = { FAST_CLOCK_SCALE, USER_AGENT_SUFFIX, EXTERNAL_BLOCK, freePort, skipMinify, virtualWait, fastClockScript, openPage, warmPage, waitFor };
