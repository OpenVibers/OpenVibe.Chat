'use strict';
// The old channel discovery query is the independent equivalence oracle. Every fixture is generated.
const { COPY_OF_LOG_LINE } = require('../../server/ai/forget-words');
const FILTER = `cm.is_deleted = 0 AND cm.message_type != 'system'
    AND cm.archive_removed_at IS NULL AND cm.ai_forgotten_at IS NULL
    AND (cm.user_id IS NOT NULL OR cm.source_platform IS NULL OR NOT EXISTS (SELECT 1 FROM relay_log l
        WHERE (l.ai_forgotten_at IS NOT NULL OR l.archive_removed_at IS NOT NULL) AND ${COPY_OF_LOG_LINE}))
    AND COALESCE(cm.source_platform,'') != 'ai'
    AND cm.auto_delete_at IS NULL`;   // a line set to delete itself is never read (server/db/database.js _CHAT_AI_WHERE)
function legacyQuery({ threshold = 30, staleCutoffIso, sinceTs, limit = 1 } = {}) {
    return { sql: `
        SELECT cm.channel_user_id AS channel_id, MAX(cm.id) AS max_id,
               CAST(SUM(CASE WHEN cm.id > COALESCE(s.last_message_id, 0) THEN 1 ELSE 0 END) AS BIGINT) AS new_msgs
        FROM chat_messages cm
        LEFT JOIN chat_ai_summaries s
          ON s.scope = 'channel' AND s.subject_id = cm.channel_user_id AND s."window" = 'rolling'
        WHERE cm.channel_user_id IS NOT NULL AND cm.is_global = 0 AND ${FILTER}
          AND cm.timestamp >= ?
        GROUP BY cm.channel_user_id, s.last_message_id, s.updated_at
        HAVING SUM(CASE WHEN cm.id > COALESCE(s.last_message_id, 0) THEN 1 ELSE 0 END) > 0
           AND ( SUM(CASE WHEN cm.id > COALESCE(s.last_message_id, 0) THEN 1 ELSE 0 END) >= ?
                 OR s.last_message_id IS NULL OR s.updated_at IS NULL OR s.updated_at < ? )
        ORDER BY new_msgs DESC, channel_id
        LIMIT ?`, params: [sinceTs, threshold, staleCutoffIso, Math.max(1, limit)] };
}
const WINDOW = '2026-12-25 00:00:00';
const STALE = '2026-12-26 00:00:00';
const RECENT = '2026-12-26 12:00:00';
const FRESH = '2026-12-26 12:00:00';
const OLD = '2026-12-20 00:00:00';
const shape = rows => rows.map(r => [Number(r.channel_id), Number(r.max_id), Number(r.new_msgs)]);

