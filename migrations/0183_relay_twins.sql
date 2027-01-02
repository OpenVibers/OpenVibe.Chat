-- phase: expand
-- relay_twins: the copies of one platform line that Live's relay and OpenRestream each bring (server/chat/relay-twins.js),
-- in the database, so a restart of Chat or a handover between two of its processes does not show a line, a log row or a
-- welcome twice. Kept minutes, no words: the copies are matched by a hash. An old process never reads it.
CREATE TABLE IF NOT EXISTS relay_twins (
    copy_key   text COLLATE "C" PRIMARY KEY,          -- '<via>|<its idempotency key>'
    match_hash text COLLATE "C" NOT NULL,             -- sha256 of kind, stream, platform, name and words
    via        text COLLATE "C" NOT NULL,             -- who brought it: 'openre' or Live's principal (a service)
    twin_key   text COLLATE "C",                      -- the copy that came second: '<via>|<its key>'
    message_id bigint,                                -- what the first copy became (a chat line or a log row), null: not kept
    at         bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_relay_twins_match ON relay_twins (match_hash, at);
CREATE INDEX IF NOT EXISTS idx_relay_twins_twin ON relay_twins (twin_key) WHERE twin_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_relay_twins_at ON relay_twins (at);
-- The OpenRestream stream (std_…) each platform line came on, so the platform's deletion finds the line also when the
-- Live stream is no longer live on its slot (server/chat/openre-lines.js deleted).
ALTER TABLE openre_lines ADD COLUMN IF NOT EXISTS openre_stream text COLLATE "C";
ALTER TABLE openre_log_lines ADD COLUMN IF NOT EXISTS openre_stream text COLLATE "C";
CREATE INDEX IF NOT EXISTS idx_openre_lines_openre ON openre_lines (openre_stream, platform);
CREATE INDEX IF NOT EXISTS idx_openre_log_lines_openre ON openre_log_lines (openre_stream, platform);
