'use strict';
/**
 * "Show chat in my language" (Everybody talks to everybody, 2027-01-01): a public line of any platform in the reader's
 * language. The reader's page asks for the lines it has drawn (POST /api/chat/translations), so the original is never
 * late; the page then puts the translation in its place softly and keeps the original one press away (public/web/chat.js).
 * - Kept once for each line and language (chat_line_translations, with a hash of the words): the next reader pays nothing,
 *   an edited line is asked again.
 * - Names, links and emotes are never translated: they go to the model as ⟦n⟧ and come back as they were; an answer that
 *   lost or doubled one is not used.
 * - Without a model: a line of only names, links, emotes, numbers and chat words (gg, lol); a short common line (hi,
 *   thanks, good night) from the phrasebook; the translation Live already made into that language.
 * - A model only in the chat of a streamer who turned it on (reader_translation), within the stream's budget; the cheap
 *   model first, the standard one only when the cheap one did not answer properly. Global's own lines: globalPerDay.
 * - A kept translation is answered only while that switch is on: turned off, nobody is answered from it any more.
 * - Never a line Global holds back (global-standard heldFor: its row says it is held, or it says what nobody may say, a
 *   rule that may be newer than the line), whoever asks for it by its id.
 * The same answer for a reader's page and for a service (POST /internal/chat/translations, chat.translation.read: OpenRestream
 * sends a line on to a platform in the language the streamer picked for it).
 */
const crypto = require('crypto');
const db = require('../db/database');
const config = require('../config');
const ctx = require('../live-context');
const relayVisibility = require('./relay-visibility');
const standard = require('./global-standard');
const { NAMES, nameOf } = require('../inbox/translate');

const MAX_IDS = 50;
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const langOf = (v) => { const l = String(v || '').trim().toLowerCase().split(/[-_]/)[0]; return has(NAMES, l) ? l : null; };
const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 32);
const today = () => new Date().toISOString().slice(0, 10);
const enabled = () => config.readerTranslation.enabled;

