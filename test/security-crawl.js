'use strict';
/**
 * The crawler behind the security suites (roadmap WS-R task 5): lists every route of the booted
 * Chat app (walking Express's router stack, so a route added later is crawled without anyone
 * listing it), fills route parameters with seeded values, and GETs each path as several people,
 * reporting any response whose body or headers carry a value that person must never see.
 * Not a test itself (no .test.js); used with test/helpers.js's boot().
 */

/** The path an Express 4 layer is mounted at ('' for app-level middleware), or null when it is a pattern. */
function mountPath(layer) {
    if (!layer.regexp || layer.regexp.fast_slash) return '';
    let src = layer.regexp.source.replace(/^\^/, '').replace(/\\\/\?\(\?=\\\/\|\$\)$/i, '').replace(/\/\?\(\?=\/\|\$\)$/i, '');
    let i = 0;
    src = src.replace(/\(\?:\(\[\^\\\/\]\+\?\)\)/g, () => `:${(layer.keys[i++] || {}).name || 'param'}`);
    src = src.replace(/\\\//g, '/').replace(/\\\./g, '.').replace(/\\-/g, '-');
    return /[\\^$()|[\]*+?]/.test(src) ? null : src;
}

/** Every route of the app behind `server` (an http.Server): [{ path, methods }]. */
function listRoutes(server) {
    const app = server.listeners('request').find((fn) => fn && fn._router);
    if (!app) throw new Error('no Express app on this server');
    const out = [];
    const walk = (stack, prefix) => {
        for (const layer of stack) {
            if (layer.route) {
                const methods = Object.keys(layer.route.methods).filter((m) => layer.route.methods[m]);
                for (const p of [].concat(layer.route.path)) if (typeof p === 'string') out.push({ path: prefix + p, methods });
            } else if (layer.handle && Array.isArray(layer.handle.stack)) {
                const mp = mountPath(layer);
                if (mp !== null) walk(layer.handle.stack, prefix + mp);
            } else {
                const mp = mountPath(layer);
                if (mp) out.push({ path: prefix + mp, methods: ['_all'] });
            }
        }
    };
    walk(app._router.stack, '');
    const seen = new Set();
    return out.filter((r) => { const k = `${r.methods.join(',')} ${r.path}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

/** Concrete paths for a template: candidate i of every parameter, for each i (no cross product). */
function expand(template, values) {
    const names = [];
    const t = `/${template.replace(/^\/+/, '')}`.replace(/\*/g, 'x').replace(/:([A-Za-z0-9_]+)\??(\([^)]*\))?/g, (m, n) => { names.push(n); return `:${n}`; });
    if (!names.length) return [t];
    const lists = names.map((n) => values(n, template));
    const width = Math.max(...lists.map((l) => l.length));
    const paths = new Set();
    for (let i = 0; i < width; i++) {
        let j = 0;
        paths.add(t.replace(/:([A-Za-z0-9_]+)/g, () => { const l = lists[j++]; return encodeURIComponent(String(l[Math.min(i, l.length - 1)])); }));
    }
    return [...paths];
}

/** Every GET path: each GET route expanded, also with `query` appended, plus `extra`. */
function getPaths(server, values, { query = '', extra = [] } = {}) {
    const paths = new Set();
    for (const r of listRoutes(server)) {
        if (!r.methods.includes('get') && !r.methods.includes('_all')) continue;
        for (const p of expand(r.path, values)) {
            paths.add(p);
            if (query && !p.includes('?')) paths.add(`${p}?${query}`);
        }
    }
    for (const p of extra) paths.add(p);
    return [...paths];
}

/**
 * Which of `needles` ({ label: value }) a response carries: [{ label, where }]. The redirects followed on the
 * way (res.redirects, from fastHttp) are scanned too, their bodies and raw headers: a value a redirect carried
 * has left even when the final reply is clean. A redirect that keeps the query string it was asked with hands
 * the asker back their own words, so that one string (as sent, and HTML-escaped in the body) is left out of a
 * hop's scan; the needle anywhere else in the hop still counts. `scrub(text)`, when given, removes the
 * fixture's own reflections (a page echoing the asker's search words) from each body and header text first.
 */
function leaks(res, needles, scrub) {
    const found = [];
    (Array.isArray(res.redirects) ? res.redirects : []).forEach((hop, i) => {
        const search = hop.asked ? new URL(hop.asked, 'http://x').search : '';
        const without = (text) => (search.length > 1 ? String(text).split(search).join('').split(search.replace(/&/g, '&amp;')).join('') : String(text));
        const rawHeaders = (hop.rawHeaders || []).map((v, j) => (j % 2 ? without(v) : v));
        for (const l of leaks({ status: hop.status, text: without(hop.text || ''), headers: {}, rawHeaders }, needles, scrub)) {
            found.push({ label: l.label, where: `redirect ${i + 1} (${hop.status}) ${l.where}` });
        }
    });
    const wanted = Object.entries(needles).filter(([, value]) => value);
    if (!wanted.length) return found;
    // Node normalizes or drops some repeated response headers. Inspect every header received on the wire when known.
    const entries = Array.isArray(res.rawHeaders)
        ? res.rawHeaders.flatMap((key, i, list) => i % 2 === 0 ? [[key, list[i + 1]]] : [])
        : [...(res.headers && typeof res.headers.entries === 'function' ? res.headers.entries() : Object.entries(res.headers || {}))];
    const headerTextRaw = entries.map(([k, v]) => `${k}: ${v}`).join('\n');
    const headerText = scrub ? scrub(headerTextRaw) : headerTextRaw;
    const bodyRaw = res.text || '';
    const body = scrub ? scrub(bodyRaw) : bodyRaw;
    // One cheap prefilter scan when all sentinels share a distinctive prefix; a hit still checks
    // each value below so the reported label and place are exact.
    let prefix = String(wanted[0][1]);
    for (const [, value] of wanted) { const s = String(value); let i = 0; while (i < prefix.length && i < s.length && prefix[i] === s[i]) i++; prefix = prefix.slice(0, i); if (!prefix) break; }
    if (prefix.length >= 4 && !body.includes(prefix) && !headerText.includes(prefix)) return found;
    for (const [label, value] of wanted) {
        if (body.includes(value)) found.push({ label, where: 'body' });
        if (headerText.includes(value)) found.push({ label, where: 'headers' });
    }
    return found;
}

/**
 * The same request as test/helpers.js h.http (same options and { status, body, text, headers }),
 * over one keep-alive Node HTTP agent instead of a fresh fetch per crawl request (the crawl
 * makes hundreds of loopback requests; this cuts client overhead without changing what is sent).
 * It also answers `rawHeaders` (every header line as received) and `redirects`: each same-origin
 * redirect it followed, { asked, status, location, text, headers, rawHeaders }, so a leak scan sees them.
 */
function fastHttp(h) {
    const http = require('http');
    const https = require('https');
    const agent = new http.Agent({ keepAlive: true, maxSockets: 32 });
    const base = new URL(h.base);
    const MAX_REDIRECTS = 10;
    const send = (method, path, headers, raw, body, jsonBody = body !== undefined, useAgent = agent, followRedirects = true, hops = []) => new Promise((resolve, reject) => {
        const url = new URL(path, base);
        const payload = raw !== undefined ? raw : (body !== undefined ? JSON.stringify(body) : undefined);
        const sendsBody = payload !== undefined && method !== 'GET' && method !== 'HEAD';
        const named = (name) => Object.keys(headers).some((k) => k.toLowerCase() === name);
        const req = (url.protocol === 'https:' ? https : http).request({
            protocol: url.protocol, hostname: url.hostname, port: url.port, path: url.pathname + url.search, method,
            agent: url.protocol === base.protocol ? useAgent : undefined,
            // Node frames a DELETE body neither by length nor by chunks: without Content-Length the server reads the
            // body as a second, malformed request and answers its 400 for it. fetch (h.http) always sends the length.
            headers: { accept: '*/*', 'accept-language': '*', 'sec-fetch-mode': 'cors', 'user-agent': 'node', ...(jsonBody && !named('content-type') ? { 'Content-Type': 'application/json' } : {}),
                ...(sendsBody && !named('content-length') && !named('transfer-encoding') ? { 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers },
        }, (res) => {
            const chunks = [];
            if (/^text\/event-stream/i.test(String(res.headers['content-type'] || ''))) {
                // A server-sent event stream (the archive's messages/stream) never ends on its own:
                // waiting for 'end' would hold the crawl until the stream's lifetime. Read its first
                // complete event (what a person is first sent, checked for leaks like any body),
                // then close this socket so the server stops and frees the stream's slot. Like any
                // reply it carries its raw header lines and the redirects it came through. A GET
                // stream that stops before its first complete event is no reply, cut or cleanly
                // ended: the 200 is flushed before the first read, so an empty body means that
                // read never answered and nothing was checked. Only HEAD's clean, complete end
                // (no body by definition) is one.
                let settled = false;
                const finish = (ended) => {
                    if (settled) return;
                    settled = true;
                    const text = Buffer.concat(chunks).toString();
                    const cut = text.indexOf('\n\n');
                    res.destroy(); req.destroy();
                    if (cut < 0 && !(ended && method === 'HEAD')) return reject(new Error('incomplete crawl response'));
                    resolve({ status: res.statusCode, body: null, text: cut >= 0 ? text.slice(0, cut + 2) : text, headers: res.headers, rawHeaders: res.rawHeaders, redirects: hops });
                };
                res.on('data', (c) => { chunks.push(c); if (Buffer.concat(chunks).includes('\n\n')) finish(false); });
                res.on('end', () => finish(res.complete));
                res.on('aborted', () => finish(false));
                res.on('error', () => finish(false));
                res.on('close', () => finish(false));
                return;
            }
            res.on('data', (c) => chunks.push(c));
            res.on('error', reject);
            res.on('aborted', () => reject(new Error('incomplete crawl response')));
            res.on('end', () => {
                if (!res.complete) return reject(new Error('incomplete crawl response'));
                const text = Buffer.concat(chunks).toString();
                let json = null; try { json = JSON.parse(text); } catch { /* */ }
                const location = res.headers.location;
                const next = location ? new URL(location, url) : null;
                if (followRedirects && next && next.origin === base.origin && [301, 302, 303, 307, 308].includes(res.statusCode)) {
                    if (hops.length >= MAX_REDIRECTS) return reject(new Error('too many crawl redirects'));
                    const nextMethod = res.statusCode === 303 || ((res.statusCode === 301 || res.statusCode === 302) && method === 'POST') ? 'GET' : method;
                    const nextRaw = nextMethod === 'GET' ? undefined : payload;
                    const hop = { asked: url.pathname + url.search, status: res.statusCode, location, text, headers: res.headers, rawHeaders: res.rawHeaders };
                    resolve(send(nextMethod, next.pathname + next.search, headers, nextRaw, undefined, nextMethod === 'GET' ? false : jsonBody, useAgent, followRedirects, [...hops, hop]));
                    return;
                }
                resolve({ status: res.statusCode, body: json, text, headers: res.headers, rawHeaders: res.rawHeaders, redirects: hops });
            });
        });
        req.on('error', reject);
        if (sendsBody) req.write(payload);
        req.end();
    });
    const fn = async (method, p, { token, body, headers = {}, raw, followRedirects = true } = {}) => {
        const m = method.toUpperCase();
        const hdrs = { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers };
        try {
            return await send(m, p, hdrs, raw, body, body !== undefined, agent, followRedirects);
        } catch {
            // A pooled keep-alive socket the server closed while idle: retry once on a fresh one.
            try { return await send(m, p, hdrs, raw, body, body !== undefined, false, followRedirects); } catch {
                return { status: 0, body: null, text: '', headers: {} };
            }
        }
    };
    fn.close = () => agent.destroy();
    return fn;
}

/** Problem+json's code: the last segment of its type URI (…/problems/token.missing → token.missing), or null. */
function problemCode(res) {
    const type = res && res.body && typeof res.body.type === 'string' ? res.body.type : '';
    return type ? type.slice(type.lastIndexOf('/') + 1) : null;
}

/** The default expectation: any reply but a server failure (a refusal is an answer, a 5xx is not). */
const notServerFailure = (res) => res.status < 500 || `server failure ${res.status}`;

/**
 * crawl()'s `expect` for a fixture whose dependencies are down: a path a rule matches may answer below 500 or
 * exactly that route's own "unavailable" reply ({ path: RegExp, status, body }, the body compared whole); every
 * other path, and any other 5xx, is a server failure. Pair a rule with checkDependencies() so the reply is shown
 * to come from asking the dependency, not from an exception that happens to share the catch.
 */
function unavailable(rules) {
    const { isDeepStrictEqual } = require('node:util');
    return (who, p) => {
        const rule = rules.find((r) => r.path.test(p));
        if (!rule) return notServerFailure;
        return (res) => res.status < 500 || (res.status === rule.status && isDeepStrictEqual(res.body, rule.body))
            || `server failure ${res.status}, not ${rule.status} ${JSON.stringify(rule.body)}`;
    };
}

/** Every rule that names a dependency (`origin`) saw the server try to reach it during the crawl (noNetwork()). */
function checkDependencies(rules) {
    const { ok } = require('node:assert/strict');
    for (const r of rules) if (r.origin) ok(outbound.has(r.origin), `${r.path}: answered as if ${r.origin} were down, but it was never asked`);
}

/**
 * Count only the answers the fixture expected. A failed/truncated transport is `missed`; a complete reply
 * that is not the expected one (by default a 5xx: the server failed, so nothing proves the path ran) is
 * `failed`, with the reason. A reply counts only with its raw headers and the redirects it went through
 * (fastHttp), so a transport that hides either cannot stand in for the scan.
 * `expect(res)` returns true for the expected reply, else false or a short reason.
 * Use labels made from the fixture's role, method and path, never request headers or token values.
 */
function coverage() {
    const counts = { asked: 0, answered: 0, missed: [], failed: [], statuses: {} };
    async function observe(label, send, expect = notServerFailure) {
        counts.asked++;
        let res;
        try { res = await send(); } catch { /* no readable response */ }
        const complete = res && Number.isInteger(res.status) && res.status >= 100 && res.status <= 599
            && typeof res.text === 'string' && res.headers && typeof res.headers === 'object'
            && Array.isArray(res.rawHeaders) && Array.isArray(res.redirects);
        const cls = complete ? `${String(res.status)[0]}xx` : 'none';
        counts.statuses[cls] = (counts.statuses[cls] || 0) + 1;
        if (!complete) {
            counts.missed.push(label);
            return null;
        }
        const verdict = expect(res);
        if (verdict !== true) {
            counts.failed.push(`${label} → ${res.status}${problemCode(res) ? ` ${problemCode(res)}` : ''} (${verdict || 'not the expected reply'})`);
            return res;   // still scanned for leaks by the caller
        }
        counts.answered++;
        return res;
    }
    return { counts, observe };
}

function assertCoverage({ asked, answered, missed, failed = [] }, expected, label) {
    const { strictEqual } = require('node:assert/strict');
    strictEqual(asked, expected, `${label}: asked ${asked}/${expected}`);
    strictEqual(missed.length, 0, `${label}: a missing reply is not coverage; missed ${missed.slice().sort().slice(0, 16).join(', ')}`);
    strictEqual(failed.length, 0, `${label}: ${failed.length} replies were not the expected ones: ${failed.slice().sort().slice(0, 16).join('; ')}`);
    strictEqual(answered, expected, `${label}: answered ${answered}/${expected}`);
}

/**
 * GET every existing fixture path as every person ({ who: { token } }), through the injected test transport.
 * `expect(who, path)` may name the reply a path must give (see coverage()); by default any but a 5xx.
 * `scrub` is handed to leaks() for every reply.
 */
async function crawl(h, paths, people, needlesFor, { concurrency = 16, request = h.http, expect = () => notServerFailure, scrub = null } = {}) {
    const found = [];
    const { counts, observe } = coverage();
    let n = 0;
    for (const [who, auth] of Object.entries(people)) {
        const needles = needlesFor(who);
        const ip = `203.0.113.${100 + (n++)}`;   // one address per person: the API limiter counts per address
        const queue = [...paths];
        await Promise.all(Array.from({ length: concurrency }, async () => {
            while (queue.length) {
                const p = queue.shift();
                const r = await observe(`${who}: GET ${p}`, () => request('GET', p, { token: auth && auth.token,
                    headers: { 'cf-connecting-ip': ip, 'x-forwarded-for': ip, ...(auth && auth.token ? { cookie: `ov_token=${auth.token}` } : {}) } }), expect(who, p));
                if (r) for (const l of leaks(r, needles, scrub)) found.push(`${who}: GET ${p} → ${r.status} carries ${l.label} in its ${l.where}`);
            }
        }));
    }
    return { found, ...counts };
}

/**
 * The crawl reaches routes that call third parties (GIF search, TTS): keep those off the network. Any
 * fetch to a host other than loopback fails the way an unreachable provider does.
 */
const NO_NETWORK = 'fetch failed (no network in tests)';
/** The origins the server's fetch tried while noNetwork() was on (origins only: a provider key can sit in a path or query). */
const outbound = new Set();
function noNetwork() {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (url, opts) => {
        let host = '';
        try { const u = new URL(String((url && url.url) || url)); host = u.hostname; outbound.add(u.origin); } catch { /* */ }
        if (host !== '127.0.0.1' && host !== 'localhost') return Promise.reject(new TypeError(NO_NETWORK));
        return realFetch(url, opts);
    };
}

module.exports = { listRoutes, expand, getPaths, leaks, crawl, fastHttp, noNetwork, coverage, assertCoverage, problemCode, notServerFailure, unavailable, checkDependencies, outbound, NO_NETWORK };
