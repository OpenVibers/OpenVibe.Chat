'use strict';
/**
 * A person's spent AI allowance pauses their paid voices (server/chat/tts-engine.js): once Exchange answers
 * ai.allowance_spent, their lines carry the device-voice instruction until the reset AI sent back (its retry_at, else
 * its Retry-After, else the next UTC midnight), without asking Exchange again. The pause is kept in the database (it
 * survives a restart) and in memory (a database that cannot be read or written does not cost the person their paid
 * voice, nor ask Exchange again after a refusal).
 *
 * Two refusals, two pauses (12-28): ai.allowance_spent is one person's share of the day and pauses that person alone;
 * ai.speech_cap_reached is what OpenVibe spends on cloud voices and pauses everybody, or, when it is one provider's own cap,
 * everybody's lines in that provider's voices. Both live in the same table: a pause for everybody has a name that is no person's.
 *
 * A person's lines that arrive while one of theirs is with Exchange wait for its answer, so a burst asks once; they wait
 * at most waitMs, so an Exchange that hangs (its 60 s timeout) holds nobody's next line longer than that.
 */
const DAY = 86400000;
const MAX_PAUSE = 31 * DAY;
const SHARE = 'ai.allowance_spent';
const CAP = 'ai.speech_cap_reached';
const everybody = (engine) => (engine ? `everybody:${engine}` : 'everybody');
const device = (until, notice = false, code = SHARE) => ({ audio: null, mimeType: null, engine: 'browser', fallback: true,
    code, retryAt: new Date(until).toISOString(), notice });
/** When the allowance resets: AI's own word when it is a time ahead (at most a month), else the next UTC midnight. */
function resetAt(err, t) {
    const said = Date.parse(err && err.retryAt);
    if (Number.isFinite(said) && said > t && said <= t + MAX_PAUSE) return said;
    return Math.floor(t / DAY) * DAY + DAY;
}
function createSpeechAllowance({ read, write, now = Date.now, waitMs = 5000, log = console }) {
    const pending = new Map();
    const known = new Map();   // subject (or everybody) → until, as this process last saw it
    let warned = 0;
    const warn = (m) => { const t = now(); if (t - warned < 600000) return; warned = t; log.warn(m); };
    async function pausedUntil(subject, t) {
        const mine = known.get(subject) || 0;
        if (mine > t) return mine;
        if (mine) known.delete(subject);
        try { return Number(await read(subject)) || 0; } catch (err) {
            warn(`[TTS] speech allowance unreadable (${String(err.message || '').slice(0, 120)}): asking Exchange`);
            return 0;
        }
    }
    function behind(previous) {
        if (!previous) return Promise.resolve();
        let timer;
        const bound = new Promise((resolve) => { timer = setTimeout(resolve, waitMs); });
        return Promise.race([previous.catch(() => {}), bound]).finally(() => clearTimeout(timer));
    }
    /** `engine`: whose voices the line asks for, so one provider's cap rests that provider's voices only. */
    function run(subject, synthesize, { engine = null } = {}) {
        const work = behind(pending.get(subject)).then(async () => {
            const t = now();
            const until = await pausedUntil(subject, t);
            if (until > t) return device(until);
            const all = Math.max(...await Promise.all([everybody(), ...(engine ? [everybody(engine)] : [])].map((who) => pausedUntil(who, t))));
            if (all > t) return device(all, false, CAP);
            try { return await synthesize(); } catch (err) {
                if (err.code !== SHARE && err.code !== CAP) throw err;
                const reset = resetAt(err, t);
                // A cap that names no provider, or that of all speech, is everybody's.
                const who = err.code === SHARE ? subject : everybody(err.cap && err.cap !== 'speech' ? engine : null);
                known.set(who, reset);
                if (known.size > 10000) known.delete(known.keys().next().value);
                try { await write(who, reset); } catch (e) {
                    warn(`[TTS] speech allowance not saved (${String(e.message || '').slice(0, 120)}): kept in memory`);
                }
                return device(reset, true, err.code);
            }
        });
        pending.set(subject, work);
        work.finally(() => { if (pending.get(subject) === work) pending.delete(subject); }).catch(() => {});
        return work;
    }
    return { run };
}
let shared;
function allowance() {
    if (!shared) {
        const db = require('../db/database');
        shared = createSpeechAllowance({
            read: async (subject) => (await db.get('SELECT retry_at FROM chat_speech_allowance WHERE subject = ?', [subject]))?.retry_at,
            write: (subject, until) => db.run('INSERT INTO chat_speech_allowance (subject, retry_at) VALUES (?, ?) ON CONFLICT (subject) DO UPDATE SET retry_at = excluded.retry_at', [subject, until]),
        });
    }
    return shared;
}
module.exports = { createSpeechAllowance, allowance, resetAt };
