-- phase: expand
-- no-transaction
-- Archive search index over room_messages (functional, language-neutral 'simple'):
-- no stored column, so the live table is never rewritten. Built CONCURRENTLY in its
-- own no-transaction migration (one statement) so the build never blocks room writes.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_room_messages_archive_tsv ON room_messages USING GIN (to_tsvector('simple', message));
