'use strict';
const DAY = 86400000;
const device = (until, notice = false) => ({ audio: null, mimeType: null, engine: 'browser', fallback: true,
    code: 'ai.allowance_spent', retryAt: new Date(until).toISOString(), notice });
function createSpeechAllowance({ read, write, now = Date.now }) {
    const pending = new Map();
    function run(subject, synthesize) {
        const work = (pending.get(subject) || Promise.resolve()).catch(() => {}).then(async () => {
            const t = now();
            const until = Number(await read(subject));
            if (until > t) return device(until);
            try { return await synthesize(); } catch (err) {
                if (err.code !== 'ai.allowance_spent') throw err;
                const reset = Math.floor(t / DAY) * DAY + DAY;
                await write(subject, reset);
                return device(reset, true);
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
module.exports = { createSpeechAllowance, allowance };
