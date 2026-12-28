'use strict';
// The Markdown twins of openvibe.chat's public pages (openvibe-shared/agent-layer). Each is rendered by the
// page's own route in this router, anonymously and in-process, so a twin cannot drift from its page and a
// signed-in view is never used. Only pages whose rendered robots tag starts with "index" get a twin: private
// servers and rooms, /messages, /settings and the SEO-7 gated pages stay noindex and have none.
// /vibe, /developers and /updates are public pages too: each named a twin in its head and Link header that answered
// 404 (11-03, tools/llms-twins-probe.js).
// The public chat log's pages too (server/archive/pages.js): the index, a day of Global, a room, a channel or a relay, a person,
// one line. Search, /logs/mine and the staff's pages have none. Express routes /LOGS/… as /logs/… (it is not case-sensitive),
// so these read it the same way.
const LOG_PATH_RE = /^\/logs(?:$|\/(?:global\/[^/]+|relay\/[^/]+(?:\/[^/]+)?\/[^/]+|rooms\/[^/]+(?:\/[^/]+)?\/[^/]+|@[^/]+\/[^/]+|u\/[^/]+|m\/[^/]+)$)/i;
// Any address of the log: one that is not a page above (search, /logs/mine, the staff's pages) has no Markdown form.
const LOG_AREA_RE = /^\/logs(?:$|\/)/i;
// The answer "this log address has no Markdown form", given in-process (app.js answers it with a Markdown 404). Before, a log
// page that was not there went on to the layer's second read of it over HTTP: the reader's request counted twice against the
// log's limit (a missing line's .md was refused after 60, its page after 120) and the archive was read twice.
const NO_TWIN = 'chat.log.no_twin';
const noTwin = () => Object.assign(new Error('no Markdown form of this log address'), { code: NO_TWIN, status: 404 });
// A log page that has not answered in LOG_WAIT_MS (the layer's own wait for a page it reads over HTTP) is busy: app.js answers
// a 503 with Retry-After. Before, after 5 s it was left to the layer's second read over HTTP: the reader's one request spent
// two of the log's limit, the archive that was slow was read again, and when that read failed too the copy said "Not found".
const LOG_BUSY = 'chat.log.busy';
const LOG_WAIT_MS = 15000;
const busy = () => Object.assign(new Error('the log page did not answer in time'), { code: LOG_BUSY, status: 503 });
const PUBLIC_PATH_RE = /^\/(?:$|servers$|rooms$|vibe$|developers$|updates$|s\/[a-z0-9-]+(?:\/[a-z0-9-]+)?$|r\/[a-z0-9-]+$)/i;

// The query as Express reads it for the page itself (express.query() is the app's default 'extended' parser): a repeated
// selector is the same list in a page and in its Markdown copy. Before, the copy kept only the last of them.
const expressQuery = require('express').query();
function parseQuery(query) {
    const req = { url: `/${query || ''}` };
    expressQuery(req, null, () => {});
    return req.query;
}

/** An anonymous GET request for one path, as the router's handlers expect it. */
function anonymousRequest(path, query = '') {
    const req = {
        method: 'GET', inProcessTwin: true, url: path + query, originalUrl: path + query, path, params: {},
        query: parseQuery(query),
        headers: { accept: 'text/html', host: 'openvibe.chat' }, cookies: {},
        protocol: 'https', secure: true, ip: '127.0.0.1', ips: [], subdomains: [], hostname: 'openvibe.chat',
        get(name) { return this.headers[String(name || '').toLowerCase()] || ''; },
        accepts(types) {
            if (!Array.isArray(types)) return 'text/html';
            return types.some((t) => t === 'html' || t === 'text/html') ? 'html' : false;
        },
        is() { return false; },
    };
    return req;
}

