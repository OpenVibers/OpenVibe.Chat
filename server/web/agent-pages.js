'use strict';
// The Markdown twins of openvibe.chat's public pages (openvibe-shared/agent-layer). Each is rendered by the
// page's own route in this router, anonymously and in-process, so a twin cannot drift from its page and a
// signed-in view is never used. Only pages whose rendered robots tag starts with "index" get a twin: private
// servers and rooms, /messages, /settings and the SEO-7 gated pages stay noindex and have none.
// /vibe, /developers and /updates are public pages too: each named a twin in its head and Link header that answered
// 404 (11-03, tools/llms-twins-probe.js).
// The public chat log's pages too (server/archive/pages.js): the index, a day of Global, a room, a channel or a relay, a person,
// one line. Search, /logs/mine and the staff's pages have none.
const LOG_PATH_RE = /^\/logs(?:$|\/(?:global\/[^/]+|relay\/[^/]+(?:\/[^/]+)?\/[^/]+|rooms\/[^/]+(?:\/[^/]+)?\/[^/]+|@[^/]+\/[^/]+|u\/[^/]+|m\/[^/]+)$)/;
const PUBLIC_PATH_RE = /^\/(?:$|servers$|rooms$|vibe$|developers$|updates$|s\/[a-z0-9-]+(?:\/[a-z0-9-]+)?$|r\/[a-z0-9-]+$)/i;

/** An anonymous GET request for one path, as the router's handlers expect it. */
function anonymousRequest(path, query = '') {
    const req = {
        method: 'GET', inProcessTwin: true, url: path + query, originalUrl: path + query, path, params: {}, query: {},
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
    async function renderPublicPage(path) {
        const p = String(path || '/').replace(/\/+$/, '') || '/';
        const pages = PUBLIC_PATH_RE.test(p) ? router : logs && LOG_PATH_RE.test(p) ? logs : null;
        if (!pages) return null;
        const req = anonymousRequest(p);
        const res = captureResponse();
        await new Promise((resolve) => {
            let settled = false;
            const finish = () => { if (!settled) { settled = true; resolve(); } };
            const send = res.send.bind(res);
            res.send = (body) => { send(body); finish(); return res; };
            const redirect = res.redirect.bind(res);
            res.redirect = (code, url) => { redirect(code, url); finish(); return res; };
            try { pages(req, res, () => finish()); } catch { finish(); }
            // A handler that never answers must not hold the twin: the caller gets a 404 instead.
            const timer = setTimeout(finish, 5000);
            if (timer.unref) timer.unref();
        });
        if (res.statusCode !== 200 || res.body == null) return null;
        const html = Buffer.isBuffer(res.body) ? res.body.toString('utf8') : String(res.body);
        if (!/^text\/html/i.test(String(res.headers['Content-Type'] || ''))) return null;
        // The page's own answer decides whether it is public: gated and private pages are noindex.
        if (!/<meta\s+name=["']robots["']\s+content=["']index/i.test(html)) return null;
        return { html };
    }

    return { renderPublicPage };
}

module.exports = { createAgentPages, PUBLIC_PATH_RE, LOG_PATH_RE, anonymousRequest, captureResponse };
