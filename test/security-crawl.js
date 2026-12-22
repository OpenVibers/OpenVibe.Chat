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

/** Which of `needles` ({ label: value }) a response carries: [{ label, where }]. */
function leaks(res, needles) {
    const found = [];
    const wanted = Object.entries(needles).filter(([, value]) => value);
    if (!wanted.length) return found;
    // Node normalizes or drops some repeated response headers. Inspect every header received on the wire when known.
    const entries = Array.isArray(res.rawHeaders)
        ? res.rawHeaders.flatMap((key, i, list) => i % 2 === 0 ? [[key, list[i + 1]]] : [])
        : [...(res.headers && typeof res.headers.entries === 'function' ? res.headers.entries() : Object.entries(res.headers || {}))];
    const headerText = entries.map(([k, v]) => `${k}: ${v}`).join('\n');
    const body = res.text || '';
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
 */
function fastHttp(h) {
    const http = require('http');
    const https = require('https');
    const agent = new http.Agent({ keepAlive: true, maxSockets: 32 });
    const base = new URL(h.base);
    const send = (method, path, headers, raw, body, jsonBody = body !== undefined, useAgent = agent, followRedirects = true) => new Promise((resolve, reject) => {
        const url = new URL(path, base);
        const payload = raw !== undefined ? raw : (body !== undefined ? JSON.stringify(body) : undefined);
        const req = (url.protocol === 'https:' ? https : http).request({
            protocol: url.protocol, hostname: url.hostname, port: url.port, path: url.pathname + url.search, method,
            agent: url.protocol === base.protocol ? useAgent : undefined,
            headers: { accept: '*/*', 'accept-language': '*', 'sec-fetch-mode': 'cors', 'user-agent': 'node', ...(jsonBody && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type') ? { 'Content-Type': 'application/json' } : {}), ...headers },
        }, (res) => {
            const chunks = [];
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
                    const nextMethod = res.statusCode === 303 || ((res.statusCode === 301 || res.statusCode === 302) && method === 'POST') ? 'GET' : method;
                    const nextRaw = nextMethod === 'GET' ? undefined : payload;
                    resolve(send(nextMethod, next.pathname + next.search, headers, nextRaw, undefined, nextMethod === 'GET' ? false : jsonBody, useAgent, followRedirects));
                    return;
                }
                resolve({ status: res.statusCode, body: json, text, headers: res.headers, rawHeaders: res.rawHeaders });
            });
        });
        req.on('error', reject);
        if (payload !== undefined && method !== 'GET' && method !== 'HEAD') req.write(payload);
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

/**
 * Count only complete HTTP answers; a refusal is an answer, a failed/truncated transport is not.
 * Use labels made from the fixture's role, method and path, never request headers or token values.
 */
function coverage() {
    const counts = { asked: 0, answered: 0, missed: [], statuses: {} };
    async function observe(label, send) {
        counts.asked++;
        let res;
        try { res = await send(); } catch { /* no readable response */ }
        const complete = res && Number.isInteger(res.status) && res.status >= 100 && res.status <= 599
            && typeof res.text === 'string' && res.headers && typeof res.headers === 'object';
        const cls = complete ? `${String(res.status)[0]}xx` : 'none';
        counts.statuses[cls] = (counts.statuses[cls] || 0) + 1;
        if (!complete) {
            counts.missed.push(label);
            return null;
        }
        counts.answered++;
        return res;
    }
    return { counts, observe };
}

function assertCoverage({ asked, answered, missed }, expected, label) {
    const { strictEqual } = require('node:assert/strict');
    strictEqual(asked, expected, `${label}: asked ${asked}/${expected}`);
    strictEqual(answered, expected, `${label}: answered ${answered}/${expected}; missed ${missed.slice().sort().slice(0, 16).join(', ')}`);
    strictEqual(missed.length, 0, `${label}: a missing reply is not coverage`);
}

/** GET every existing fixture path as every person ({ who: { token } }), through the injected test transport. */
async function crawl(h, paths, people, needlesFor, { concurrency = 16, request = h.http } = {}) {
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
                    headers: { 'cf-connecting-ip': ip, 'x-forwarded-for': ip, ...(auth && auth.token ? { cookie: `ov_token=${auth.token}` } : {}) } }));
                if (r) for (const l of leaks(r, needles)) found.push(`${who}: GET ${p} → ${r.status} carries ${l.label} in its ${l.where}`);
            }
        }));
    }
    return { found, ...counts };
}

/**
 * The crawl reaches routes that call third parties (GIF search, TTS): keep those off the network. Any
 * fetch to a host other than loopback fails the way an unreachable provider does.
 */
function noNetwork() {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (url, opts) => {
        let host = '';
        try { host = new URL(String((url && url.url) || url)).hostname; } catch { /* */ }
        if (host !== '127.0.0.1' && host !== 'localhost') return Promise.reject(new TypeError('fetch failed (no network in tests)'));
        return realFetch(url, opts);
    };
}

module.exports = { listRoutes, expand, getPaths, leaks, crawl, fastHttp, noNetwork, coverage, assertCoverage };
