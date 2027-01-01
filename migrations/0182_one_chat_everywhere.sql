-- phase: expand
-- One chat everywhere (server/chat/one-chat-out.js, off unless CHAT_OPENRE_OUT and CHAT_OPENRE_LINES). An old process
-- never reads these tables.
-- one_chat_settings: a streamer who switched it on for their streams, and whether anons' lines go out too. No row: off.
CREATE TABLE IF NOT EXISTS one_chat_settings (
    channel_user_id bigint PRIMARY KEY,                -- the streamer (ctx_streams.user_id)
    enabled         boolean NOT NULL DEFAULT false,
    anons           boolean NOT NULL DEFAULT true,
    updated_at      text COLLATE "C" NOT NULL DEFAULT ov_now()
);
-- one_chat_keep_home: a person who chose "Keep mine on OpenVibe": their lines never go out.
CREATE TABLE IF NOT EXISTS one_chat_keep_home (
    user_id bigint PRIMARY KEY,
    since   text COLLATE "C" NOT NULL DEFAULT ov_now()
);
-- one_chat_out: a line handed to OpenRestream (kept a day, no words), so its deletion here is taken back there.
CREATE TABLE IF NOT EXISTS one_chat_out (
    message_id bigint PRIMARY KEY,                     -- chat_messages.id, sent as 'openvibe:<id>'
    at         bigint NOT NULL,
    deleted_at bigint,                                 -- deleted here (db _announceDeleted)
    told_at    bigint                                  -- OpenRestream took the deletion
);
CREATE INDEX IF NOT EXISTS idx_one_chat_out_owed ON one_chat_out (deleted_at) WHERE deleted_at IS NOT NULL AND told_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_one_chat_out_at ON one_chat_out (at);
-- The OpenRestream stream a Live slot shows on (the line out needs it).
CREATE INDEX IF NOT EXISTS idx_openre_streams_slot ON openre_streams (managed_stream_id, updated_at);
-- openre_log_lines: the public log row each platform line became (a hidden name's too), kept a day, so the platform's
-- deletions take it out of the log as well. No words.
CREATE TABLE IF NOT EXISTS openre_log_lines (
    line_id      text COLLATE "C" PRIMARY KEY,         -- <platform>:<the platform's id>
    stream_id    bigint NOT NULL,
    platform     text COLLATE "C" NOT NULL,
    writer_id    text COLLATE "C",
    writer_login text COLLATE "C",
    log_id       bigint NOT NULL,                      -- relay_log.id
    at           bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_openre_log_lines_stream ON openre_log_lines (stream_id, platform);
CREATE INDEX IF NOT EXISTS idx_openre_log_lines_at ON openre_log_lines (at);
