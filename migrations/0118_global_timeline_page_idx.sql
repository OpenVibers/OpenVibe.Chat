-- phase: expand
-- no-transaction
-- Bound the candidate scan before resolving current source and reply eligibility.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chat_tl_global_page
    ON chat_timeline_events (ts, id)
    WHERE scope = 'global' AND subject_id = 0 AND message_id IS NOT NULL;
