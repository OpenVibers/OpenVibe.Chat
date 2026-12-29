'use strict';
/**
 * OpenVibe.Chat — every voice can be heard before it is picked (the owner, 2026-12-28: "the voice inventory sucks").
 *
 * A sample is one fixed line in the voice's own name ("Hey, I am Gary. This is how I read your messages."; the French,
 * German, Russian and Japanese voices say it in their language), made once and kept:
 *   - a voice our server speaks (espeak-ng and the voice_* ones) is rendered here and kept under DATA_DIR/voice-samples;
 *   - a cloud voice is spoken once through the path a chat line takes (AI's /v1/audio/speech) on Chat's own account,
 *     never on a person's share, at most one try a day per voice (the try is written down before it is made), then
 *     kept in OpenVibe.Media for good (on this disk when Media cannot take it, so a paid line is never thrown away).
 * The file name carries a hash of the voice's definition and its line: a changed voice makes a new sample.
 * The two voices that are one person's have no public sample.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const tts = require('./tts-engine');

const DAY_MS = 24 * 60 * 60 * 1000;
const LINES = {
    en: (n) => `Hey, I am ${n}. This is how I read your messages.`,
    fr: (n) => `Salut, je suis ${n}. Voici comment je lis vos messages.`,
    de: (n) => `Hallo, ich bin ${n}. So lese ich deine Nachrichten vor.`,
    ru: (n) => `Привет, я ${n}. Вот так я читаю твои сообщения.`,
    ja: (n) => `こんにちは、${n}です。こうしてあなたのメッセージを読みます。`,
};
const EXT = { 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/ogg': 'ogg' };

const dir = () => path.join(config.dataDir, 'voice-samples');
const voiceOf = (id) => (Object.prototype.hasOwnProperty.call(tts.VOICE_CATALOG, id) ? tts.VOICE_CATALOG[id] : null);
/** Only catalogue voices that are not one person's. */
const sampleable = (id) => !!voiceOf(String(id || '')) && !tts.PERSONAL_VOICES.has(id);

function lineFor(id) {
    const v = voiceOf(id);
    const lang = String((v.params && v.params.voice) || 'en').toLowerCase().split(/[-+]/)[0];
    return (LINES[lang] || LINES.en)(v.name);
}
/** `<id>-<hash of the definition and the line>`: the stem of every file the voice's sample has. */
function stem(id) {
    return `${id}-${crypto.createHash('sha256').update(JSON.stringify([voiceOf(id), lineFor(id)])).digest('hex').slice(0, 16)}`;
}

/** The kept sample: { path, mimeType, etag } on this disk, { url, etag } in Media, or null. */
function kept(id, names = null) {
    const s = stem(id);
    const has = (n) => (names ? names.has(n) : fs.existsSync(path.join(dir(), n)));
    for (const [mimeType, ext] of Object.entries(EXT)) {
        if (has(`${s}.${ext}`)) return { path: path.join(dir(), `${s}.${ext}`), mimeType, etag: s };
    }
    if (has(`${s}.media.json`)) {
        try {
            const m = JSON.parse(fs.readFileSync(path.join(dir(), `${s}.media.json`), 'utf8'));
            if (m && /^https:\/\//.test(String(m.url))) return { url: m.url, etag: s };
        } catch { /* a torn record: no sample */ }
    }
    return null;
}

/** The ids that have a sample now (one directory read for the whole list). */
function available() {
    let names;
    try { names = new Set(fs.readdirSync(dir())); } catch { return new Set(); }
    return new Set(Object.keys(tts.VOICE_CATALOG).filter((id) => sampleable(id) && kept(id, names)));
}

function writeAtomic(name, data) {
    fs.mkdirSync(dir(), { recursive: true });
    const tmp = path.join(dir(), `.${name}.${process.pid}.${Date.now()}`);
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, path.join(dir(), name));
}

async function make(id) {
    const v = voiceOf(id);
    const s = stem(id);
    if (!tts.isServerVoice(v)) {
        const settings = tts.getTTSSettings();
        if (!settings.enabled || !settings.exchange) return null;
        const tried = path.join(dir(), `${s}.tried`);
        try { if (Date.now() - fs.statSync(tried).mtimeMs < DAY_MS) return null; } catch { /* never tried */ }
        writeAtomic(`${s}.tried`, new Date().toISOString());
    }
    let result;
    try { result = await tts.speakSample(lineFor(id), id); } catch (err) {
        console.warn(`[TTS] The sample of ${id} could not be made (${String(err.message || '').slice(0, 160)}): tried again in a day`);
        return null;
    }
    if (!result || !result.audio || result.fallback) return null;   // a stand-in is not this voice
    const buf = Buffer.from(result.audio, 'base64');
    const mimeType = EXT[String(result.mimeType).split(';')[0]] ? String(result.mimeType).split(';')[0] : 'audio/mpeg';
    if (!tts.isServerVoice(v)) {
        try {
            const obj = await require('../media/client').uploadObject(buf, { filename: `voice-sample-${id}.${EXT[mimeType]}`, mimeType });
            if (obj && obj.url) { writeAtomic(`${s}.media.json`, JSON.stringify({ url: obj.url, id: obj.id })); return kept(id); }
        } catch (err) { console.warn(`[TTS] Media did not take the sample of ${id} (${String(err.message || '').slice(0, 160)}): kept on disk`); }
    }
    writeAtomic(`${s}.${EXT[mimeType]}`, buf);
    return kept(id);
}

const making = new Map();
/** The voice's sample, made on the first ask: twenty asks at once make it once. */
async function sample(id) {
    if (!sampleable(id)) return null;
    const have = kept(id);
    if (have) return have;
    if (!making.has(id)) making.set(id, make(id).catch(() => null).finally(() => making.delete(id)));
    return making.get(id);
}

module.exports = { sample, available, sampleable, lineFor, stem, dir };
