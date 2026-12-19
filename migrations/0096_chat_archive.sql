-- phase: expand
-- The public chat archive (plan-public-chat-1218 piece 1): full-text search over the
-- two public message tables and the per-person opt-out list the archive layer checks
-- in SQL. Search uses the language-neutral 'simple' configuration (no stemming or
-- stopword surprises in any language); the generated column keeps the index correct
-- on every write, including deletes' replacements. archive_opt_outs is keyed by the
-- author's Network subject: one row hides every archived message of that person.
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS archive_tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', message)) STORED;
CREATE INDEX IF NOT EXISTS idx_chat_messages_archive_tsv ON chat_messages USING GIN (archive_tsv);
ALTER TABLE room_messages ADD COLUMN IF NOT EXISTS archive_tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', message)) STORED;
CREATE INDEX IF NOT EXISTS idx_room_messages_archive_tsv ON room_messages USING GIN (archive_tsv);
CREATE TABLE IF NOT EXISTS archive_opt_outs (
    subject_id text COLLATE "C" PRIMARY KEY,
    opted_out_at text COLLATE "C" DEFAULT ov_now()
);
