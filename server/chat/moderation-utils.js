'use strict';
/**
 * moderation-utils.js — Shared chat moderation logic (moved from OpenVibe.Live, W6; Live's browser
 * chat.js mirrors the same patterns)
 *
 * This module is the single authoritative source for:
 *  - Text normalization (leet-char mapping, NFKD, de-duplication)
 *  - Built-in slur category pattern definitions
 *  - Matching helpers used by both server and client code
 *
 * SERVER AUTHORITATIVE: Even if the client pre-send check misses a variant,
 * the server always runs these same checks before forwarding the message.
 *
 * KEEP IN SYNC: The browser-side copy of these definitions lives in
 * public/js/chat.js as CHAT_CORE_SLUR_CATEGORIES. When updating patterns
 * here, update that constant there too (or vice-versa).
 * Important safety framing:
 * This is defensive moderation work. Do not generate, expand, list, or repeat offensive protected-class terms in comments, docs, test names, commit messages, logs, or UI text. Use neutral placeholders like BLOCKED_TERM_ALPHA / BLOCKED_TERM_BETA in tests where possible. Existing repository patterns may be refactored, but do not add new hateful terminology unless it already exists in the codebase and is strictly necessary for preserving current behavior.
 */

// ── Leet-char substitution map ──────────────────────────────────────────────
// Applied before any pattern matching to catch common substitution ciphers.
const LEET_MAP = {
    '0': 'o', '1': 'i', '2': 'z', '3': 'e', '4': 'a',
    '5': 's', '6': 'g', '7': 't', '8': 'b', '9': 'g',
    '@': 'a', '$': 's', '!': 'i', '|': 'i', '+': 't',
};

// What a word is dressed up with so a list does not know it: characters nobody sees, letters of other alphabets that look
// like ours, and letters drawn as symbols. (NFKD already turns full-width, circled and styled letters into plain ones.)
const UNSEEN = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\u{e0000}-\u{e007f}]/gu;
const LOOKALIKE = {
    а: 'a', α: 'a', ɑ: 'a', ᴀ: 'a', с: 'c', ϲ: 'c', ᴄ: 'c', ԁ: 'd', ᴅ: 'd', е: 'e', ε: 'e', ɛ: 'e', є: 'e', ᴇ: 'e', ғ: 'f', ꜰ: 'f',
    ɡ: 'g', ց: 'g', ɢ: 'g', ԍ: 'g', һ: 'h', ʜ: 'h', і: 'i', ı: 'i', ι: 'i', ɪ: 'i', ɨ: 'i', '¡': 'i', κ: 'k', к: 'k', ᴋ: 'k', ӏ: 'l', ʟ: 'l',
    м: 'm', ᴍ: 'm', п: 'n', ո: 'n', η: 'n', ɴ: 'n', о: 'o', ο: 'o', ᴏ: 'o', ø: 'o', р: 'p', ρ: 'p', ᴘ: 'p', г: 'r', ɾ: 'r', ʀ: 'r',
    ѕ: 's', ꜱ: 's', т: 't', τ: 't', ᴛ: 't', υ: 'u', ᴜ: 'u', у: 'y', ү: 'y', ʏ: 'y', ᴡ: 'w', х: 'x', '€': 'e',
};
/** The plain letter behind one character: a flag letter or a letter in a filled circle or square, a look-alike, leet. */
function plainLetter(ch) {
    const c = ch.codePointAt(0);
    if (c >= 0x1f1e6 && c <= 0x1f1ff) return String.fromCharCode(97 + c - 0x1f1e6);
    if (c >= 0x1f150 && c <= 0x1f169) return String.fromCharCode(97 + c - 0x1f150);
    if (c >= 0x1f170 && c <= 0x1f189) return String.fromCharCode(97 + c - 0x1f170);
    return LOOKALIKE[ch] || LEET_MAP[ch] || ch;
}
const plainLetters = (input) => Array.from(String(input || '').replace(UNSEEN, '').toLowerCase(), plainLetter).join('');

