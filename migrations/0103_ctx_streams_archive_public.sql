-- phase: expand
-- Live-confirmed public streams for the public chat archive (plan-public-chat-1218 piece 2): Live's
-- chat-context stream projection marks each public stream with archive_public = 1; Chat stores that
-- confirmation on the cached stream row. Stream-channel chat is archived only for streams with
-- archive_public = 1; unconfirmed or missing streams stay out (default 0).
ALTER TABLE ctx_streams ADD COLUMN IF NOT EXISTS archive_public integer NOT NULL DEFAULT 0;
