'use strict';
/**
 * Term matcher for the public archive pages (plan-link-graph-1218, consumer 5: Chat archive pages,
 * server-side). The registry lives on OpenVibe.Network (public GET /api/v1/terms); the shared
 * openvibe-shared/ov-terms linker does the matching and the archive page escapes and draws the links.
 * One registry response is compiled per version and cached; a failed refresh keeps the last good
 * matcher and retries after a short back-off. A page never fails because the registry is down.
 */
const OVTerms = require('openvibe-shared/ov-terms');

const DENSITY_WORDS = 60;
const MAX_LINKS = 40;

/** Ineligible prose spans: fenced/inline code, Markdown headings and blockquotes, authored URLs/links,
 *  quoted text and @handles. Everything else is eligible prose for term linking. */
function eligibleRanges(src) {
    const text = String(src == null ? '' : src);
    const mask = new Uint8Array(text.length).fill(1);
    const off = (start, end) => { for (let i = Math.max(0, start); i < Math.min(text.length, end); i++) mask[i] = 0; };
    // Line-level fences, headings and blockquotes.
    let fence = null;
    for (let pos = 0; pos < text.length;) {
        const nl = text.indexOf('\n', pos);
        const end = nl < 0 ? text.length : nl;
        const line = text.slice(pos, end);
        const fm = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
        if (fence) {
            if (fm && fm[1][0] === fence[0] && fm[1].length >= fence.length) fence = null;
            off(pos, end);
        } else if (fm) {
            fence = fm[1];
            off(pos, end);
        } else if (/^\s{0,3}#{1,6}/.test(line) || /^\s{0,3}>/.test(line)) {
            off(pos, end);
        }
        pos = nl < 0 ? text.length : nl + 1;
    }
    // Inline backtick code spans (same-line, matching backtick run).
    for (let pos = 0; pos < text.length;) {
        const nl = text.indexOf('\n', pos);
        const end = nl < 0 ? text.length : nl;
        const line = text.slice(pos, end);
        let i = 0;
        while (i < line.length) {
            if (line[i] !== '`') { i++; continue; }
            let j = i;
            while (j < line.length && line[j] === '`') j++;
            const marker = line.slice(i, j);
            const close = line.indexOf(marker, j);
            if (close < 0) { i = j; continue; }
            off(pos + i, pos + close + marker.length);
            i = close + marker.length;
        }
        pos = nl < 0 ? text.length : nl + 1;
    }
    // Authored URLs, Markdown links/images and HTML anchors: preserve authored links untouched.
    for (const re of [
        /https?:\/\/[^\s<>"']+/gi,
        /\bwww\.[^\s<>"']+/gi,
        /!?\[[^\]\n]*\]\([^)\s]+(?:\s[^)]*)?\)/g,
        /<a\b[^>]*>[\s\S]*?<\/a>/gi,
    ]) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(text))) off(m.index, m.index + m[0].length);
    }
    // Quoted strings (straight/curly; single quotes only as a pair at word boundaries).
    const quoteRe = /"(?:[^"\\\n]|\\.)*"|“[^”\n]*”|‘[^’\n]*’|(?<![\p{L}\p{N}_])'(?:[^'\\\n]|\\.)*'(?![\p{L}\p{N}_])/gu;
    let qm;
    while ((qm = quoteRe.exec(text))) off(qm.index, qm.index + qm[0].length);
    // @handles.
    const handleRe = /(?<![\p{L}\p{N}_])@[\p{L}\p{N}_](?:[\p{L}\p{N}_.-]*[\p{L}\p{N}_])?/gu;
    let hm;
    while ((hm = handleRe.exec(text))) off(hm.index, hm.index + hm[0].length);
    const ranges = [];
    for (let i = 0; i < text.length;) {
        if (!mask[i]) { i++; continue; }
        let j = i + 1;
        while (j < text.length && mask[j]) j++;
        ranges.push([i, j]);
        i = j;
    }
    return ranges;
}

function isSelf(term, self) {
    if (!self) return false;
    const list = Array.isArray(self) ? self : [self];
    return list.some((x) => x && (x === term.id || x === term.url || String(term.url).replace(/\/$/, '') === String(x).replace(/\/$/, '')));
}

/** Link eligible prose only, keeping the shared linker's density rule (one link per 60 words) and cap.
 *  Returns contiguous parts over the whole source: { start, end, text, term? }. Ineligible text (URLs,
 *  quotes, code, headings, @handles) is returned unlinked and unchanged. */
function linkProse(src, { matcher = null, self = null } = {}) {
    const text = String(src == null ? '' : src);
    if (!matcher || !matcher.size) return text ? [{ start: 0, end: text.length, text }] : [];
    const picked = [];
    const seen = new Set();
    let lastWord = -Infinity;
    let linked = 0;
    const wordsBefore = (pos) => (text.slice(0, pos).match(/\S+/g) || []).length;
    outer: for (const [a, b] of eligibleRanges(text)) {
        const segment = text.slice(a, b);
        for (const h of OVTerms.find(segment, matcher)) {
            if (linked >= MAX_LINKS) break outer;
            if (!h.term || isSelf(h.term, self) || seen.has(h.term.id)) continue;
            const start = a + h.start, end = a + h.end;
            const wordPos = wordsBefore(start);
            if (linked > 0 && wordPos - lastWord < DENSITY_WORDS) continue;
            picked.push({ start, end, term: h.term });
            seen.add(h.term.id);
            lastWord = wordPos;
            linked++;
        }
    }
    const parts = [];
    let cursor = 0;
    for (const hit of picked) {
        if (hit.start > cursor) parts.push({ start: cursor, end: hit.start, text: text.slice(cursor, hit.start) });
        parts.push({ start: hit.start, end: hit.end, text: text.slice(hit.start, hit.end), term: hit.term });
        cursor = hit.end;
    }
    if (cursor < text.length || !parts.length) parts.push({ start: cursor, end: text.length, text: text.slice(cursor) });
    return parts;
}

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

module.exports = { createTermsLinker, eligibleRanges, linkProse, DENSITY_WORDS, MAX_LINKS };
