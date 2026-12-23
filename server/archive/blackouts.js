'use strict';
/**
 * Words the public log covers with a black bar.
 *
 * People post other people's real names, addresses and numbers. Taking the whole line away hides what was done; leaving it
 * up does it again. So the line stays and the words are covered, everywhere the archive answers: the pages, their titles
 * and structured data, the JSON API and the search, which must not find a line by a word it covers.
 *
 * The list itself is private (/logs/blackouts, administrators only) and lives in the database, never in this code.
 * Matching ignores upper and lower case, treats any run of spaces as one and a curly apostrophe as a straight one, and works
 * inside a longer word too (a name in a web address). server/archive/archive.js reads it once per question, inside
 * the same snapshot as the lines, so a word added now is covered in the next answer. A list that cannot be read is an error:
 * the archive then answers nothing rather than uncovered lines.
 */
const BAR = '██████';
const MIN = 3, MAX = 200, MOST = 200;

const clean = (v) => String(v == null ? '' : v).replace(/\u0000/g, '').normalize('NFC').replace(/\s+/g, ' ').trim();
/** One entry as a pattern both JavaScript and PostgreSQL read the same way. */
const patternOf = (words) => clean(words).split(' ')
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/['’‘]/g, "['’‘]")).join('\\s+');

function createBlackouts({ database = require('../db/database') } = {}) {
    async function list() {
        const rows = await database.all('SELECT id, words, note, created_by, created_at FROM archive_blackouts ORDER BY id DESC LIMIT ?', [MOST]);
        return rows.map((r) => ({ ...r, id: Number(r.id) }));
    }
    /** { source, cover(text) }: the pattern for SQL (null when nothing is covered) and the function for a text. */
    async function load() {
        const words = (await list()).map((r) => r.words).sort((a, b) => b.length - a.length);   // a longer entry before a part of it
        if (!words.length) return { source: null, cover: (text) => text };
        const source = `(${words.map(patternOf).join('|')})`, re = new RegExp(source, 'giu');
        return { source, cover: (text) => (typeof text === 'string' ? text.normalize('NFC').replace(re, BAR) : text) };
    }
    async function add({ words, note = null, by = null } = {}) {
        const text = clean(words);
        if (text.length < MIN || text.length > MAX) return { ok: false, error: 'words' };
        if (Number((await database.get('SELECT COUNT(*) AS n FROM archive_blackouts')).n) >= MOST) return { ok: false, error: 'full' };
        await database.run('INSERT INTO archive_blackouts (words, note, created_by) VALUES (?, ?, ?) ON CONFLICT (lower(words)) DO NOTHING',
            [text, clean(note).slice(0, 300) || null, clean(by).slice(0, 120) || null]);
        return { ok: true };
    }
    async function remove(id) {
        const n = Number(id);
        if (!Number.isSafeInteger(n) || n < 1) return { ok: false };
        await database.run('DELETE FROM archive_blackouts WHERE id = ?', [n]);
        return { ok: true };
    }
    return { list, load, add, remove };
}

module.exports = { createBlackouts, patternOf, BAR, MIN, MAX };
