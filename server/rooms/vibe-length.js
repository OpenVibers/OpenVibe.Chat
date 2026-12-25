'use strict';
/**
 * How long Vibe's answer in a person's own Vibe chat (rooms.assistant = 1) may be (plan 266: the length is enforced at
 * the transport, not trusted to the prompt and max_tokens). With CHAT_VIBE_CHAT_MAX_WORDS set (config.ai.vibeChatMaxWords,
 * 20 to 1500; unset = no cap) every answer Vibe writes there is held to that many words:
 *   - the finished answer (ai-members.js afterPost: through tools or the chat.member.reply fallback, asked on the page,
 *     the Dock, by voice, from a DM or as a retry): cut at a sentence's or a line's end when one is near, else after a
 *     whole word with "…", then NOTICE, counted in the words (internal-vibe.js capWords, the rule Vibe by voice holds to);
 *   - the text as it streams (room_ai_delta): never past the cap, so the chat never shows words it then takes back;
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

const cap = () => config.ai.vibeChatMaxWords;

/** A cut answer that still reads as Markdown: no line left holding only a list's number or bullet, no code block left open. */
function whole(out, notice) {
    const tail = notice ? `\n${notice}` : '';
    if (tail && !out.endsWith(tail)) return out;
    let head = (tail ? out.slice(0, -tail.length) : out).replace(/(?:\n[ \t]*(?:\d{1,3}[.)]|[-*•+])[ \t]*…?)+$/u, '').trimEnd();
    const lines = head.split('\n');
    let open = -1;
    for (let i = 0; i < lines.length; i += 1) {
        if (open < 0 && FENCE_OPEN.test(lines[i])) open = i;
        else if (open >= 0 && FENCE_CLOSE.test(lines[i])) open = -1;
    }
    if (open === lines.length - 1) head = lines.slice(0, -1).join('\n').trimEnd();
    else if (open >= 0) head = `${head}\n\`\`\``;
    return [head, notice].filter(Boolean).join('\n');
}

/**
 * `text` held to `words` (the cap of now unless given), `notice` after a cut ('' for none). Within the cap, or no cap:
 * the text as it is.
 */
function held(text, { words = cap(), notice = NOTICE } = {}) {
    const s = String(text == null ? '' : text);
    if (!(words > 0)) return s;
    const { capWords, wordCount } = require('../chat/internal-vibe');
    if (s.length <= CHARS && wordCount(s) <= words) return s;
    // Closing a code block adds a word ("```"): a word earlier, until the whole of it fits.
    for (let n = words; n > 0; n -= 1) {
        const out = whole(capWords(s, n, { notice, chars: CHARS }), notice);
        if (wordCount(out) <= words) return out;
    }
    return notice;
}

/** What was written before Stop, held so that it and `mark` (ai-members.js STOPPED_MARK) fit the cap together. */
function stopped(sofar, mark) {
    const words = cap();
    if (!(words > 0)) return `${sofar}${mark}`;
    return `${held(sofar, { words: words - require('../chat/internal-vibe').wordCount(mark), notice: '' })}${mark}`;
}

/**
 * One answer as it is written (room_ai_delta): a function of its text so far → that text held to the cap, without a
 * notice. Once a step is cut, the steps after it that only add to the same text show that same cut, and nothing is
 * counted again: the text is up to 8000 characters every DELTA_MS, and counting it again on each step kept Chat's one
 * event loop busy (a long answer past a cap of 300: 14% of it; four at once, 59%). A new tool round (a text that does
 * not go on from the cut one) is held afresh.
 */
function streamer() {
    let from = null;
    let shown = null;
    return (sofar) => {
        const s = String(sofar == null ? '' : sofar);
        if (from !== null && s.startsWith(from)) return shown;
        const out = held(s, { notice: '' });
        [from, shown] = out === s ? [null, null] : [s, out];
        return out;
    };
}

module.exports = { NOTICE, held, stopped, streamer };
