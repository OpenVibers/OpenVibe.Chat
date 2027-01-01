'use strict';
/**
 * The platforms Live relays chat from, for the server: the one list (public/web/relay-platforms.js, which the browser reads
 * too), with the SQL that folds a platform word the same way and the platforms the public log has a line of.
 *
 * A platform whose support was removed (server/db/frozen-rs.js) is no platform here, not even a new one: its lines left
 * every table, and one an older Live still sends is dropped at the ingress.
 */
const list = require('../../public/web/relay-platforms');
// Read when asked, not at load: frozen-rs reaches the AI's modules, and they read this one.
const frozen = () => require('../db/frozen-rs');
const gone = (v) => frozen().gone(v);

const canon = (v, opt) => (gone(v) ? '' : list.canon(v, opt));
const get = (v) => (gone(v) ? null : list.get(v));
const nameOf = (v) => { const e = get(v); return e ? e.name : String(v || ''); };
const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;

/**
 * SQL for canon() of an expression that is already folded (trimmed, lower case): a listed spelling is its id; with
 * `unknown`, a well-formed id that is not listed yet is itself; anything else is NULL.
 *
 * The archive's line rules nest this a dozen times over a long fold, and each read of the public log and each tick of its
 * stream parses and plans all of it again: so the expression is named once (twice with `unknown`) and the list is two
 * constant arrays, the spelling's place in one giving its id in the other, not a WHEN for every spelling. A word that is
 * never a platform maps to '' (NULL in the end); NEW_ID is anchored and has no group, so substring() is the whole word
 * exactly when it matches, else NULL.
 */
const arr = (xs) => `${lit(`{${xs.map((x) => `"${String(x).replace(/[\\"]/g, '\\$&')}"`).join(',')}}`)}::text[]`;
function sqlCanon(folded, { unknown = false } = {}) {
    const pairs = list.LIST.flatMap((e) => [e.id, ...e.aliases].map((w) => [w, e.id]));
    if (unknown) pairs.push(...[...list.NEVER, ...frozen().NAMES].map((n) => [n, '']));
    const found = `(${arr(pairs.map((p) => p[1]))})[array_position(${arr(pairs.map((p) => p[0]))}, ${folded})]`;
    return unknown ? `NULLIF(COALESCE(${found}, substring(${folded} FROM ${lit(list.NEW_ID.source)})), '')` : found;
}

/** SQL: a platform word (already folded) as its one id when it is another listed spelling ('yt' → 'youtube'), else itself. */
const sqlSpelled = (expr) => `CASE ${expr} ${list.LIST.flatMap((e) => e.aliases.map((a) => `WHEN ${lit(a)} THEN ${lit(e.id)}`)).join(' ')} ELSE ${expr} END`;
/** SQL: every spelling of the platform an id names, as a text array (the id first). */
const sqlSpellings = (expr) => `CASE ${expr} ${list.LIST.filter((e) => e.aliases.length).map((e) => `WHEN ${lit(e.id)} THEN ARRAY[${[e.id, ...e.aliases].map(lit).join(', ')}]`).join(' ')} ELSE ARRAY[${expr}::text] END`;

// The platforms the public log has a line of, newest list at most a minute old: a platform is offered in a filter only
// once it has one. One index probe per platform (relay_log's (platform, …) indexes), never a scan of the log.
const SEEN_MS = 60_000;
let seenAt = 0, seenIds = null;
async function seen(db, now = Date.now()) {
    if (seenIds && now - seenAt < SEEN_MS) return seenIds;
    const rows = await db.all(`WITH RECURSIVE p(platform) AS (
            (SELECT platform FROM relay_log ORDER BY platform LIMIT 1)
            UNION ALL
            SELECT (SELECT l.platform FROM relay_log l WHERE l.platform > p.platform ORDER BY l.platform LIMIT 1) FROM p WHERE p.platform IS NOT NULL)
        SELECT platform FROM p WHERE platform IS NOT NULL`).catch(() => null);
    if (!rows) return seenIds || [];
    const have = new Set(rows.map((r) => canon(r.platform, { unknown: true })).filter(Boolean));
    // Listed ones in the list's order, then any a newer Live sent, by name.
    seenIds = [...list.LIST.map((e) => e.id).filter((id) => have.delete(id)), ...[...have].sort()];
    seenAt = now;
    return seenIds;
}
seen.reset = () => { seenAt = 0; seenIds = null; };

module.exports = { LIST: list.LIST, canon, get, nameOf, spellings: list.spellings, nameKey: list.nameKey, tagOf: list.tagOf, fold: list.fold, sqlCanon, sqlSpelled, sqlSpellings, seen };
