-- phase: expand
-- Public chat archive (plan-public-chat-1218 piece 1): every archive surface reads one module. Postgres full-text
-- indexes on the two public message stores, a keyset-friendly time index, and the per-person opt-out switch
-- (absence = shown; a subject_id row hides that person's messages in every archive query).
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS archive_tsv tsvector
    GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, COALESCE(message, ''))) STORED;
CREATE INDEX IF NOT EXISTS idx_chat_archive_tsv ON chat_messages USING GIN (archive_tsv);
CREATE INDEX IF NOT EXISTS idx_chat_archive_stream_ts_id ON chat_messages (stream_id, timestamp, id);

ALTER TABLE room_messages ADD COLUMN IF NOT EXISTS archive_tsv tsvector
    GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, COALESCE(message, ''))) STORED;
CREATE INDEX IF NOT EXISTS idx_room_archive_tsv ON room_messages USING GIN (archive_tsv);
CREATE INDEX IF NOT EXISTS idx_room_archive_room_created_id ON room_messages (room_id, created_at, id);

CREATE TABLE IF NOT EXISTS chat_archive_opt_outs (
    subject_id text COLLATE "C" PRIMARY KEY,
    created_at text COLLATE "C" DEFAULT ov_now()
);
