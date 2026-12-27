-- phase: expand
-- no-transaction
-- Index both the chronological scan and the NULL-key legacy partition without rewriting messages.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chat_archive_order ON chat_messages (archive_sort_ts(timestamp), id);
