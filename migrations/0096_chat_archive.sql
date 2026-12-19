-- phase: expand
-- The public chat archive (plan-public-chat-1218 piece 1): full-text search over the
-- two public message tables and the per-person opt-out list the archive layer checks
-- in SQL. Search uses the language-neutral 'simple' configuration (no stemming or
-- stopword surprises in any language). Functional indexes on the expression -- no
-- stored columns, so neither live table is rewritten and writes pay no extra
-- per-row vector maintenance beyond the index itself. archive_opt_outs is keyed by
-- the author's Network subject: one row hides every archived message of that person.
CREATE INDEX IF NOT EXISTS idx_chat_messages_archive_tsv ON chat_messages USING GIN (to_tsvector('simple', message));
CREATE INDEX IF NOT EXISTS idx_room_messages_archive_tsv ON room_messages USING GIN (to_tsvector('simple', message));
CREATE TABLE IF NOT EXISTS archive_opt_outs (
    subject_id text COLLATE "C" PRIMARY KEY,
    opted_out_at text COLLATE "C" DEFAULT ov_now()
);
