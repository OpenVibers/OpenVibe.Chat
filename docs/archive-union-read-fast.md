# Bounded archive message merge (Chat #1160)

The shared archive listing is used by the public archive messages/search API, log day and search pages, person pages and the person's own archive view. Their visibility/selection predicates and response shapes are unchanged. The source listing alone does not establish which caller repeated the production read within seconds; no cache has been added.

The previous merge sorted every eligible row across the chat, room and relay sources. A timestamp text index alone cannot answer this order: `ov_ts` also reads offsets, microseconds, legacy and relative timestamps. `archive_sort_ts` indexes only unambiguous numeric absolute timestamps, with the same normalized value as `ov_ts`. Rows without that key retain the exact old parser and ordering in a separate partition. Each partition applies the existing filters and the original cursor before its local `limit + 1`; the final merge preserves `(timestamp, numeric id, source)`, including ties and null ordering. The three expand indexes are concurrent, without a table rewrite.

Reproduce on the migrated, synthetic PGlite instance (no running service or production database):

```sh
npm ci
npm test -- --strict archive-union-read-fast
OV_TEST_STORE=pglite node --import ./test/helpers/pg-preload.mjs scripts/archive-union-benchmark.js
```

The deterministic regression uses 260 randomized listing/search filter sets, mixed timestamp formats, equal timestamp/id pairs across sources and follow-on cursors. The reference is the old unbounded query built over the same selection predicates and response shaper. The benchmark prints full `EXPLAIN (ANALYZE, BUFFERS)` output, checks exact page and cursor equality, and seeds 300,000 chat messages (80% in one channel, several other channels and multiple confirmed streams), 3,000 room messages and 3,000 relay rows. No actual user data.

## Measured plans, PGlite synthetic fixture

| Query (50 rows plus look-ahead) | Old execution | New execution | Rows into final sort (old → new) | Buffer hits (old → new) |
|---|---:|---:|---:|---:|
| Combined, descending | 5,438.362 ms | 8.636 ms | 297,892 → 153 | 11,423 (+497 reads) → 620 |
| Channel day, descending | 4,505.888 ms | 3.153 ms | 7,131 → 51 | 54,319 → 623 |

Plan excerpts (actual rows, not estimates):

* Combined old: `Limit 51 → Sort(top-N) → Result/Append 297892 → Hash Anti Join 291892 chat rows`.
* Combined new: `Limit 51 → Sort(top-N) → Result/Append 153 → per-partition Limit 51 → Index Scan Backward idx_chat_archive_order / idx_room_archive_order / idx_relay_archive_order`, with the indexed NULL-key scans returning zero in this canonical seeded benchmark.
* Channel day old: `Limit 51 → Sort(top-N) → Nested Loop Anti Join 7131`.
* Channel day new: `Limit 51 → Sort → Append 51 → Limit 51 → Index Scan Backward idx_chat_archive_order`; NULL-key index scan returned zero.

Observed execution times are local embedded PostgreSQL/WASM numbers, not production timings or a guarantee for all query shapes. Real deployment index build time, workspace resource cost, and production EXPLAIN remain follow-ups. The new index cannot accelerate an arbitrary noncanonical legacy timestamp as though it were an absolute timestamp; the fallback deliberately preserves that older behavior.
