-- phase: expand
-- no-transaction
-- The room lines deleted whose words the AI summaries were never told to forget (server/ai/forget-words.js
-- catchUpDeleted), as 0169 for chat lines.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_room_messages_deleted_unforgotten ON room_messages (id)
    WHERE is_deleted = 1 AND ai_forgotten_at IS NULL AND message <> '';
