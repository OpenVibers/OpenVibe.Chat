'use strict';

/** All branch predicates remain below their LIMIT. A row outside the first page in its own
 * ordered partition cannot be in the first page of their union, in either direction.
 *
 * ov_ts accepts legacy/relative text, and is STABLE, not IMMUTABLE. The indexable key only
 * recognizes absolute numeric timestamps; NULL keys are a separate, exact ov_ts partition.
 * This preserves mixed formats, invalid/null timestamps, fractional precision, and IDs tied
 * across sources. The final merge uses the original order and one look-ahead row for the cursor.
 */
function archivePageQuery(branches, { after, before, cursor, dir, limit }) {
    const cmp = dir === 'ASC' ? '>' : '<';
    const parts = [], params = [];
    for (const b of branches) {
        for (const indexed of [true, false]) {
            const key = `archive_sort_ts(${b.tsExpr})`;
            const ts = indexed ? key : `ov_ts(${b.tsExpr})`;
            const where = [...b.parts, `${key} IS ${indexed ? 'NOT ' : ''}NULL`];
            const bind = [...b.params];
            if (after === undefined || before === undefined) where.push('1 = 0');
            else {
                if (after) { where.push(`${ts} >= ov_ts(?)`); bind.push(after); }
                if (before) { where.push(`${ts} <= ov_ts(?)`); bind.push(before); }
            }
            if (cursor) {
                // The inclusive timestamp bound is entailed by the exact cursor below, and lets
                // the ordered index start at the cursor instead of scanning earlier pages.
                where.push(`${ts} ${cmp}= ov_ts(?)`); bind.push(cursor.t);
                where.push(`(${ts} ${cmp} ov_ts(?) OR (${ts} = ov_ts(?) AND (${b.idExpr} ${cmp} ? OR (${b.idExpr} = ? AND ${b.srcLit} ${cmp} ?))))`);
                bind.push(cursor.t, cursor.t, cursor.n, cursor.n, cursor.s);
            }
            parts.push(`(${b.cols} FROM ${b.from} WHERE ${where.join(' AND ')} ORDER BY ${ts} ${dir}, ${b.idExpr} ${dir} LIMIT ?)`);
            params.push(...bind, limit + 1);
        }
    }
    params.push(limit + 1);
    return { sql: `SELECT * FROM (${parts.join(' UNION ALL ')}) AS _u ORDER BY ov_ts(_u.ts) ${dir}, _u.numeric_id ${dir}, _u.source ${dir} LIMIT ?`, params };
}

/** The UTC days on which one branch has rows that pass all of its rules, as a skip scan down its time index: each step is one
 * ORDER BY key LIMIT 1 probe from the edge of the day before (or after), which stops at the first public row, so the read
 * costs about one index probe per day with lines instead of a read of every line. `from` is a UTC day: 'desc' answers the days
 * before it, 'asc' that day and the ones after, never `until` or later. Rows whose time is not an absolute one (archive_sort_ts
 * NULL, a small indexed set) are read apart by ov_ts, as archivePageQuery reads them. Two statements; the caller merges them. */
function archiveDaysQuery(branch, { from, until = null, dir = 'desc', limit }) {
    const key = `archive_sort_ts(${branch.tsExpr})`, old = `ov_ts(${branch.tsExpr})`;
    const desc = dir !== 'asc';
    const start = `${from} 00:00:00`, stop = until ? `${until} 00:00:00` : null;
    const rules = branch.parts.join(' AND ');
    const step = (edge) => `(SELECT ${key} FROM ${branch.from} WHERE ${rules} AND ${key} IS NOT NULL AND ${key} ${desc ? '<' : '>='} ${edge}`
        + `${stop ? ` AND ${key} < ?::timestamp` : ''} ORDER BY ${key} ${desc ? 'DESC' : 'ASC'}, ${branch.idExpr} ${desc ? 'DESC' : 'ASC'} LIMIT 1)`;
    const bind = () => [...branch.params, ...(stop ? [stop] : [])];
    const walk = {
        sql: `WITH RECURSIVE walk(k) AS (SELECT ${step('?::timestamp')}
            UNION ALL SELECT ${step(desc ? "date_trunc('day', walk.k)" : "date_trunc('day', walk.k) + interval '1 day'")} FROM walk WHERE walk.k IS NOT NULL)
            SELECT to_char(k, 'YYYY-MM-DD') AS day FROM walk WHERE k IS NOT NULL LIMIT ?`,
        params: [...branch.params, start, ...(stop ? [stop] : []), ...bind(), limit],
    };
    const odd = {
        sql: `SELECT DISTINCT to_char(${old}, 'YYYY-MM-DD') AS day FROM ${branch.from} WHERE ${rules} AND ${key} IS NULL AND ${old} ${desc ? '<' : '>='} ?::timestamp`
            + `${stop ? ` AND ${old} < ?::timestamp` : ''}`,
        params: [...branch.params, start, ...(stop ? [stop] : [])],
    };
    return [walk, odd];
}

