-- phase: expand
-- The lines of outside platforms from OpenRestream (server/chat/openre-lines.js, off unless CHAT_OPENRE_LINES).
-- openre_streams: the Live slot an OpenRestream stream shows on, as its session events name it (external_refs
-- live:managed_stream), so a line finds its room. openre_lines: the chat line each platform line became, kept a day, so
-- the platform's deletions (one line, one writer's, all) reach it. No words are kept here. An old process never reads them.
CREATE TABLE IF NOT EXISTS openre_streams (
    stream_id         text COLLATE "C" PRIMARY KEY,   -- std_… (OpenRestream)
    managed_stream_id bigint NOT NULL,                -- Live's slot
    updated_at        bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS openre_lines (
    line_id      text COLLATE "C" PRIMARY KEY,        -- <platform>:<the platform's id>
    stream_id    bigint NOT NULL,                     -- Live's stream
    platform     text COLLATE "C" NOT NULL,
    writer_id    text COLLATE "C",
    writer_login text COLLATE "C",
    message_id   bigint NOT NULL,
    at           bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_openre_lines_stream ON openre_lines (stream_id, platform);
CREATE INDEX IF NOT EXISTS idx_openre_lines_at ON openre_lines (at);
