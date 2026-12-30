-- phase: expand
-- no-transaction
-- A Global line's page (/logs/m/:ref, GET /api/archive/messages/:id) walks Global's lines in time order outward from the
-- line (server/archive/page-query.js readArchiveNeighbours). CONCURRENTLY: reads and writes go on while it builds (it holds
-- SHARE UPDATE EXCLUSIVE, which only stops other schema changes and VACUUM on chat_messages); it reads the table twice.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chat_archive_global_order ON chat_messages (archive_sort_ts(timestamp), id) WHERE is_global = 1;
