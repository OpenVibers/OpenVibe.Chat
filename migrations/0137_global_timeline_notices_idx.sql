-- phase: expand
-- no-transaction
-- Further visibility and typed card checks use the current source row.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chat_messages_global_vod_notices ON chat_messages(id)
    WHERE is_global = 1 AND message_type = 'system' AND metadata LIKE '%vod_link%';
