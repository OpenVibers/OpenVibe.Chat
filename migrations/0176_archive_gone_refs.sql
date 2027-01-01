-- phase: expand
-- The addresses of lines that left the log with a platform whose support was removed (server/db/frozen-rs.js records each
-- moved line's ref, c<id> or l<id>, in the batch that moves it): /logs/m/<ref> answers 410 "This part of the log is gone"
-- instead of not found. Only the ref is kept: nothing the line said, who said it, where or when. An old process never
-- reads it.
CREATE TABLE IF NOT EXISTS archive_gone_refs (
    ref text COLLATE "C" PRIMARY KEY
);