async function seedStates(db) {
    // 320 generated channel states: different history sizes, cursor positions, missing/stale summaries,
    // timestamp/ID order, and independently removed, forgotten, global, system, AI and expired rows.
    await db.query(`INSERT INTO chat_messages(id, channel_user_id, user_id, username, message, message_type,
          is_global, is_deleted, timestamp, archive_removed_at, ai_forgotten_at, source_platform, auto_delete_at)
        SELECT c*1000+i, c, 1, 'fixture', 'synthetic message', CASE WHEN (c+i)%17=0 THEN 'system' ELSE 'chat' END,
          CASE WHEN (c+i)%13=0 THEN 1 ELSE 0 END, CASE WHEN (c+i)%11=0 THEN 1 ELSE 0 END,
          CASE WHEN (c+i)%7=0 THEN '${OLD}' ELSE '${RECENT}' END,
          CASE WHEN (c+i)%19=0 THEN '${OLD}' ELSE NULL END,
          CASE WHEN (c+i)%23=0 THEN '${OLD}' ELSE NULL END,
          CASE WHEN (c+i)%29=0 THEN 'ai' ELSE NULL END,
          CASE WHEN (c+i)%31=0 THEN '2000-01-01 00:00:00' WHEN (c+i)%37=0 THEN '2099-01-01 00:00:00' ELSE NULL END
        FROM generate_series(1,320) c CROSS JOIN LATERAL generate_series(1,(c*17)%61) i`);
    await db.query(`INSERT INTO chat_ai_summaries(scope, subject_id, "window", last_message_id, updated_at)
        SELECT 'channel', c, 'rolling', CASE c%5 WHEN 0 THEN c*1000+(c*17)%61 WHEN 1 THEN c*1000+GREATEST(0,(c*17)%61-30)
          WHEN 2 THEN c*1000+GREATEST(0,(c*17)%61-1) WHEN 3 THEN NULL ELSE c*1000+(c*17)%61/2 END,
          CASE c%3 WHEN 0 THEN NULL WHEN 1 THEN '${OLD}' ELSE '${FRESH}' END
        FROM generate_series(1,320) c WHERE c%4<>0`);
    // Explicit threshold/visibility/ordering examples. No ctx projection needed in the old semantics.
    for (const [channel, count, cursor, updated] of [[9001,1,null,null],[9002,30,0,FRESH],[9003,29,0,FRESH],
        [9004,1,0,OLD],[9005,10,10,OLD],[9006,320,0,FRESH],[9007,30,0,FRESH],[9008,30,0,FRESH],[9009,2,0,FRESH]]) {
        await db.query(`INSERT INTO chat_messages(id,channel_user_id,user_id,message,message_type,is_global,is_deleted,timestamp)
            SELECT ${channel}*1000+i, ${channel}, 1, 'fixture', 'chat', 0, 0, '${RECENT}' FROM generate_series(1,${count}) i`);
        if (cursor !== null) await db.prepare(`INSERT INTO chat_ai_summaries(scope,subject_id,"window",last_message_id,updated_at)
            VALUES ('channel',?,'rolling',?,?)`).run(channel, channel*1000+cursor, updated);
    }
    // An older high id and a deleted high id cannot become the high-water mark or count.
    await db.query(`INSERT INTO chat_messages(id,channel_user_id,user_id,message,message_type,is_global,is_deleted,timestamp) VALUES
        (9009003,9009,1,'synthetic old','chat',0,0,'${OLD}'),(9009004,9009,1,'synthetic removed','chat',0,1,'${RECENT}')`);
    // A relayed copy of a removed/forgotten log line is rejected by the unchanged filter (no real text).
    await db.query(`INSERT INTO relay_log(platform,username_key,username,message,sent_at,ai_forgotten_at)
        VALUES ('youtube','fixture relay','fixture relay','synthetic relay copy','${RECENT}','${RECENT}')`);
    await db.query(`INSERT INTO chat_messages(id,channel_user_id,username,message,message_type,is_global,is_deleted,source_platform,timestamp)
        VALUES (9010001,9010,'fixture relay','synthetic relay copy','chat',0,0,'youtube','${RECENT}')`);
}

async function seedBenchmark(db, n = 300000) {
    // 100 busy channels, nearly all with high cursors; three lack a summary. All rows are synthetic.
    await db.query(`INSERT INTO chat_messages(id,channel_user_id,user_id,username,message,message_type,is_global,is_deleted,timestamp)
        SELECT i, (i-1)%100+1, 1, 'fixture', 'synthetic message', CASE WHEN i%41=0 THEN 'system' ELSE 'chat' END,
          CASE WHEN i%37=0 THEN 1 ELSE 0 END, CASE WHEN i%31=0 THEN 1 ELSE 0 END, '${RECENT}'
        FROM generate_series(1,${n}) i`);
    await db.query(`INSERT INTO chat_ai_summaries(scope,subject_id,"window",last_message_id,updated_at)
        SELECT 'channel', c, 'rolling', ${n}-100+c-100*(CASE WHEN c<=5 THEN 150 ELSE 5 END), '${FRESH}'
        FROM generate_series(1,97) c`);
}
module.exports = { legacyQuery, WINDOW, STALE, RECENT, OLD, FRESH, shape, seedStates, seedBenchmark };
