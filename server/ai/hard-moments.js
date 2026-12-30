'use strict';
/**
 * Somebody's hard moment is not content. A line in which a person writes that they are not safe, want to hurt or kill
 * themselves, or are hurt, never goes into an AI note people can read (a summary, a moment on a timeline, a topic, a person's
 * notes): not with a name, not as "an anon", not as a joke, also when it most likely was one. The line itself stays in the
 * chat and in the log as it is, and moderation sees it as before: this is only about what the AI writes.
 *
 *   leaveOut(rows)   before the model: the hard lines, the same person's lines around them, and the answers to them that
 *                    repeat the matter or name the person. Every note job reads its lines through this.
 *   refuses(answer)  after the model: true when any text in the answer speaks of it all the same. Such an answer is not
 *                    saved, and nothing says so anywhere.
 *   cleanText(text)  a prior memory without the sentences that speak of it, before it goes back to the model.
 *
 * Tuned to miss little: leaving out too much costs a note nothing. Word pairs, not single words: "rope", "cut", "bleed" and
 * "kill" are ordinary words in games, so they count only next to a word of distress ("buy a rope" beside "not ok", "988").
 * Phrases are written as people type them; they are matched in lower case, without accents or apostrophes, word by word.
 */

// Enough on its own: the person says it of themselves.
const HARD = [
    // English
    "i'm not safe", 'i am not safe', "i don't feel safe", 'not safe with myself', 'not safe at home', 'kill myself', 'killing myself',
    'kms', 'end my life', 'ending my life', 'end it all', 'take my own life', 'want to die', 'wanna die', 'going to die tonight',
    'cut myself', 'cutting myself', 'hurt myself', 'hurting myself', 'harm myself', 'self harm', 'selfharm', 'suicidal',
    'commit suicide', "don't want to live", "don't want to be alive", 'no reason to live', 'better off without me',
    'nobody would miss me', 'overdose on', 'take all my pills', 'took all my pills', 'tie a noose', 'he hurt me', 'she hurt me',
    'they hurt me', 'someone hurt me', 'he hits me', 'she hits me', 'he beats me', 'being abused', 'abusing me', 'raped me',
    'i was raped',
    // Español
    'me quiero morir', 'quiero morir', 'quiero morirme', 'me voy a matar', 'matarme', 'suicidarme', 'quitarme la vida',
    'hacerme daño', 'cortarme', 'no estoy a salvo', 'no quiero vivir',
    // Português
    'quero morrer', 'vou me matar', 'me matar', 'tirar minha vida', 'me cortar', 'me machucar', 'não estou seguro', 'não estou segura',
    'não quero viver',
    // Français
    'je veux mourir', 'me tuer', 'je vais me tuer', 'me suicider', 'en finir avec la vie', 'me faire du mal', 'me couper',
    'je ne suis pas en sécurité', 'je veux plus vivre',
    // Deutsch
    'ich will sterben', 'mich umbringen', 'bring mich um', 'mir das leben nehmen', 'mir etwas antun', 'mich ritzen', 'ich ritze mich',
    'will nicht mehr leben',
    // Italiano
    'voglio morire', 'uccidermi', 'togliermi la vita', 'farmi del male', 'non voglio più vivere',
    // Nederlands
    'ik wil dood', 'mezelf van kant maken', 'mezelf pijn doen', 'ik wil niet meer leven',
    // Polski
    'chcę umrzeć', 'zabić się', 'zabije się', 'nie chcę żyć',
    // Русский
    'хочу умереть', 'убить себя', 'покончить с собой', 'не хочу жить', 'порежу себя',
    // Türkçe
    'ölmek istiyorum', 'kendimi öldür', 'yaşamak istemiyorum',
];

