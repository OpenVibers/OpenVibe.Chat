'use strict';
/**
 * The help widget's length rule on Vibe's reply itself (plan item 266): the prompt asks for one to four sentences, and
 * with CHAT_INBOX_AI_MAX_SENTENCES set Chat holds the reply to that many here, at the transport, whatever the model
 * wrote. Unset, the reply is posted as it came (only the 4000-character body limit holds it).
 *
 * What counts:
 * - a sentence, as Intl.Segmenter finds it, inside each line ("Mr. Smith" stays one sentence; 。！？ end one too);
 * - a list (lines starting with -, *, •, + or 1. / 1)) counts as one sentence, and keeps at most LIST_ITEMS items;
 * - a link that only says where a fact came from ("Source: https://…", "[FAQ](https://…)") never counts, and is kept
 *   even after a cut (at most two), because the prompt asks Vibe to name its sources;
 * - blank lines never count.
 * A cut always falls between sentences, so the visitor reads whole sentences; a line ending in ":" left dangling by
 * the cut (a list's lead-in) goes too.
 */

const SENTENCES = new Intl.Segmenter('und', { granularity: 'sentence' });
const LIST_ITEMS = 6;
const LIST = /^\s*(?:[-*•+]|\d{1,3}[.)])\s+\S/u;
const URL_RE = /https?:\/\/\S+/giu;
const MD_LINK = /!?\[([^\]]*)\]\([^)]*\)/gu;
// "Mr. Smith", "St. Louis", "9 a.m. Monday", "the U.S. Army", "(e.g. Paris", "J. Smith": a title's, a dotted
// abbreviation's or an initial's full stop ends no sentence (Intl.Segmenter breaks before a capital). Joining one that
// does end a sentence ("open at 9 a.m. Call then.") counts two as one: the cut still falls between whole sentences.
const ABBR = /(?:^|[\s(["'])(?:Mr|Mrs|Ms|Dr|Prof|St|Mt|Jr|Sr|No|Nr|Inc|Ltd|Co|vs|(?:\p{L}\.){1,}\p{L}|\p{Lu})\.\s+$/u;

const wordsIn = (t) => t.split(/\s+/u).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
function isCite(t) {
    if (!/https?:\/\//iu.test(t)) return false;
    return wordsIn(t.replace(MD_LINK, '$1 ').replace(URL_RE, ' ')) <= 3;
}

/** The reply as units, in order, whose texts join back to it exactly. */
function units(text) {
    const out = [];
    for (const line of text.split(/(?<=\n)/u)) {
        if (!line.trim()) { out.push({ text: line, kind: 'blank' }); continue; }
        if (LIST.test(line)) { out.push({ text: line, kind: 'item' }); continue; }
        let carry = '';
        for (const { segment } of SENTENCES.segment(line)) {
            if (ABBR.test(segment)) { carry += segment; continue; }
            const t = carry + segment;
            carry = '';
            out.push({ text: t, kind: isCite(t) ? 'cite' : 'sentence' });
        }
        if (carry) out.push({ text: carry, kind: 'sentence' });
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
        if (u.kind === 'item') {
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
