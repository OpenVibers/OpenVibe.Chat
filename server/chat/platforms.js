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
// OpenRestream's catalogue, the one list of every OpenVibe site (openvibe-sdk/platforms): it names a platform that is not
// listed here yet, and spells some by its own id ('zap-stream', 'vk-video-live', 'nimo-tv').
const catalogue = () => require('openvibe-sdk/platforms');
/** A platform's entry; one not listed here takes its name and colour from the catalogue when it has one. */
function get(v) {
    if (gone(v)) return null;
    const e = list.get(v);
    const c = e && e.unlisted ? catalogue().get(e.id) : null;
    return c ? { ...e, name: c.name, colour: c.colour || '' } : e;
}
/**
 * The id Chat stores for a platform word of the catalogue (OpenRestream's lines): a listed spelling; else the catalogue's
 * place, by its id, name or other spellings, when one of them is listed ('zap-stream' → 'nostr'); else the word as a new
 * id, with what an id here cannot hold left out ('vaughn-live' → 'vaughnlive'). '' for a word that is never a platform.
 */
function fromCatalogue(v) {
    if (gone(v)) return '';
    const c = canon(v) ? null : catalogue().get(String(v == null ? '' : v).trim());
    for (const w of c ? [c.id, c.name, ...c.aka] : [v]) { const id = canon(w); if (id) return id; }
    const word = c ? c.id : v;
    return canon(word, { unknown: true }) || canon(list.fold(word).replace(/[^a-z0-9]/g, ''), { unknown: true });
}
/**
 * The catalogue's places this list does not hold yet, by the id Chat keeps for their lines (fromCatalogue): { id: { name,
 * colour? } }. The browser's list (public/web/relay-platforms.js) cannot read the catalogue, so each chat page hands it
 * these (server/web/layout.js), and a line of Vaughn Live wears "From Vaughn Live" there as it does here. Read again only
 * when the catalogue is a newer one.
 */
let handed = null;
function unlistedNames() {
    const all = catalogue().all();
    if (handed && handed.all === all) return handed.out;
    const out = {};
    for (const c of all) {
        const id = fromCatalogue(c.id), e = id ? list.get(id) : null;
        if (e && e.unlisted && !out[id]) out[id] = { name: c.name, ...(c.colour ? { colour: c.colour } : {}) };
    }
    handed = { all, out };
    return out;
}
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

module.exports = { LIST: list.LIST, canon, get, fromCatalogue, unlistedNames, nameOf, spellings: list.spellings, nameKey: list.nameKey, tagOf: list.tagOf, fold: list.fold, sqlCanon, sqlSpelled, sqlSpellings, seen };