// The windows of candidates for a line's context: 64, 256, 1024, 4096 rows, then the one full read (a line beside a long run
// of lines that are not public, such as old lines of accounts without a Network subject, costs what it cost before).
const WINDOWS = [64, 256, 1024, 4096];

/** The n lines on one side of one line (its page's context), in the listing's order: the same rows as one ov_ts sort over
 * every public row on that side, without that sort. The planner reads the public rules as matching almost nothing (an
 * equality on an expression counts as rare), so given them whole it sorts every row on that side of the line (1.5 s on
 * production). Here the time index is walked from the line outward in windows that carry only plain column tests
 * (`branch.window`, which every public row of that place passes: a superset), each window's rows are checked against the
 * full rules by key, and the walk stops at n public rows, at the end of the index, or after the last window. Rows whose time
 * is not an absolute one (archive_sort_ts NULL) keep the old ov_ts read, a small indexed set; both are merged in the listing's
 * order. */
async function readArchiveNeighbours(db, branch, { ts, id, dir, n }, { windows = WINDOWS } = {}) {
    const cmp = dir === 'ASC' ? '>' : '<';
    const key = `archive_sort_ts(${branch.tsExpr})`, old = `ov_ts(${branch.tsExpr})`, id_ = branch.idExpr;
    const rules = branch.parts.join(' AND ');
    const windowSql = `SELECT w.id, w.ts, EXISTS (SELECT 1 FROM ${branch.from} WHERE ${id_} = w.id AND ${rules}) AS ok FROM (
        SELECT ${id_} AS id, ${branch.tsExpr} AS ts, ${key} AS k FROM ${branch.table} WHERE ${branch.window.sql} AND ${key} IS NOT NULL
           AND ${key} ${cmp}= ov_ts(?) AND (${key} ${cmp} ov_ts(?) OR (${key} = ov_ts(?) AND ${id_} ${cmp} ?))
         ORDER BY ${key} ${dir}, ${id_} ${dir} LIMIT ?) w ORDER BY w.k ${dir}, w.id ${dir}`;
    const found = [];
    let from = { ts, id };
    for (let i = 0; ; i++) {
        if (i === windows.length) {
            return db.all(`${branch.cols} FROM ${branch.from} WHERE ${rules} AND (${old} ${cmp} ov_ts(?) OR (${old} = ov_ts(?) AND ${id_} ${cmp} ?))
                ORDER BY ${old} ${dir}, ${id_} ${dir} LIMIT ?`, [...branch.params, ts, ts, id, n]);
        }
        const rows = await db.all(windowSql, [...branch.params, ...branch.window.params, from.ts, from.ts, from.ts, from.id, windows[i]]);
        for (const r of rows) if (r.ok && found.length < n) found.push(Number(r.id));
        if (found.length >= n || rows.length < windows[i]) break;
        const last = rows[rows.length - 1];
        from = { ts: last.ts, id: Number(last.id) };
    }
    return db.all(`SELECT * FROM ((${branch.cols} FROM ${branch.from} WHERE ${rules} AND ${id_} = ANY(?::bigint[]))
        UNION ALL (${branch.cols} FROM ${branch.from} WHERE ${rules} AND ${key} IS NULL AND (${old} ${cmp} ov_ts(?) OR (${old} = ov_ts(?) AND ${id_} ${cmp} ?))
            ORDER BY ${old} ${dir}, ${id_} ${dir} LIMIT ?)) AS _u ORDER BY ov_ts(_u.ts) ${dir}, _u.numeric_id ${dir} LIMIT ?`,
    [...branch.params, found, ...branch.params, ts, ts, id, n, n]);
}

module.exports = { archivePageQuery, archiveDaysQuery, readArchiveNeighbours };