// Never translated: links, @names, :codes:, emote-shaped words (PogChamp, xqcL) and the capital ones people type.
const KEEP = /https?:\/\/\S+|www\.\S+|@[\p{L}\p{N}_.-]{1,40}|:[\w+-]{1,40}:|\b[a-z]{2,}[A-Z][A-Za-z0-9]*\b|\b[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*\b|\b(?:KEKW|LUL|OMEGALUL|POGGERS|GG|EZ)\b/gu;
// The same in every language.
const CHAT_WORDS = new Set(['gg', 'ggs', 'gl', 'glhf', 'lol', 'lmao', 'lmfao', 'rofl', 'xd', 'xdd', 'pog', 'poggers', 'kekw', 'w', 'l', 'f', 'o7', 'ok', 'okay', 'brb', 'afk', 'wp', 'ez', 'hype', 'omg', 'wtf', 'www']);
const LAUGH = /^(?:(?:ha|he|hi|ja|je|ka|ks|k|rs|xa)+h?|w+|5+)$/u;
// Short common lines, the same meaning in each row; the first word of a cell is the answer, all of them are read.
const COMMON = [
    { en: 'hi|hey', es: 'hola', pt: 'oi', fr: 'salut', de: 'hallo|hi', it: 'ciao', ru: 'привет', ja: 'こんにちは', ko: '안녕하세요|안녕', zh: '你好' },
    { en: 'hello', es: 'hola', pt: 'olá|ola', fr: 'bonjour', de: 'hallo', it: 'salve', ru: 'здравствуйте', ja: 'こんにちは', ko: '안녕하세요', zh: '你好' },
    { en: 'thanks|thank you|thx|ty', es: 'gracias', pt: 'obrigado|obrigada|valeu', fr: 'merci', de: 'danke', it: 'grazie', ru: 'спасибо', ja: 'ありがとう', ko: '고마워요|감사합니다', zh: '谢谢' },
    { en: 'good morning', es: 'buenos días|buenos dias', pt: 'bom dia', fr: 'bonjour', de: 'guten Morgen', it: 'buongiorno', ru: 'доброе утро', ja: 'おはよう', ko: '좋은 아침', zh: '早上好' },
    { en: 'good night|gn', es: 'buenas noches', pt: 'boa noite', fr: 'bonne nuit', de: 'gute Nacht', it: 'buonanotte', ru: 'спокойной ночи', ja: 'おやすみ', ko: '잘 자요', zh: '晚安' },
    { en: 'welcome', es: 'bienvenido', pt: 'bem-vindo', fr: 'bienvenue', de: 'willkommen', it: 'benvenuto', ru: 'добро пожаловать', ja: 'ようこそ', ko: '환영해요', zh: '欢迎' },
    { en: 'bye', es: 'adiós|adios|chao', pt: 'tchau', fr: 'au revoir', de: 'tschüss|tschau', it: 'arrivederci', ru: 'пока', ja: 'またね', ko: '잘 가요', zh: '再见' },
];

function masked(text) {
    const kept = [];
    return { out: text.replace(KEEP, (m) => { kept.push(m); return `⟦${kept.length}⟧`; }), kept };
}
function unmasked(answer, kept) {
    const t = String(answer || '').trim();
    const marks = t.match(/⟦\d+⟧/g) || [];
    if (!t || marks.length !== kept.length || kept.some((_, i) => !marks.includes(`⟦${i + 1}⟧`))) return null;
    return t.replace(/⟦(\d+)⟧/g, (_, n) => kept[Number(n) - 1]).slice(0, 2000);
}

/** The line's words in `lang` without a model, or undefined when a model is needed. */
function free(text, lang, meta, edited) {
    const { out } = masked(text);
    const words = out.replace(/⟦\d+⟧/g, ' ').toLowerCase().match(/[\p{L}\p{M}]+/gu) || [];
    if (words.every((w) => CHAT_WORDS.has(w) || LAUGH.test(w))) return text;
    const tr = !edited && meta && typeof meta.translation === 'object' && meta.translation;
    if (tr && langOf(tr.from) === lang) return text;
    if (tr && langOf(tr.to) === lang && typeof tr.text === 'string' && tr.text) return tr.text;
    const [, core, tail] = /^\s*(.*?)[\s!?.~…,]*?([!?.~…]*)\s*$/su.exec(text);
    const said = core.toLowerCase().replace(/\s+/g, ' ');
    const row = said && COMMON.find((r) => Object.values(r).some((cell) => cell.toLowerCase().split('|').includes(said)));
    if (!row || !row[lang]) return undefined;
    const answer = row[lang].split('|')[0];
    return (core[0] !== core[0].toLowerCase() ? answer[0].toUpperCase() + answer.slice(1) : answer) + tail;
}

// One model attempt counts one against the budget: false when it is spent.
async function spend(key, limit) {
    if (!(limit > 0)) return false;
    return !!await db.get(`INSERT INTO chat_translation_budgets (budget_key, used) VALUES (?, 1)
        ON CONFLICT (budget_key) DO UPDATE SET used = chat_translation_budgets.used + 1 WHERE chat_translation_budgets.used < ?
        RETURNING used`, [key, limit]);
}

async function ask(text, lang, line, deps) {
    const ai = deps.aiClient || require('../ai/client');
    const { out, kept } = masked(text);
    const messages = [
        { role: 'system', content: `Translate the chat message into ${nameOf(lang)}. Answer with the translation only: no quotes, no notes. Each ⟦n⟧ is a name, a link or an emote: keep every one exactly once, as it is. If it is already in ${nameOf(lang)}, answer it unchanged.` },
        { role: 'user', content: out.slice(0, 1200) },
    ];
    const attribution = { service: 'chat', type: 'reader-translation', id: line.key, label: `line ${line.id}` };
    for (const [workflow, input] of [['ai.complete', { model: config.readerTranslation.cheapModel, messages, max_tokens: 400, temperature: 0 }],
        ['chat.member.turn', { messages, max_tokens: 400, temperature: 0 }]]) {
        if (!await spend(line.key, line.limit)) return null;
        const answer = await ai.structured(workflow, input, { force: true, attribution }).catch(() => null);
        const msg = answer && Array.isArray(answer.choices) && answer.choices[0] && answer.choices[0].message;
        const t = msg && typeof msg.content === 'string' ? unmasked(msg.content, kept) : null;
        if (t) return t;
    }
    return null;
}

const wordsOf = (row) => String(row.message || '').replace(/^\s*\.\s?/, '');   // ".msg" = the tts-off mark
const flying = new Map();
async function one(row, lang, owners, deps) {
    const text = wordsOf(row);
    let meta = row.metadata;
    if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { meta = null; } }
    const quick = free(text, lang, meta, !!row.edited_at);
    if (quick !== undefined) return quick;
    const owner = Number(row.channel_user_id) || Number(row.stream_owner) || 0;
    if (owner && !owners.has(owner)) {
        owners.set(owner, (async () => {
            const channel = await ctx.getChannelByUserId(owner).catch(() => null);
            const settings = channel ? await ctx.getChannelModerationSettings(channel.id) : null;
            return Number(settings && settings.reader_translation) === 1;
        })());
    }
    if (owner && !await owners.get(owner)) return null;   // also what is kept: the switch decides, not what was paid
    const said = hash(row.message);
    const kept = await db.get('SELECT text FROM chat_line_translations WHERE message_id = ? AND lang = ? AND said = ?', [row.id, lang, said]);
    if (kept) return kept.text;
    const line = owner
        ? { id: row.id, key: row.stream_id ? `stream:${row.stream_id}` : `channel:${owner}:${today()}`, limit: config.readerTranslation.perStream }
        : { id: row.id, key: `global:${today()}`, limit: config.readerTranslation.globalPerDay };
    const k = `${row.id}:${lang}:${said}`;
    if (!flying.has(k)) {
        flying.set(k, (async () => {
            const t = await ask(text, lang, line, deps);
            // Kept only while the line still says what was translated (it may be edited or deleted meanwhile).
            if (t) await db.run(`INSERT INTO chat_line_translations (message_id, lang, said, text)
                SELECT id, ?, ?, ? FROM chat_messages WHERE id = ? AND message = ? AND is_deleted = 0
                ON CONFLICT (message_id, lang) DO UPDATE SET said = excluded.said, text = excluded.text, created_at = ov_now()`, [lang, said, t, row.id, row.message]);
            return t;
        })().finally(() => flying.delete(k)));
    }
    return flying.get(k);
}

