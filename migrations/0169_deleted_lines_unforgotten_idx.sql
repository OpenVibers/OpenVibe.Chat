-- phase: expand
-- no-transaction
-- The chat lines deleted for good whose words the AI summaries were never told to forget (server/ai/forget-words.js
-- catchUpDeleted): the lines a release before this one deleted. Every delete since forgets in its own transaction, so the
-- index holds next to nothing once the boot catch-up has run. CONCURRENTLY: reads and writes go on while it builds.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chat_messages_deleted_unforgotten ON chat_messages (id)
    WHERE is_deleted = 1 AND deleted_at IS NOT NULL AND ai_forgotten_at IS NULL AND message <> '';