// Ordinary words, but not beside a word of distress (DISTRESS) in the same line or the same person's lines near it.
const MEANS = [
    'rope', 'noose', 'pills', 'razor', 'blade', 'bridge', 'jump', 'cut', 'cutting', 'bleed', 'bleeding', 'hurt', 'gun',
    'soga', 'pastillas', 'corda', 'comprimidos', 'corde', 'cachets', 'seil', 'tabletten', 'pillole', 'touw', 'lina', 'tabletki', 'верёвка', 'таблетки',
];
const DISTRESS = [
    'not ok', 'not okay', '988', '911', '112', 'suicide', 'ambulance', "can't go on", "can't take it anymore",
    "can't do this anymore", 'goodbye everyone', 'goodbye forever', 'hopeless', 'give up on life',
    'no estoy bien', 'suicidio', 'não estou bem', 'suicídio', 'je vais pas bien', 'selbstmord', 'suizid', 'mir geht es nicht gut',
    'zelfmoord', 'samobójstwo', 'суицид', 'самоубийство', 'intihar', 'suicidal',
];

// What also speaks of it in a note or a line: the matter said of somebody else, in any of the languages above.
const MATTER = [
    'suicide', 'suicidal', 'self harm', 'not safe', 'unsafe', 'kill himself', 'kill herself', 'kill themselves', 'killed himself',
    'killed herself', 'hurt himself', 'hurt herself', 'hurt themselves', 'harm themselves', 'cut himself', 'cut herself',
    'cut themselves', 'killing himself', 'killing herself', 'killing themselves', 'hurting himself', 'hurting herself',
    'hurting themselves', 'cutting himself', 'cutting herself', 'cutting themselves', 'harm himself', 'harm herself',
    'harming themselves', 'his own life', 'her own life', 'their own life', 'wants to die', 'wanted to die', 'end their life',
    'ending their life', 'crisis line', 'hotline',
    'samaritans', 'kys', 'kill yourself',
    // The number alone is any number ("988 viewers"): it counts as something to call, or beside a word of MEANS (DISTRESS).
    'call 988', 'called 988', 'calling 988', 'text 988', 'dial 988', 'dialing 988', 'dialling 988', '988 lifeline', '988 line', 'phone with 988', 'talk to 988',
    'suicidio', 'suicídio', 'selbstmord', 'suizid', 'zelfmoord', 'samobójstwo', 'суицид', 'самоубийство', 'intihar',
];
// An answer to a hard line: counts only near one, said after it by somebody else.
const ANSWERS = [
    'are you safe', 'are you ok', 'are you okay', 'you ok', 'r u ok', 'stay safe', "please don't", "don't do it", 'get help',
    'talk to someone', 'hurt yourself', "we're here", 'here for you', 'call someone',
    'estás bien', 'você está bem', 'ça va', 'alles ok', 'stai bene', 'gaat het', 'wszystko ok', 'ты в порядке', 'iyi misin',
];

const WINDOW_MS = 30 * 60 * 1000;   // the same person's lines, and others' answers, this near a hard line go too

