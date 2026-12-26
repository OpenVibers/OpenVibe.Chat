-- phase: expand
-- no-transaction
-- Find direct replies regardless of intervening traffic, without scanning the feed.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chat_messages_reply_to ON chat_messages(reply_to_id)
    WHERE reply_to_id IS NOT NULL;
