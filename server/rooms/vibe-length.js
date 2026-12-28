'use strict';
/**
 * How long Vibe's answer in a person's own Vibe chat (rooms.assistant = 1) may be (plan 266: the length is enforced at
 * the transport, not trusted to the prompt and max_tokens). With CHAT_VIBE_CHAT_MAX_WORDS set (config.ai.vibeChatMaxWords,
 * 20 to 1500; unset = no cap) every answer Vibe writes there is held to that many words:
 *   - the finished answer (ai-members.js afterPost: through tools or the chat.member.reply fallback, asked on the page,
 *     the Dock, by voice, from a DM or as a retry): cut at a sentence's or a line's end when one is near, else after a
 *     whole word with "…", then NOTICE, counted in the words (internal-vibe.js capWords, the rule Vibe by voice holds to);
 *   - the text as it streams (room_ai_delta): held to the words the finished answer keeps before NOTICE (and a closing
 *     fence), so a cut answer and a stopped one still hold every word the chat has shown (answer() below);
 *   - a stopped answer: what was written, held to the cap, the stopped mark counted in it;
 *   - each model's answer in a comparison (vibe-compare.js).
 * The cap of the moment holds each one. Chat's own lines after an answer (a reminder or a timer it really set) are kept
 * whole and are not counted: they say what was done. A code block a cut leaves open is closed (public/web/vibe-md.js's
 * fences), so the notice is never drawn as code. Separate from a room's AI members and from CHAT_VIBE_VOICE_MAX_WORDS.
 */
const config = require('../config');

const NOTICE = '(Shortened to fit. Ask me to go on.)';
const CHARS = 8000;   // the most a Vibe answer is (ai-members.js clean(…, 8000))
// The fences public/web/vibe-md.js draws a code block between: ``` and at most a language opens one, ``` alone closes it.
const FENCE_OPEN = /^\s*```\s*([\w+#.-]{0,20})\s*$/;
const FENCE_CLOSE = /^\s*```\s*$/;
const CLOSER = '\n```';
// Lines at the end that read as nothing: only a list's number or bullet (and a cut's "…").
const MARKERS = /(?:\n[ \t]*(?:\d{1,3}[.)]|[-*•+])[ \t]*…?)+$/u;
const SENTENCE_END = /[.!?…。！？]$/u;

const cap = () => config.ai.vibeChatMaxWords;
// Looked up on each call (the tests count capWords' runs).
const internal = () => require('../chat/internal-vibe');

/** The index of the line that opens a code block `lines` leave open, or -1. */
function openFence(lines) {
    let open = -1;
    for (let i = 0; i < lines.length; i += 1) {
        if (open < 0 && FENCE_OPEN.test(lines[i])) open = i;
        else if (open >= 0 && FENCE_CLOSE.test(lines[i])) open = -1;
    }
    return open;
}

/** `head` without what reads as nothing at its end: a line holding only a list's number or bullet, a fence that opens an empty code block. */
function settle(head) {
    let h = head;
    for (;;) {
        const before = h;
        h = h.replace(MARKERS, '').trimEnd();
        const lines = h.split('\n');
        if (lines.length > 1 && openFence(lines) === lines.length - 1) h = lines.slice(0, -1).join('\n').trimEnd();
        else if (lines.length === 1 && openFence(lines) === 0) h = '';
        if (h === before) return h;
    }
}

/** A kept head as it is drawn: "…" when the cut ends inside a sentence, an open code block closed, then the notice. */
function render(head, dots, notice) {
    const lines = head.split('\n');
    let out = head && dots && !/^\s*```/.test(lines[lines.length - 1]) ? `${head}…` : head;
    if (openFence(lines) >= 0) out += CLOSER;
    return [out, notice].filter(Boolean).join('\n');
}

/**
 * The most of `s` (trimmed) that, as render() draws it without a notice, has at most `words` words, the kept part being
 * a prefix of `s`: { head, dots: the cut ends inside a sentence, cut: something was left out }.
 */
function fit(s, words, chars) {
    const { wordCount } = internal();
    const all = settle(s);
    // All of it fits: only what reads as nothing is held back, until the words after it come.
    if (s.length <= chars && wordCount(render(all, false, '')) <= words) return { head: all, dots: false, cut: false };
    // Closing a code block adds a word ("```"): a word earlier, until the whole of it fits.
    for (let n = words; n > 0; n -= 1) {
        const out = internal().capWords(s, n, { notice: '', chars });
        let head = out;
        let dots = false;
        if (!s.startsWith(head) && head.endsWith('…')) { head = head.slice(0, -1); dots = true; }
        if (!s.startsWith(head)) continue;   // capWords keeps a prefix; anything else is not shown
        const settled = settle(head);
        dots = dots && settled === head;
        if (wordCount(render(settled, dots, '')) <= words) return { head: settled, dots, cut: true };
    }
    return { head: '', dots: false, cut: true };
}

