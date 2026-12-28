-- phase: expand
-- "Switch the log off for this name" (/logs/mine, server/archive/mine.js): a proven relayed name keeps its new lines out
-- of the public log. One row per time it was off: from off_at until on_at (NULL while it is still off). Every archive read
-- (server/archive/archive.js) leaves out a line of that name in that place said or logged inside one of its rows, so a
-- line said while the log was off stays out after the log is switched back on. Names with no row log as before.
CREATE TABLE IF NOT EXISTS archive_name_offs (
    id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    claim_id  bigint NOT NULL,                  -- relay_name_claims.id of the proven name that switched it
    platform  text COLLATE "C" NOT NULL,        -- rs | kick | twitch (the archive's platform words)
    name_key  text COLLATE "C" NOT NULL,        -- relay_name_claims.name_key, relay_log.username_key
    off_at    text COLLATE "C" NOT NULL,        -- ISO instant
    on_at     text COLLATE "C"                  -- ISO instant; NULL while the log is off
);
CREATE INDEX IF NOT EXISTS idx_archive_name_offs_name ON archive_name_offs (platform, name_key);
-- One open row per name: a second press (or a retried POST) of "off" adds nothing.
CREATE UNIQUE INDEX IF NOT EXISTS idx_archive_name_offs_open ON archive_name_offs (platform, name_key) WHERE on_at IS NULL;
-- The sender's raw name as the platform gave it, folded like relay_name_claims.name_key (claims.nameKeyOf). username_key
-- drops any leading "[Word] " (a Live label), so the RobotStreamer name "[VIP] LoudFan" and the name "LoudFan" share it;
-- the switch compares this instead, so each proven name keeps only its own new lines out. NULL on rows logged before.
ALTER TABLE relay_log ADD COLUMN IF NOT EXISTS sender_key text COLLATE "C";