function captureResponse() {
    const res = {
        statusCode: 200, headers: {}, body: null, headersSent: false,
        status(code) { this.statusCode = code; return this; },
        set(name, value) { this.headers[String(name)] = value; return this; },
        setHeader(name, value) { this.headers[String(name)] = value; return this; },
        getHeader(name) { return this.headers[String(name)]; },
        removeHeader(name) { delete this.headers[String(name)]; },
        // The page names what its answer varies on (res.vary, pages.js): kept here as Express keeps it, merged into one
        // Vary header. Without it the page's render threw, the twin was not rendered here, and only the layer's HTTP
        // fallback made one (SEARCH-02 review, 12-22).
        vary(field) {
            const key = Object.keys(this.headers).find((k) => k.toLowerCase() === 'vary') || 'Vary';
            const have = String(this.headers[key] || '').split(/,\s*/).filter(Boolean);
            for (const f of String(field || '').split(/,\s*/).filter(Boolean)) {
                if (!have.some((h) => h === '*' || h.toLowerCase() === f.toLowerCase())) have.push(f);
            }
            if (key !== 'Vary') delete this.headers[key];
            this.headers.Vary = have.join(', ');
            return this;
        },
        // The page adds to a header (res.append, pages.js: Global's Server-Timing clock), as Express does: a second value
        // makes a list. Without it Global's render threw and / had no in-process twin.
        append(name, value) {
            const key = Object.keys(this.headers).find((k) => k.toLowerCase() === String(name).toLowerCase()) || String(name);
            const prev = this.headers[key];
            this.headers[key] = prev === undefined ? value : [].concat(prev, value);
            return this;
        },
        type(value) { this.headers['Content-Type'] = value === 'html' ? 'text/html; charset=utf-8' : String(value); return this; },
        location(url) { this.headers.Location = url; return this; },
        send(body) { this.body = body; this.headersSent = true; return this; },
        json(body) { this.body = JSON.stringify(body); this.headersSent = true; return this; },
        redirect(code, url) { this.statusCode = code; this.headers.Location = url; this.body = ''; this.headersSent = true; return this; },
        end(body) { if (body !== undefined) this.body = body; this.headersSent = true; return this; },
        cookie() { return this; },
        clearCookie() { return this; },
    };
    return res;
}

function createAgentPages({ router, logs = null }) {
    // render(path, { query }): the layer gives the address's own query (without format=markdown). A log page reads it (a
    // person's ?platform=, a day's ?cursor=): without it the copy of /logs/u/x?platform=kick was every platform's x, under
    // a canonical address that named Kick. The site's other pages are drawn from their path alone, as before.
    async function renderPublicPage(path, { query = null } = {}) {
        const p = String(path || '/').replace(/\/+$/, '') || '/';
        const pages = PUBLIC_PATH_RE.test(p) ? router : logs && LOG_PATH_RE.test(p) ? logs : null;
        if (!pages && logs && LOG_AREA_RE.test(p)) throw noTwin();
        if (!pages) return null;
        const qs = pages === logs && query ? new URLSearchParams(query).toString() : '';
        // A person whose name ends in ".md" has the page /logs/u/<name>.md/ (archive/look.js personPath).
        const req = anonymousRequest(pages === logs && p.endsWith('.md') ? `${p}/` : p, qs ? `?${qs}` : '');
        const res = captureResponse();
        let failed = null, answered = false;
        await new Promise((resolve) => {
            let settled = false;
            const finish = () => { if (!settled) { settled = true; answered = true; resolve(); } };
            const send = res.send.bind(res);
            res.send = (body) => { send(body); finish(); return res; };
            const redirect = res.redirect.bind(res);
            res.redirect = (code, url) => { redirect(code, url); finish(); return res; };
            // A page whose read failed is not a page that is not there: the error goes on to the site's error answer (a 500),
            // not to a 404 that tells a crawler the page is gone.
            try { pages(req, res, (err) => { if (err && !settled) failed = err; finish(); }); } catch (err) { if (!settled) failed = err; finish(); }
            // A handler that never answers must not hold the twin. A site page is left to the layer's own read; a log page is
            // busy (its own read is the only one: a second would spend the reader's limit again on the archive that is slow).
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                if (pages === logs) failed = busy();
                resolve();
            }, pages === logs ? LOG_WAIT_MS : 5000);
            if (timer.unref) timer.unref();
        });
        if (failed) throw failed;
        // A log page that answered is the whole answer.
        const none = () => { if (pages === logs && answered) throw noTwin(); return null; };
        if (res.statusCode !== 200 || res.body == null) return none();
        const html = Buffer.isBuffer(res.body) ? res.body.toString('utf8') : String(res.body);
        if (!/^text\/html/i.test(String(res.headers['Content-Type'] || ''))) return none();
        // The page's own answer decides whether it is public: gated and private pages are noindex.
        if (!/<meta\s+name=["']robots["']\s+content=["']index/i.test(html)) return none();
        return { html };
    }

    return { renderPublicPage };
}

module.exports = { createAgentPages, PUBLIC_PATH_RE, LOG_PATH_RE, NO_TWIN, LOG_BUSY, LOG_WAIT_MS, anonymousRequest, captureResponse };
