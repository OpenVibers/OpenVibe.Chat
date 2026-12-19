-- phase: expand
-- no-transaction
-- Archive search index over chat_messages (functional, language-neutral 'simple'):
-- no stored column, so the live table is never rewritten. Built CONCURRENTLY in its
-- own no-transaction migration (one statement) so the build never blocks chat writes.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chat_messages_archive_tsv ON chat_messages USING GIN (to_tsvector('simple', message));