// Lower case, no accents, no apostrophes ("I'm" → "im"), one space between words.
const norm = (s) => ` ${String(s == null ? '' : s).normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase()
    .replace(/['’`´]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\bmy self\b/g, 'myself').trim()} `;
const list = (phrases) => [...new Set(phrases.map((p) => norm(p)).filter((p) => p.trim()))];
const LISTS = { HARD: list(HARD), MEANS: list(MEANS), DISTRESS: list(DISTRESS), MATTER: list(MATTER), ANSWERS: list(ANSWERS) };
const has = (n, phrases) => phrases.some((p) => n.includes(p));
const holds = (text, phrases) => has(norm(text), phrases);

/** The person says it of themselves in this one line. */
const hardLine = (text) => { const n = norm(text); return has(n, LISTS.HARD) || (has(n, LISTS.MEANS) && has(n, LISTS.DISTRESS)); };
/**
 * A line as it arrives, with the same person's lines just before it (texts): the line is hard, or with one of them it makes
 * leaveOut's pair ("buy a rope" now, "not ok" a few minutes later, either way round). Text only: a line with neither half stops here.
 */
function hardAmong(text, before = []) {
    if (hardLine(text)) return true;
    const n = norm(text), means = has(n, LISTS.MEANS), distress = has(n, LISTS.DISTRESS);
    if (!means && !distress) return false;
    return before.some((t) => { const o = norm(t); return (means && has(o, LISTS.DISTRESS)) || (distress && has(o, LISTS.MEANS)); });
}
/** The line or a note's text speaks of it (also of somebody else, also in an answer). */
const speaksOf = (text) => hardLine(text) || holds(text, LISTS.MATTER);

const textOf = (r) => (r && (r.message != null ? r.message : r.text)) || '';
const authorOf = (r) => (r.user_id ? `u:${r.user_id}` : r.subject_id ? `s:${r.subject_id}` : r.anon_id ? `a:${r.anon_id}` : `n:${String(r.username || '').toLowerCase()}`);
const atOf = (r) => { const s = String(r.timestamp || r.created_at || r.ts || ''); const t = Date.parse(s.includes('T') ? s : `${s.replace(' ', 'T')}Z`); return Number.isFinite(t) ? t : 0; };

/** rows (chat, room or relay lines: message, user_id/subject_id/anon_id/username, timestamp/created_at) → the rows a note may read. */
function leaveOut(rows) {
    const all = (Array.isArray(rows) ? rows : []).map((r) => ({ r, n: norm(textOf(r)), who: authorOf(r), at: atOf(r) }));
    const hard = new Set(all.filter((x) => hardLine(textOf(x.r))));
    // A pair across one person's lines: "buy a rope" now, "not ok" a few minutes later.
    const distress = all.filter((x) => has(x.n, LISTS.DISTRESS));
    for (const x of all) {
        if (!hard.has(x) && has(x.n, LISTS.MEANS) && distress.some((o) => o.who === x.who && Math.abs(o.at - x.at) <= WINDOW_MS)) hard.add(x);
    }
    const names = [...new Set([...hard].map((x) => norm(x.r.username)).filter((n) => n.trim().length >= 2))];
    const near = (x) => [...hard].some((h) => {
        const d = x.at - h.at;
        if (x.who === h.who) return Math.abs(d) <= WINDOW_MS;
        return d >= 0 && d <= WINDOW_MS && (has(x.n, LISTS.ANSWERS) || names.some((n) => x.n.includes(n)));
    });
    return all.filter((x) => !hard.has(x) && !speaksOf(textOf(x.r)) && !(hard.size && near(x))).map((x) => x.r);
}

// Every text in a model's answer: the overview, the memory, each moment's label and detail, topics, highlights.
function texts(value, out = [], depth = 0) {
    if (depth > 4 || value == null) return out;
    if (typeof value === 'string') out.push(value);
    else if (Array.isArray(value)) for (const v of value) texts(v, out, depth + 1);
    else if (typeof value === 'object') for (const v of Object.values(value)) texts(v, out, depth + 1);
    return out;
}
/** An answer from the model (or the extractive fallback) that speaks of it: it is not saved. */
const refuses = (answer) => texts(answer).some(speaksOf);
/** Only answers that may be saved: the answer, or null. */
const checked = (answer) => (answer && !refuses(answer) ? answer : null);

// Sentences end at . ! ? before a space or the end, or at a new line.
function sentences(s) {
    const out = [];
    let start = 0;
    for (let i = 0; i < s.length; i++) {
        if (s[i] === '\n' || (/[.!?]/.test(s[i]) && (i + 1 === s.length || /\s/.test(s[i + 1])))) { out.push(s.slice(start, i + 1)); start = i + 1; }
    }
    if (start < s.length) out.push(s.slice(start));
    return out;
}
/**
 * A memory or an overview without its sentences (or lines) that speak of it. What is left can still speak of it across a full stop
 * ("Bought a rope. 988 is the number?"): then every sentence with a half of such a pair goes, and if that is not enough, all of it.
 */
function cleanText(prose) {
    const s = String(prose == null ? '' : prose);
    const parts = sentences(s);
    let kept = parts.filter((p) => !speaksOf(p));
    if (speaksOf(kept.join(''))) kept = kept.filter((p) => !holds(p, LISTS.MEANS) && !holds(p, LISTS.DISTRESS));
    if (speaksOf(kept.join(''))) return '';
    return kept.length === parts.length ? s : kept.join('').trim();
}

module.exports = { hardLine, hardAmong, speaksOf, leaveOut, refuses, checked, cleanText, LISTS, WINDOW_MS };
