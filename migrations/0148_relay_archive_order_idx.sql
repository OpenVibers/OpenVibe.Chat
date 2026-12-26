-- phase: expand
-- no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_relay_archive_order ON relay_log (archive_sort_ts(sent_at), id);