// ── Built-in slur category definitions ────────────────────────────────────
// Patterns are matched against normalizeSlurPatternText() output (spaces
// preserved, leet mapped, accents stripped, non-alphanumeric removed).
//
// N-word notes:
//   (?:a+[sz]?|e+r+[sz]?) catches:
//     base
//     plural
//   The second pattern catches the "nick/knick" family (different root).
//   Both patterns are deliberately word-boundary anchored to reduce false positives.
const CORE_SLUR_CATEGORIES = [
    {
        key: 'n_word',
        label: 'N-word and variants',
        patterns: [
            // Base + plural forms: ****a, ****as, ****az, ****er, ****ers, ****az
            // ...and every inflection of the -er form (-ers, -ering, -erin, -ered, -erish) and -ah/-uh: a line that used one
            // passed both a channel's nudge and the global feed (2026-10-25). Real words that share the first letters
            // (niggle, niggard) are not matched: neither continues with a or er.
            '\\bn+i+g+g+(?:a+[hsz]?|u+h+|e+r+(?:[sz]|i+n+g*[sz]?|e+d+|i+s+h+)?)\\b',
            // Alternate root family: nick, knick, etc.
            '\\b[kn]*n+h?i+c?k+e+r+s?\\b',
        ],
    },
    {
        key: 'antisemitic',
        label: 'Antisemitic slurs',
        patterns: [
            '\\bk+\\s*[iy]+\\s*k+\\s*e+[sz]?\\b',
            '\\bj+\\s*e+\\s*w+\\s*s?\\s+w+\\s*i+\\s*l+\\s*l+\\s+n+\\s*o+\\s*t+\\s+r+\\s*e+\\s*p+\\s*l+\\s*a+\\s*c+\\s*e+\\b',
        ],
    },
    {
        key: 'homophobic',
        label: 'Homophobic slurs',
        patterns: [
            '\\bf+\\s*a+\\s*g+(?:[oi]+\\s*t+)?[sz]?\\b',
        ],
    },
    {
        key: 'racial',
        label: 'Racial slurs',
        patterns: [
            '\\bs+\\s*p+\\s*i+\\s*c+[sz]?\\b',
            '\\bc+\\s*h+\\s*i+\\s*n+\\s*k+[sz]?\\b',
        ],
    },
];