/** The public chat lines among `ids` in `lang`: [{ id, text }], only those whose words change. */
async function lines(ids, lang, deps = {}) {
    const want = [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, MAX_IDS);
    if (!want.length) return [];
    const rows = (await relayVisibility.filter(await db.all(`SELECT cm.*, s.user_id AS stream_owner FROM chat_messages cm
        LEFT JOIN ctx_streams s ON cm.stream_id = s.id LEFT JOIN ctx_managed_streams ms ON s.managed_stream_id = ms.id
        WHERE cm.id = ANY(?) AND cm.is_deleted = 0 AND COALESCE(cm.is_filtered, 0) = 0 AND cm.message_type = 'chat'
          AND (cm.auto_delete_at IS NULL OR datetime(cm.auto_delete_at) > ov_now()) AND ${ctx.listedSql('s', 'ms')}`, [want])))
        .filter((r) => !standard.heldFor(r));
    const owners = new Map(), out = [];
    for (let i = 0; i < rows.length; i += 4) {
        const batch = rows.slice(i, i + 4);
        const texts = await Promise.all(batch.map((r) => one(r, lang, owners, deps).catch(() => null)));
        batch.forEach((r, j) => { if (texts[j] && texts[j] !== wordsOf(r)) out.push({ id: Number(r.id), text: texts[j] }); });
    }
    return out;
}

module.exports = { enabled, langOf, lines, free, masked, unmasked, MAX_IDS, LANGS: Object.keys(NAMES) };
