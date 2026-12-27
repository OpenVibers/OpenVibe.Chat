-- phase: expand
-- no-transaction
-- The held lines by themselves, newest first: a reader's own and a moderator's list read nothing else.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chat_messages_held ON chat_messages (id) WHERE held IS NOT NULL;