// Add a reusable candidate generation helper for built-in pattern matching.
for (const cat of CORE_SLUR_CATEGORIES) {
    cat.generateCandidates = (text) => {
        // "it's pics" is not a slur: an apostrophe and its s belong to the word before them.
        const normalized = normalizeSlurPatternText(String(text || '').replace(/(\w)['\u2019]s\b/gi, '$1'));
        if (!normalized) return [];
        const collapsed = normalized.replace(/\s+/g, '');
        return [normalized, collapsed];
    };
}

// Pre-compile all patterns at module load time.
for (const cat of CORE_SLUR_CATEGORIES) {
    cat.compiled = cat.patterns
        .map((src) => { try { return new RegExp(src, 'i'); } catch { return null; } })
        .filter(Boolean);
}

// ── Normalization helpers ────────────────────────────────────────────────────

/**
 * The channel's configured slur-filter terms: one per line or comma, lowercased, at most 200.
 * (chat-server.js reads them the same way; the overlay feed reads them here.)
 */
function parseSlurFilterTerms(rawTerms) {
    return String(rawTerms || '')
        .split(/[\n,]/)
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean)
        .slice(0, 200);
}

/**
 * The channel's configured slur-filter regexes: one per line, at most 300.
 */
function parseRegexLines(rawRegexes) {
    return String(rawRegexes || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, 300);
}

/**
 * Heavy normalization: strip everything to just unambiguous letters.
 * Used for configured-term substring matching where inter-word boundaries
 * are not needed.
 *
 * Steps: lowercase → leet map → NFKD + accent strip → letters only → dedup consecutive chars
 */
function normalizeSlurText(input) {
    const ascii = plainLetters(input).normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
    const lettersOnly = ascii.replace(/[^a-z]/g, '');
    return lettersOnly.replace(/(.)\1{1,}/g, '$1');
}

/**
 * Pattern normalization: preserve word boundaries (spaces) so regex anchors work.
 * Used for core category pattern matching and custom regex matching.
 *
 * Steps: lowercase → leet map → NFKD + accent strip → collapse non-alphanum to spaces
 */
function normalizeSlurPatternText(input) {
    const ascii = plainLetters(input).normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
    return ascii.replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// ── Matching helpers ─────────────────────────────────────────────────────────

/**
 * Returns true if the normalized text hits any enabled built-in slur category.
 *
 * Two normalization passes are run:
 *  1. Space-preserved: "n i g g a" — catches word-boundary-separated attempts
 *  2. Space-collapsed: "****a"    — catches letter-by-letter separation via dots/dashes
 *  3. The ways round both (wayRound below), for the n-word family and for a word spelled one letter at a time
 *
 * @param {string} text - Raw message text (pre-normalization).
 * @param {string[]} disabledCategories - Category keys to skip (per-channel setting).
 */
function containsCoreSlur(text, disabledCategories = []) {
    const disabled = new Set(disabledCategories);
    return CORE_SLUR_CATEGORIES.some((cat) => {
        if (disabled.has(cat.key)) return false;
        const candidates = cat.generateCandidates(text);
        return candidates.some((candidate) => cat.compiled.some((pat) => pat.test(candidate))) || wayRound(cat.key, text);
    });
}

// 2026-12-26: a word spelled "x x x x" and said twice in one line passed both forms above (collapsed, it runs into its own
// repeat, so no word boundary follows it) and stood in global chat. The same word, found wherever it is:
const ANYWHERE = {
    n_word: /(?<!s)n+i+g+g+(?:e+r|a+(?!r)|u+h)/,      // not the ordinary words that hold it (s-, -ard)
    antisemitic: /k+[iy]+k+e/,
    homophobic: /f+a+g+(?:[oi]+t)?/,
    racial: /s+p+i+c|c+h+i+n+k/,
};
// One vowel starred out ("x*xxxx"), the usual way to say it and not have said it.
const STARRED = /(?<![a-z])n[^a-z0-9\s]{1,2}gg+(?:er|a|uh)[a-z]{0,4}(?![a-z])/;
/** Spelled one letter at a time (three or more in a row), cut into pieces, run together with other letters, or starred. */
function wayRound(key, text) {
    const pattern = ANYWHERE[key];
    if (!pattern) return false;
    const tokens = normalizeSlurPatternText(text).split(' ').filter(Boolean);
    let run = '', letters = 0;
    for (const t of [...tokens, '  ']) {
        if (/^(.)\1*$/.test(t) && t !== '  ') { run += t; letters++; continue; }
        if (letters >= 3 && pattern.test(run)) return true;
        run = ''; letters = 0;
    }
    if (key !== 'n_word') return false;
    if (tokens.some((t) => pattern.test(t)) || STARRED.test(String(text || '').replace(UNSEEN, '').toLowerCase())) return true;
    // "xxx xxx": neighbours that make the word only together.
    return tokens.some((t, i) => t.length <= 5 && [2, 3, 4].some((n) => {
        const part = tokens.slice(i, i + n);
        return part.length === n && part.every((x) => x.length <= 5) && /^n+i+g+g+(?:e+r+|a+|u+h+)[sz]?$/.test(part.join(''));
    }));
}

// ── What is held back (server/chat/global-standard.js, held-lines.js) ───────
// The built-in list, and racism and calls for violence against a people that it does not name. Narrower than the Friendly
// filter, which folds a line on one person's screen with a tap to open it: this keeps a line from everybody, so a word that
// has an ordinary meaning is not here, or only without it.
const HATE = [
    '(?<!\\bmaine )\\bc+o+o+n+s?\\b(?! cat)', '\\bg+o+o+k+s?\\b', '\\bw+e+t+b+a+c+k+s?\\b', '\\bb+e+a+n+e+r+s?\\b', '\\bp+a+k+i+s?\\b',
    '\\b(?:t+o+w+e+l+|r+a+g+)\\s*h+e+a+d+s?\\b', '\\bj+i+g+a+b+o+o+s?\\b', '\\bp+o+r+c+h+\\s*m+o+n+k+e+y+s?\\b', '\\bz+i+p+p+e+r+\\s*h+e+a+d+s?\\b',
    '\\br+e+g+g+i+n+s?\\b', '\\b(?:h+e+i+l+|s+i+e+g+)\\s+(?:h+i+t+l+e+r+|h+e+i+l+)\\b',
    '\\bw+h+i+t+e+\\s+p+o+w+e+r+\\b(?!\\s+(?:cable|cord|supply|adapter|button|led|light|bank|strip|brick|plug|bar))',
    '\\bg+a+s+\\s+(?:t+h+e+|a+l+l+)(?:\\s+t+h+e+)?\\s+(?:j+e+w+|k+i+k+e+|b+l+a+c+k+s|m+u+s+l+i+m+|a+r+a+b+|m+e+x+i+c+a+n+)\\w*',
    '\\bk+i+l+l+\\s+a+l+l+\\s+(?:t+h+e+\\s+)?(?:j+e+w+|b+l+a+c+k+s|m+u+s+l+i+m+|w+h+i+t+e+s|m+e+x+i+c+a+n+|a+s+i+a+n+|a+r+a+b+)\\w*',
    '\\bh+i+t+l+e+r+\\s+(?:d+i+d+\\s+n+o+t+h+i+n+g+\\s+w+r+o+n+g+|w+a+s+\\s+r+i+g+h+t+)\\b',
    '\\bh+o+l+o+c+a+u+s+t+\\s+(?:n+e+v+e+r+\\s+h+a+p+p+e+n+e+d+|i+s+\\s+a+\\s+(?:l+i+e+|h+o+a+x+))\\b',
    // Telling somebody to kill themselves, and children: the owner, 2026-12-26: "racism and bad stuff".
    '\\bk+y+s+\\b', '\\bk+i+l+l+\\s+(?:y+o+u+r+|u+r+|y+a+)\\s*s+e+l+[fv]+(?:e+s+)?\\b', '\\b(?:n+e+c+k+|h+a+n+g+)\\s+(?:y+o+u+r+|u+r+)\\s*s+e+l+f+\\b',
    '\\bh+o+p+e+\\s+(?:y+o+u+|u+)\\s+(?:d+i+e+|g+e+t+\\s+c+a+n+c+e+r+)\\b', ].map((src) => new RegExp(src));
// Sexual lines about children are held in every room, whatever its streamer chose: that is the law's rule, not a streamer's.
const NEVER = ['\\b(?:c+h+i+l+d+|k+i+d+d+i+e+)\\s*p+o+r+n+\\w*', '\\bm+i+n+o+r+s?\\s+(?:n+u+d+e+s+|s+e+x+)\\b'].map((src) => new RegExp(src));
const neverAllowed = (text) => { if (!text) return false; if (typeof text !== 'string') text = String(text); const n = normalizeSlurPatternText(text); return NEVER.some((re) => re.test(n)); };
// The same cut into short lines by one sender (global-standard.js): their letters run together, wherever in them it stands.
const NEVER_SPELLED = /(?:c+h+i+l+d+|k+i+d+i+e+)p+o+r+n|m+i+n+o+r+s?(?:n+u+d+e+s|s+e+x)/;
const neverSpelled = (texts) => NEVER_SPELLED.test(normalizeSlurPatternText(texts.join('')).replace(/ /g, ''));
function hatefulPart(text, allowed = []) {
    if (containsCoreSlur(text, allowed)) return true;
    const n = normalizeSlurPatternText(text);
    return HATE.some((re) => re.test(n)) || NEVER.some((re) => re.test(n)) || /(?<!\d)14\s*\/\s*88(?!\d)/.test(text);
}
// A line is read in pieces, and once: a page of Global asks about the same lines for every reader, and thousands of the
// same letter in one line made the patterns above slow for everybody.
const PIECE = 800, LAP = 120, KNOWN_MAX = 4000;
const known = new Map();
function hatefulWords(text, allowed) {
    if (text == null || text === '') return false;
    const raw = String(text);
    let bad = allowed.length ? undefined : known.get(raw);
    if (bad !== undefined) return bad;
    const s = raw.replace(/(.{1,8}?)\1{3,}/gsu, '$1$1$1');   // the same few signs over and over say no more than three times
    bad = false;
    for (let at = 0; at < s.length && !bad;) {
        // A piece ends between two words, so no word is cut into another one.
        let end = at + PIECE;
        if (end < s.length) { const gap = s.slice(end, end + LAP).search(/\s/); end += gap < 0 ? LAP : gap; }
        bad = hatefulPart(s.slice(at, end), allowed);
        if (end >= s.length) break;
        const back = s.slice(end - LAP, end).search(/\s/);   // the next one begins a few words earlier
        at = back < 0 ? end - 40 : end - LAP + back;
    }
    if (allowed.length) return bad;
    if (known.size >= KNOWN_MAX) known.delete(known.keys().next().value);
    if (raw.length <= 8000) known.set(raw, bad);
    return bad;
}
const hateful = (text) => hatefulWords(text, []);
/** The same without the built-in categories a streamer switched off for their room (slur_filter_disabled_categories). */
const hatefulExcept = (text, allowed) => hatefulWords(text, allowed);

/**
 * Returns true if the normalized text matches any of the provided custom regex lines.
 * Lines may be bare patterns or /pattern/flags wrapped patterns.
 *
 * @param {string} text - Raw message text.
 * @param {string[]} regexLines - Array of pattern strings (user-configured).
 */
function containsRegexSlur(text, regexLines) {
    const normalized = normalizeSlurPatternText(text);
    if (!normalized) return false;
    const candidates = [normalized, normalized.replace(/\s+/g, '')];
    const compiled = compileRegexList(regexLines, { forceInsensitive: true });
    return compiled.some((pat) => testUserRegex(pat, candidates));
}

// Streamer-written patterns run on every viewer line in the one chat process: a catastrophic
// pattern (nested or overlapping quantifiers) would freeze chat for every room. They run in a
// vm context with a time budget; a pattern that exceeds it is switched off for this process.
const USER_REGEX_BUDGET_MS = 25;
const _slowUserPatterns = new Set();
let _regexSandbox = null;
function regexSandbox() {
    if (!_regexSandbox) {
        const vm = require('vm');
        const context = vm.createContext(Object.create(null));
        context.__test = vm.runInContext(
            '(function (src, flags, texts) { var r = new RegExp(src, flags); for (var i = 0; i < texts.length; i++) { r.lastIndex = 0; if (r.test(texts[i])) return true; } return false; })',
            context
        );
        _regexSandbox = { context, script: new vm.Script('__test(__src, __flags, __texts)') };
    }
    return _regexSandbox;
}
function testUserRegex(pat, texts) {
    const key = `${pat.flags}/${pat.source}`;
    if (_slowUserPatterns.has(key)) return false;
    const box = regexSandbox();
    box.context.__src = pat.source;
    box.context.__flags = pat.flags;
    box.context.__texts = texts.slice();
    try {
        return box.script.runInContext(box.context, { timeout: USER_REGEX_BUDGET_MS }) === true;
    } catch (err) {
        if (err && err.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
            _slowUserPatterns.add(key);
            console.warn(`[Moderation] custom slur regex exceeded ${USER_REGEX_BUDGET_MS}ms and is disabled: /${pat.source.slice(0, 80)}/`);
        }
        return false;
    } finally {
        box.context.__texts = null;
    }
}

/**
 * Returns true if the heavy-normalized text contains any of the configured term substrings.
 *
 * @param {string} text - Raw message text.
 * @param {string[]} terms - Array of configured term strings (user-configured).
 */
function containsConfiguredSlur(text, terms) {
    const normalizedText = normalizeSlurText(text);
    if (!normalizedText) return false;
    for (const term of terms) {
        const normalizedTerm = normalizeSlurText(term);
        if (!normalizedTerm || normalizedTerm.length < 2) continue;
        if (normalizedText.includes(normalizedTerm)) return true;
    }
    return false;
}

/**
 * Compile an array of raw pattern strings into RegExp objects.
 * Supports /pattern/flags wrapped syntax. Invalid patterns are silently skipped.
 *
 * @param {string[]} patternStrings
 * @param {{ forceInsensitive?: boolean }} opts
 * @returns {RegExp[]}
 */
function compileRegexList(patternStrings, { forceInsensitive = true } = {}) {
    const compiled = [];
    for (const raw of patternStrings || []) {
        if (!raw || raw.length > 200) continue;
        let source = raw;
        let flags = forceInsensitive ? 'i' : '';
        const slashWrapped = raw.match(/^\/(.+)\/([a-z]*)$/i);
        if (slashWrapped) {
            source = slashWrapped[1];
            flags = slashWrapped[2] || '';
            if (forceInsensitive && !flags.includes('i')) flags += 'i';
        }
        try {
            compiled.push(new RegExp(source, flags));
        } catch {
            // Ignore invalid user-provided regex patterns.
        }
    }
    return compiled;
}

// ── Friendly global chat (viewer-side) ───────────────────────────────────────
// What the "Friendly global chat" setting hides on a viewer's screen. Nothing is deleted and
// nobody is banned for it — the message is still there for anyone with the setting off, and the
// viewer can reveal it with a tap. It is on for a viewer's first day so partners and newcomers
// looking around don't meet the roughest corners first.
//
// Patterns run against normalizeSlurPatternText() output (lower case, leetspeak folded), with the
// same word-boundary style as the core list. Deliberately narrow: slurs, hate slogans, threats,
// sexual content and anything involving minors — not ordinary swearing.
const FRIENDLY_FILTER_CATEGORIES = [
    ...CORE_SLUR_CATEGORIES.map(c => ({ key: c.key, label: c.label, patterns: c.patterns })),
    {
        key: 'slurs_more',
        label: 'Other slurs',
        patterns: [
            '\\br+e+t+a+r+d+(?:e+d+|s+)?\\b',
            '\\bt+r+a+n+n+(?:y+|i+e+s+)\\b',
            '\\bc+o+o+n+s?\\b',
            '\\bg+o+o+k+s?\\b',
            '\\bw+e+t+b+a+c+k+s?\\b',
            '\\bb+e+a+n+e+r+s?\\b',
            '\\b(?:t+o+w+e+l+|r+a+g+|s+a+n+d+)\\s*(?:h+e+a+d+|n+i+g+g+\\w*)s?\\b',
            '\\bd+y+k+e+s?\\b',
            '\\bs+h+e+m+a+l+e+s?\\b',
            '\\bp+a+k+i+s?\\b',
        ],
    },
    {
        key: 'hate',
        label: 'Hate slogans',
        patterns: [
            '\\b(?:h+e+i+l+|s+i+e+g+)\\s+(?:h+i+t+l+e+r+|h+e+i+l+)\\b',
            '\\b14\\s*[/.]?\\s*88\\b',
            '\\bg+a+s+\\s+(?:t+h+e+|a+l+l+)\\s+\\w+',
            '\\bw+h+i+t+e+\\s+p+o+w+e+r+\\b',
            '\\bk+i+l+l+\\s+a+l+l+\\s+(?:t+h+e+\\s+)?(?:j+e+w+|b+l+a+c+k+|g+a+y+|m+u+s+l+i+m+|t+r+a+n+|w+h+i+t+e+|m+e+x+i+c+a+n+|a+s+i+a+n+)\\w*',
            '\\bh+i+t+l+e+r+\\s+(?:d+i+d+\\s+n+o+t+h+i+n+g+\\s+w+r+o+n+g+|w+a+s+\\s+r+i+g+h+t+)\\b',
            '\\bh+o+l+o+c+a+u+s+t+\\s+(?:n+e+v+e+r+\\s+h+a+p+p+e+n+e+d+|d+i+d+n+\'?t+\\s+h+a+p+p+e+n+|i+s+\\s+a+\\s+(?:l+i+e+|h+o+a+x+))\\b',
        ],
    },
    {
        key: 'threats',
        label: 'Threats and self-harm baiting',
        patterns: [
            '\\bk+y+s+\\b',
            '\\bk+i+l+l+\\s+y+o+u+r+\\s*s+e+l+f+\\b',
            '\\b(?:i+\\s*(?:\'?l+l+|w+i+l+l+|a+m+\\s+g+o+n+n+a+|a+m+\\s+g+o+i+n+g+\\s+t+o+)|i+m+\\s+g+o+n+n+a+)\\s+(?:k+i+l+l+|m+u+r+d+e+r+|s+h+o+o+t+|s+t+a+b+)\\s+(?:y+o+u+|u+)\\b',
            '\\bh+o+p+e+\\s+(?:y+o+u+|u+)\\s+d+i+e+\\b',
            '\\bg+o+\\s+d+i+e+\\b',
        ],
    },
    {
        key: 'sexual',
        label: 'Sexual content',
        patterns: [
            '\\br+a+p+(?:e+|e+d+|i+n+g+|i+s+t+s?)\\b',
            '\\bc+u+m+(?:m+i+n+g+|s+h+o+t+)?\\b',
            '\\bc+o+c+k+s?\\b',
            '\\bp+u+s+s+(?:y+|i+e+s+)\\b',
            '\\bb+l+o+w+\\s*j+o+b+s?\\b',
            '\\bp+o+r+n+\\w*',
            '\\bn+u+d+e+s+\\b',
            '\\bj+e+r+k+(?:i+n+g+)?\\s+o+f+f+\\b',
        ],
    },
    {
        key: 'minors',
        label: 'Anything sexualising minors',
        patterns: [
            '\\bp+e+d+o+(?:p+h+i+l+e+s?|s+)?\\b',
            '\\bc+h+i+l+d+\\s*p+o+r+n+\\w*',
            '\\bc+p+\\b',
            '\\bl+o+l+i+(?:c+o+n+)?s?\\b',
            '\\bm+i+n+o+r+s?\\s+(?:n+u+d+e+s+|s+e+x+)',
        ],
    },
];
for (const cat of FRIENDLY_FILTER_CATEGORIES) {
    cat.compiled = cat.patterns.map((src) => { try { return new RegExp(src, 'i'); } catch { return null; } }).filter(Boolean);
}
/** The category a message falls in for the friendly filter, or null. */
function friendlyFilterCategory(text) {
    // Both spellings: leetspeak folding catches "n1gg…", but it also turns "14/88" into letters.
    const n = normalizeSlurPatternText(text);
    const raw = String(text || '').toLowerCase();
    for (const cat of FRIENDLY_FILTER_CATEGORIES) if (cat.compiled.some(re => re.test(n) || re.test(raw))) return cat.key;
    return null;
}

// ── Exports ──────────────────────────────────────────────────────────────────
module.exports = {
    LEET_MAP,
    CORE_SLUR_CATEGORIES,
    FRIENDLY_FILTER_CATEGORIES,
    friendlyFilterCategory,
    parseSlurFilterTerms,
    parseRegexLines,
    normalizeSlurText,
    normalizeSlurPatternText,
    containsCoreSlur,
    hateful, hatefulExcept, neverAllowed, neverSpelled,
    containsRegexSlur,
    containsConfiguredSlur,
    compileRegexList,
};
