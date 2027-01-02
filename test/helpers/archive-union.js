'use strict';

// Reference: archive.js's b34506e8 merge, with the time predicates originally built inside
// each branch. No local limits or new timestamp parser. Shared branch predicates are supplied
// by the real archive reader, so the comparison exercises the same public filters and shaping.
function legacyPageQuery(branches, { after, before, cursor, dir, limit }) {
    const cmp = dir === 'ASC' ? '>' : '<';
    const sqlParts = [], params = [];
    for (const b of branches) {
        const where = [...b.parts], bind = [...b.params];
        if (after === undefined || before === undefined) where.push('1 = 0');
        else {
            if (after) { where.push(`ov_ts(${b.tsExpr}) >= ov_ts(?)`); bind.push(after); }
            if (before) { where.push(`ov_ts(${b.tsExpr}) <= ov_ts(?)`); bind.push(before); }
        }
        if (cursor) {
            where.push(`(ov_ts(${b.tsExpr}) ${cmp} ov_ts(?) OR (ov_ts(${b.tsExpr}) = ov_ts(?) AND (${b.idExpr} ${cmp} ? OR (${b.idExpr} = ? AND ${b.srcLit} ${cmp} ?))))`);
            bind.push(cursor.t, cursor.t, cursor.n, cursor.n, cursor.s);
        }
        sqlParts.push(`${b.cols} FROM ${b.from} WHERE ${where.join(' AND ')}`);
        params.push(...bind);
    }
    params.push(limit + 1);
    return { sql: `SELECT * FROM (${sqlParts.join(' UNION ALL ')}) AS _u ORDER BY ov_ts(_u.ts) ${dir}, _u.numeric_id ${dir}, _u.source ${dir} LIMIT ?`, params };
}

// Reference: a line's context as archive.js read it before the neighbour index (one ov_ts sort over every public row
// on that side of the line).
function legacyNeighbourQuery(b, { ts, id, dir, n }) {
    const cmp = dir === 'ASC' ? '>' : '<';
    return { sql: `${b.cols} FROM ${b.from} WHERE ${b.parts.join(' AND ')} AND (ov_ts(${b.tsExpr}) ${cmp} ov_ts(?) OR (ov_ts(${b.tsExpr}) = ov_ts(?) AND ${b.idExpr} ${cmp} ?)) ORDER BY ov_ts(${b.tsExpr}) ${dir}, ${b.idExpr} ${dir} LIMIT ?`,
        params: [...b.params, ts, ts, id, n] };
}
const legacyReadNeighbours = (db, b, at) => { const q = legacyNeighbourQuery(b, at); return db.all(q.sql, q.params); };

// Local synthetic data only. All named accounts, rooms and streams are fabricated for this test.
async function seedArchive(db, count, { legacy = false } = {}) {
    for (let i = 1; i <= 5; i++) {
        await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (?, ?, ?, ?)', [10000+i, `fixture${i}`, `Fixture ${i}`, 'usr_' + 'ABCDE'[i - 1].repeat(26)]);
        await db.run('INSERT INTO ctx_streams (id, user_id, channel_id, archive_public) VALUES (?, ?, ?, 1), (?, ?, ?, 1)', [10000+i, 10000+i, 10000+i, 10005+i, 10000+i, 10000+i]);
        await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id) VALUES (?, ?, ?, 'community', 'public', ?)", [10000+i, `fixture-room-${i}`, `Fixture room ${i}`, 10000+i]);
    }
    const baseTs = "timestamp '2026-12-26 00:00:00' + (g / 7) * interval '1 minute'";
    const fixed = `to_char(${baseTs}, 'YYYY-MM-DD HH24:MI:SS')`;
    const iso = `to_char(${baseTs}, 'YYYY-MM-DD"T"HH24:MI:SS') || '.000000Z'`;
    const t = legacy ? `CASE WHEN g % 31 = 0 THEN 'not a time' WHEN g % 29 = 0 THEN '2026/12/26 00:05:00' WHEN g % 23 = 0 THEN '2026-12-26' WHEN g % 19 = 0 THEN '2026-12-26T00:05:00.000001Z' WHEN g % 17 = 0 THEN '2026-12-26T01:05:00+01:00' WHEN g % 13 = 0 THEN '2026-12-26t00:05:00z' WHEN g % 2 = 0 THEN ${iso} ELSE ${fixed} END` : fixed;
    const words = "CASE WHEN g % 7 = 0 THEN 'red violet' WHEN g % 3 = 0 THEN 'alpha beta' ELSE 'alpha green' END";
    // One stream/channel has 80% of the messages; several others have their own distinct streams.
    await db.run(`INSERT INTO chat_messages (id, stream_id, channel_user_id, user_id, subject_id, username, message, message_type, is_global, is_deleted, is_filtered, timestamp)
        SELECT 1000000+g, CASE WHEN g % 11 = 0 THEN NULL ELSE CASE WHEN g % 5 != 0 THEN 10001 + (g % 2) * 5 ELSE 10002 + (g % 4) + (g % 2) * 5 END END,
            CASE WHEN g % 11 = 0 THEN NULL ELSE CASE WHEN g % 5 != 0 THEN 10001 ELSE 10002 + g % 4 END END,
            u.id, u.subject_id, u.username, ${words}, 'chat', CASE WHEN g % 11 = 0 THEN 1 ELSE 0 END,
            CASE WHEN g % 37 = 0 THEN 1 ELSE 0 END, 0, ${t}
        FROM generate_series(1, ?) g JOIN ctx_users u ON u.id = 10001 + (g % 5)`, [count]);
    const smaller = Math.max(90, Math.floor(count / 100));
    await db.run(`INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted)
        SELECT 1000000+g, 10001 + g % 5, u.id, u.subject_id, ${words}, ${t}, 0 FROM generate_series(1, ?) g JOIN ctx_users u ON u.id = 10001 + g % 5`, [smaller]);
    await db.run(`INSERT INTO relay_log (id, platform, external_channel, username, username_key, message, sent_at)
        SELECT 1000000+g, CASE WHEN g % 2 = 0 THEN 'kick' ELSE 'youtube' END, 'fixture-channel-' || (g % 5), 'fixture-relay-' || (g % 3), 'fixture-relay-' || (g % 3), ${words}, ${t}
        FROM generate_series(1, ?) g`, [smaller]);
    await db.run('ANALYZE chat_messages');
    await db.run('ANALYZE room_messages');
    await db.run('ANALYZE relay_log');
}
module.exports = { legacyPageQuery, legacyNeighbourQuery, legacyReadNeighbours, seedArchive };
