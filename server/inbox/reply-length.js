'use strict';
/**
 * The help widget's length rule on Vibe's reply itself (plan item 266): the prompt asks for one to four sentences, and
 * with CHAT_INBOX_AI_MAX_SENTENCES set Chat holds the reply to that many here, at the transport, whatever the model
 * wrote. Unset, the reply is posted as it came (only the 4000-character body limit holds it).
 *
 * What counts:
 * - a sentence, as Intl.Segmenter finds it, inside each paragraph ("Mr. Smith" stays one sentence; 。！？ end one too).
 *   A line that ends without a sentence's mark runs on into the next ("within 14 days\nunless it was used." is one);
 * - a list (lines starting with -, *, •, + or 1. / 1), an indented line under an item belonging to it) counts as one
 *   sentence, and keeps at most LIST_ITEMS items;
 * - a fenced code block (```) or a pipe table (| … |) counts as one sentence and is kept whole or not at all: the widget
 *   draws Vibe's reply as Markdown (public/web/vibe-md.js), and half a fence or a table's header alone draws as junk;
 * - a link that only says where a fact came from ("Source: https://…", "[FAQ](https://…)", a label and its links with
 *   nothing after them) never counts, and is kept even after a cut (at most two), because the prompt asks Vibe to name
 *   its sources; a sentence with a link in it ("Read https://… now.") is prose, however short, and counts;
 * - blank lines never count.
 * A cut always falls between sentences, so the visitor reads whole sentences; a line ending in ":" left dangling by
 * the cut (a list's, a block's or a table's lead-in) goes too.
 */

