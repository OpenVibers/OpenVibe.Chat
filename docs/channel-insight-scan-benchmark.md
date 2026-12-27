# Channel summary discovery: synthetic before/after

Base `7034ce6d`, query `getChannelsNeedingInsight`. Migration 0149 adds an online partial `(channel_user_id, id)` index. The new query uses the existing channel prefix index to seek to the next occupied channel, not to read every message to discover channels. Within each channel it probes after the stored summary cursor (or the beginning of the requested time window for a new channel); the message eligibility filter is unchanged. A fresh summary needs the configured count, while a missing/stale summary needs one new message. The admission probe stops there. **Exact counts and the maximum eligible ID are then read only for qualifying channels**, because the previous ordering is descending exact new-message count and ascending channel ID. Returning capped counts would change that ordering and the watermark used by the summarizer.

## Reproduce (no service database)

```sh
OV_TEST_STORE=pglite node --import ./test/helpers/pg-preload.mjs scripts/channel-insight-benchmark.js
```

The script requires the isolated test preload, creates 300,000 synthetic messages in 100 channels (97 summary cursors), analyzes the same tables, runs `EXPLAIN (ANALYZE, BUFFERS)` on the old query with the original indexes, adds the new index, analyzes again, and runs the new query. It asserts exact ordered output, including the new-message counts and maximum IDs. It also asserts that the bounded probe walks the new index and this fixture's plan has no full message or timestamp bitmap scan. It prints both full execution plans. No real messages or live service are involved.

## Observed plan (PGlite, 300,000 rows, 2026-12-26)

Threshold 30, limit 10. Both returned the same 8 eligible channels in the same order, with exactly equal counts and max IDs. One observed run, not a production SLA:

| Plan | Execution | Planning | Shared buffer hits |
| --- | ---: | ---: | ---: |
| Before (old aggregate, original indexes) | 1510.330 ms | 1.827 ms | 7,077 |
| After (bounded cursor discovery, expand index) | 42.199 ms | 7.984 ms | 10,642 |

Actual EXPLAIN excerpts (filter text omitted for readability; full plan is printed by the script):

```text
Before:
  Limit (actual time=1509.956..1509.974 rows=8.00 loops=1)
    Buffers: shared hit=7077
    HashAggregate (actual time=1509.778..1509.920 rows=8.00 loops=1)
      Rows Removed by Filter: 92
      Nested Loop Left Join (actual time=0.280..1175.228 rows=275586.00 loops=1)
        Index Scan using idx_chat_page_live on chat_messages cm
          (actual time=0.084..421.400 rows=275586.00 loops=1)
          Rows Removed by Filter: 14737
Execution Time: 1510.330 ms

After:
  Limit (actual time=41.703..41.840 rows=8.00 loops=1)
    Buffers: shared hit=10642
    CTE channel_ids: Recursive Union (actual time=0.070..2.377 rows=100.00 loops=1)
      Index Scan using idx_chat_channel_user_ts (seek to next channel, 100 loops)
    CTE qualified: bounded probe (100 loops)
      Index Scan using idx_chat_channel_insight_new on chat_messages cm_2
        (actual time=0.008..0.016 rows=5.74 loops=100)
        Index Cond: (channel_user_id = ch.channel_id AND id > saved_cursor)
    Exact count, only 8 qualified channels:
      Bitmap Heap Scan on chat_messages cm
        (actual time=0.594..3.572 rows=1119.62 loops=8)
        Bitmap Index Scan on idx_chat_channel_insight_new
          (actual time=0.269..0.269 rows=1147.75 loops=8)
Execution Time: 42.199 ms
```

The before plan walked approximately 290,323 live rows and aggregated 275,586 eligible rows. The new plan examines about 574 qualifying probe rows plus the exact new rows of the 8 candidates (approximately 8,957 eligible new rows). Shared buffer hits increased on this interleaved-channel fixture because the indexed probes visit scattered heap pages; this is not a claim of fewer buffer touches. Execution was ~35.8× faster in this one synthetic run. Independent production statistics, autovacuum, and real PostgreSQL performance remain follow-up.
