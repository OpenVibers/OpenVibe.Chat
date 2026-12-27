-- phase: expand
-- no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_room_archive_order ON room_messages (archive_sort_ts(created_at), id);
