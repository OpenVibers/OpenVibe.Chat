# A line's context in milliseconds

A line's page, `/logs/m/:ref` (crawlable, linked from every line of every day page), and `GET /api/v1/archive/messages/:id`
(default context 10) show the 10 public lines before and after one line (`archive.message`, `messageSnapshot`). For a chat
line that was two statements of the form `SELECT 'c' || cm.id AS ref, cm.id AS numeric_id, 'chat' AS source, cm.timestamp AS
ts, …`, one per side, each run once per page. On production they took 1,582 and 1,472 ms, ran 36,880 times each between
11-18 and 12-28 and returned 9 rows: an eighth of the server's database time. `/logs/mine` asks with context 0 and never ran them.

Why: the planner reads the public rules (`CHAT_PUBLIC`) as matching almost nothing, because an equality on an expression
counts as rare, so it read every public row on that side of the line and sorted them by `ov_ts`, which no index can order.

Now (`readArchiveNeighbours` in `server/archive/page-query.js`):

- the time index is walked outward from the line in windows of 64, 256, 1024 and 4096 rows. A window carries only plain
  column tests that every public line of that place passes: Global, or the confirmed streams of that channel, not deleted,
  held or removed. Each row in a window is checked against the full public rules by key. The walk stops at n public lines or
  at the end of the index. Past the last window, the one full read runs as before.
- rows whose stored time is not an absolute one (`archive_sort_ts` NULL) keep the old `ov_ts` read; the two are merged in
  the listing's order, so the same lines come back in the same order, ties by id.
- for a minute the ids around a line are remembered (at most 5,000 questions). The same question in that minute reads those
  ids again by key under every public rule. A line deleted, held, removed or opted out since is not shown, and the full read
  runs again. Its text is read fresh. A line that arrived in that minute shows on the next full read.
- `migrations/0158` adds `idx_chat_archive_global_order` (Global only). `CREATE INDEX CONCURRENTLY` (the SDK's
  `-- no-transaction` migration) holds SHARE UPDATE EXCLUSIVE: reads and writes go on. Only schema changes and VACUUM on
  `chat_messages` wait. It reads the table twice, so its time grows with the table: 0.75–1 s for 300,000 rows here.
  Channel lines need no new index: the existing `idx_chat_stream_id` and `idx_chat_archive_order` answer their windows.

Reproduce (synthetic PGlite, no service database):

```sh
OV_TEST_STORE=pglite node --import ./test/helpers/pg-preload.mjs scripts/archive-context-benchmark.js
WITHOUT_NEW_INDEXES=1 OV_TEST_STORE=pglite node --import ./test/helpers/pg-preload.mjs scripts/archive-context-benchmark.js
```

`test/archive-context-fast.test.js` compares old and new answers for lines of Global and of channels on mixed data. The
data has held lines, a held line let through, deleted, removed and filtered lines, a person who left the log, an unlisted
stream, a stream on an unlisted slot, an unconfirmed stream, hidden relayed names and old time formats. It also checks the
minute memo.