/** The words and characters a cut answer's own part may have, `notice` after it. */
function room(words, notice) {
    return { words: words - internal().wordCount(notice), chars: CHARS - CLOSER.length - (notice ? notice.length + 1 : 0) - 1 };
}

/**
 * `text` held to `words` (the cap of now unless given), `notice` after a cut ('' for none). Within the cap, or no cap:
 * the text as it is. `floor` (answer(): what the chat already showed of it, a prefix of the text): kept whole when it is
 * more than the cut keeps and fits with the notice, so no word the chat showed is taken back.
 */
function held(text, { words = cap(), notice = NOTICE, floor = null } = {}) {
    const s = String(text == null ? '' : text);
    if (!(words > 0)) return s;
    const { wordCount } = internal();
    if (s.length <= CHARS && wordCount(s) <= words) return s;
    const t = s.trim();
    if (wordCount(notice) >= words) notice = '';   // config keeps the cap at 20 or more; below the notice's own words, no notice
    const fits = room(words, notice);
    let best = fit(t, fits.words, fits.chars);
    if (floor && floor.head.length > best.head.length && floor.head.length <= fits.chars && t.startsWith(floor.head)) {
        const dots = floor.dots || !SENTENCE_END.test(floor.head);
        if (wordCount(render(floor.head, dots, '')) <= fits.words) best = { head: floor.head, dots };
    }
    return render(best.head, best.dots, notice);
}

/** What was written before Stop, held so that it and `mark` (ai-members.js STOPPED_MARK) fit the cap together. */
function stopped(sofar, mark, floor = null) {
    const words = cap();
    if (!(words > 0)) return `${sofar}${mark}`;
    return `${held(sofar, { words: words - internal().wordCount(mark), notice: '', floor })}${mark}`;
}

/**
 * One answer as it is written (ai-members.js afterPost), `clean` its text's tidying (the finished answer's), so what
 * streamed and what is posted are the same text:
 *   - stream(sofar) (room_ai_delta): the text so far held to the words the finished answer keeps before NOTICE, a closing
 *     fence counted, and never fewer words than an earlier step of the same text showed;
 *   - final(text) and stopped(sofar, mark): held(), and stopped(), keeping at least what the stream showed.
 * Once a step is cut, the steps after it that only add to the same text show that same cut, and nothing is counted
 * again: the text is up to 8000 characters every DELTA_MS, and counting it again on each step kept Chat's one event loop
 * busy (a long answer past a cap of 300: 14% of it; four at once, 59%). A new tool round (a text that does not go on
 * from the one shown) is held afresh.
 */
function answer({ clean = (v) => String(v == null ? '' : v).trim() } = {}) {
    let from = null;    // the text whose cut is shown, while later steps only add to it
    let shown = null;   // { head, dots, text }: the last step the chat got, its head a prefix of the text
    return {
        stream(sofar) {
            if (!(cap() > 0)) { from = null; shown = null; return String(sofar == null ? '' : sofar); }
            const s = clean(sofar);
            if (from !== null && s.startsWith(from)) return shown.text;
            const fits = room(cap(), NOTICE);
            const next = fit(s, fits.words, fits.chars);
            if (shown && shown.head.length > next.head.length && s.startsWith(shown.head)) {
                from = s;
                return shown.text;
            }
            shown = { head: next.head, dots: next.dots, text: next.cut ? render(next.head, next.dots, '') : next.head };
            from = next.cut ? s : null;
            return shown.text;
        },
        final: (text) => held(text, { floor: shown }),
        stopped: (sofar, mark) => stopped(sofar, mark, shown),
    };
}

module.exports = { NOTICE, held, stopped, answer };
