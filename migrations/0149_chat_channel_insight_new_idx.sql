-- phase: expand
-- no-transaction
-- Channel-summary discovery skips whole channel histories by channel id and seeks after the saved
-- message id within each channel. Global/deleted rows never participate in that discovery.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chat_channel_insight_new ON chat_messages (channel_user_id, id)
    WHERE channel_user_id IS NOT NULL AND is_global = 0 AND is_deleted = 0;
