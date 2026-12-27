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

module.exports = { archivePageQuery };