const SENTENCES = new Intl.Segmenter('und', { granularity: 'sentence' });
const LIST_ITEMS = 6;
const LIST = /^\s*(?:[-*•+]|\d{1,3}[.)])\s+\S/u;
// The blocks vibe-md.js draws whole: a fence runs from ``` to the next bare ``` (or the end), a table over | lines.
const FENCE_OPEN = /^\s*```/u;
const FENCE_CLOSE = /^\s*```\s*$/u;
const TABLE = /^\s*\|/u;
const INDENTED = /^[ \t]+\S/u;
// A line whose last mark (before closing quotes or brackets) ends a sentence; any other line runs on into the next.
const ENDS = /[.!?。！？…][”’"')\]]*\s*$/u;
// "ext. 5", "Art. 6", "approx. 10": Intl.Segmenter breaks after a word's full stop before a number in some contexts
// ("Call 555-1234 ext. 5. We answer." read "Call 555-1234 ext."). A number after a word's full stop starts no
// sentence here; joining "3 days. 5 more." counts two as one, and the cut still falls between whole sentences.
const WORD_DOT = /\p{L}\.\s+$/u;
const DIGIT_FIRST = /^\p{N}/u;
// "Mr. Smith", "Capt. Lee", "St. Louis", "9 a.m. Monday", "the U.S. Army", "(e.g. Paris", "J. Smith": a title's, a
// dotted abbreviation's or an initial's full stop ends no sentence (Intl.Segmenter breaks before a capital). Joining one
// that does end a sentence ("open at 9 a.m. Call then.") counts two as one: the cut still falls between whole sentences.
const TITLES = 'Mr|Mrs|Ms|Messrs|Mme|Mlle|Dr|Prof|Rev|Fr|Hon|Capt|Lt|Col|Maj|Gen|Sgt|Cpl|Adm|Cmdr|Gov|Sen|Rep|Pres|Supt|Asst|'
    + 'Dept|Univ|St|Mt|Ft|Jr|Sr|No|Nr|Inc|Ltd|Co|vs';
const ABBR = new RegExp(`(?:^|[\\s(["'])(?:${TITLES}|(?:\\p{L}\\.){1,}\\p{L}|\\p{Lu})\\.\\s+$`, 'u');

const wordsIn = (t) => t.split(/\s+/u).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
// A source line is a label, its links and nothing else: "Source: https://…", "**Sources:** [FAQ](…) and https://…",
// "See https://…", a bare link. The label ends in ":" or is one of these pointing words; any other words before the
// link ("Pay at https://…"), any word after it ("Read https://… now.") or a link whose own text is a sentence make
// the line prose, which counts like any sentence.
const LINK = /!?\[([^\]]*)\]\([^)]*\)|<?https?:\/\/[^\s>]+>?/giu;
const POINTER = /^(?:see(?: also| here)?|sources?|refs?|references?|more(?: info| information)?|read more|learn more|details|via|cf|links?)$/iu;
const LINK_TEXT_WORDS = 4;
function isCite(t) {
    if (!/https?:\/\//iu.test(t)) return false;
    const links = [...t.matchAll(LINK)];
    if (!links.length) return false;
    const first = links[0].index;
    const last = links[links.length - 1];
    if (wordsIn(t.slice(last.index + last[0].length)) > 0) return false;
    if (links.some((m) => m[1] !== undefined && wordsIn(m[1]) > LINK_TEXT_WORDS)) return false;
    const between = t.slice(first, last.index + last[0].length).replace(LINK, ' ');
    if (between.split(/\s+/u).some((w) => /[\p{L}\p{N}]/u.test(w) && !/^(?:and|or|&)$/iu.test(w.replace(/[^\p{L}&]/gu, '')))) return false;
    const label = t.slice(0, first).replace(/[*_~`#>()[\]"'“”‘’]/gu, ' ').replace(/\s+/gu, ' ').trim();
    if (!label) return true;
    if (wordsIn(label) > 3) return false;
    if (/[:：]$/u.test(label)) return true;
    return POINTER.test(label.replace(/[\s.,;\-–—]+$/u, ''));
}

/** Whether a full stop ends no sentence: after a title, a dotted abbreviation or an initial, or a word's before a number. */
const noEnd = (seg, next) => ABBR.test(seg) || (next !== undefined && WORD_DOT.test(seg) && DIGIT_FIRST.test(next.trimStart()));
/** Whether a line runs on into the next one: it ends without a sentence's mark, or with a full stop that ends none. */
const runsOn = (line, next) => !ENDS.test(line) || noEnd(line, next);

/** One paragraph's sentences: Intl.Segmenter over the paragraph read as one line, cut back out of it exactly. */
function sentencesOf(para, out) {
    const flat = para.replace(/[\r\n]/gu, ' ');   // same length: the segment indices are the paragraph's
    const segs = [...SENTENCES.segment(flat)].map(({ index, segment }) => para.slice(index, index + segment.length));
    let carry = '';
    segs.forEach((seg, k) => {
        const next = segs[k + 1];
        if (noEnd(seg, next)) { carry += seg; return; }
        const t = carry + seg;
        carry = '';
        out.push({ text: t, kind: isCite(t) ? 'cite' : 'sentence' });
    });
    if (carry) out.push({ text: carry, kind: 'sentence' });
}

/** The reply as units, in order, whose texts join back to it exactly. */
function units(text) {
    const out = [];
    const lines = text.split(/(?<=\n)/u);
    const plain = (l) => l.trim() && !FENCE_OPEN.test(l) && !TABLE.test(l) && !LIST.test(l);
    for (let i = 0; i < lines.length;) {
        const line = lines[i];
        let j = i + 1;
        if (!line.trim()) { out.push({ text: line, kind: 'blank' }); i = j; continue; }
        if (FENCE_OPEN.test(line)) {
            while (j < lines.length && !FENCE_CLOSE.test(lines[j])) j += 1;
            j = Math.min(j + 1, lines.length);
            out.push({ text: lines.slice(i, j).join(''), kind: 'block' }); i = j; continue;
        }
        if (TABLE.test(line)) {
            while (j < lines.length && TABLE.test(lines[j])) j += 1;
            out.push({ text: lines.slice(i, j).join(''), kind: 'block' }); i = j; continue;
        }
        if (LIST.test(line)) {
            while (j < lines.length && INDENTED.test(lines[j]) && plain(lines[j])) j += 1;
            out.push({ text: lines.slice(i, j).join(''), kind: 'item' }); i = j; continue;
        }
        // A paragraph: lines that run on (no sentence's mark at the end, or a full stop that ends no sentence: "Ask Mr.\n
        // Smith", "ext.\n5"), never across a source line. The break must be decided here, before sentencesOf can join.
        while (j < lines.length && plain(lines[j]) && runsOn(lines[j - 1], lines[j]) && !isCite(lines[j - 1]) && !isCite(lines[j])) j += 1;
        sentencesOf(lines.slice(i, j).join(''), out);
        i = j;
    }
    return out;
}

const leadInOnly = (kept) => {
    const said = kept.filter((u) => u.kind !== 'blank' && u.kind !== 'cite');
    return said.length === 1 && said[0].kind === 'sentence' && /:\s*$/u.test(said[0].text);
};

/**
 * At most `max` sentences of `text` (0 = no cap: the text as it is). Returns { text, cut, sentences }: `cut` says
 * whether anything was dropped, `sentences` how many the reply had (counted as above, up to the first cut).
 */
function capSentences(text, max, { listItems = LIST_ITEMS } = {}) {
    const s = String(text == null ? '' : text).trim();
    if (!(max > 0) || !s) return { text: s, cut: false, sentences: 0 };
    const kept = [];
    const late = [];   // sources after the cut
    let count = 0;
    let inList = false;
    let items = 0;
    let cut = false;
    for (const u of units(s)) {
        if (cut) {
            if (u.kind === 'cite' && late.length < 2) late.push(u.text.trim());
            continue;
        }
        if (u.kind === 'blank' || u.kind === 'cite') { kept.push(u); continue; }
        if (u.kind === 'block') {
            // A code block or a table: one sentence, whole or not at all; like a list, it rides with a lone lead-in.
            inList = false;
            if (!(count >= max && leadInOnly(kept))) count += 1;
            if (count > max) { cut = true; continue; }
        } else if (u.kind === 'item') {
            // A list counts as one sentence; with the cap reached on a lead-in that is the reply's only sentence
            // ("Our hours:" at a cap of one), the list rides with it, or the visitor would read the lead-in alone.
            if (!inList) { inList = true; items = 0; if (!(count >= max && leadInOnly(kept))) count += 1; }
            items += 1;
            if (count > max || items > listItems) { cut = true; continue; }
        } else {
            inList = false;
            count += 1;
            if (count > max) { cut = true; continue; }
        }
        kept.push(u);
    }
    if (!cut) return { text: s, cut: false, sentences: count };
    // The cut left a lead-in ("Our hours:") with nothing after it, or blank lines: they go.
    while (kept.length > 1) {
        const last = kept[kept.length - 1];
        if (last.kind === 'blank' || (last.kind === 'sentence' && /:\s*$/u.test(last.text))) kept.pop();
        else break;
    }
    const head = kept.map((u) => u.text).join('').trim();
    return { text: [head, ...late].filter(Boolean).join('\n'), cut: true, sentences: count };
}

module.exports = { capSentences, LIST_ITEMS };
