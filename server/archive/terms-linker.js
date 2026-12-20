'use strict';
/**
 * Term matcher for the public archive pages (plan-link-graph-1218, consumer 5: Chat archive pages,
 * server-side). The registry lives on OpenVibe.Network (public GET /api/v1/terms); the shared
 * openvibe-shared/ov-terms linker does the matching and the archive page escapes and draws the links.
 * One registry response is compiled per version and cached; a failed refresh keeps the last good
 * matcher and retries after a short back-off. A page never fails because the registry is down.
 */
const OVTerms = require('openvibe-shared/ov-terms');

function createTermsLinker({ config, fetchImpl = globalThis.fetch, now = () => Date.now(), ttlMs = 5 * 60 * 1000, retryMs = 30 * 1000, timeoutMs = 5000, log = console } = {}) {
    const base = String((config && (config.networkInternalUrl || config.networkUrl)) || 'https://openvibe.network').replace(/\/+$/, '');
    const url = `${base}/api/v1/terms`;
    let compiled = null;
    let fetchedAt = null;
    let failedAt = null;
    let pending = null;

    const fetchMatcher = async () => {
        const res = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
        if (!res || !res.ok) throw new Error(`terms registry answered ${res ? res.status : 'nothing'}`);
        const doc = await res.json();
        if (!doc || !Array.isArray(doc.terms)) throw new Error('terms registry returned no terms');
        const version = doc.version == null ? null : String(doc.version).slice(0, 80);
        return OVTerms.compile(doc.terms, { version });
    };

    async function matcher() {
        const t = now();
        if (compiled && fetchedAt != null && t - fetchedAt < ttlMs) return compiled;
        if (failedAt != null && t - failedAt < retryMs) return compiled || null;
        if (!pending) {
            pending = fetchMatcher().then((m) => {
                compiled = m;
                fetchedAt = now();
                failedAt = null;
                pending = null;
                return m;
            }, (err) => {
                failedAt = now();
                pending = null;
                if (log && typeof log.warn === 'function') log.warn(`archive terms: ${err && err.message ? err.message : err}`);
                return compiled || null;
            });
        }
        return pending;
    }

    return {
        url,
        matcher,
        get compiled() { return compiled; },
        reset() { compiled = null; fetchedAt = null; failedAt = null; pending = null; },
    };
}

module.exports = { createTermsLinker };
