-- phase: expand
-- Lines a proven name took out of the public log by itself (/logs/mine, server/archive/mine.js). One row per line, in the
-- batch of the press that took it out, so the owner can put that batch back for a day. The line itself carries
-- archive_removed_at (migration 0102), the stamp every archive read filters; removed_at is that same stamp, so a put back
-- only clears the stamp this row set, never a moderator's.
CREATE TABLE IF NOT EXISTS archive_self_removals (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    claim_id   bigint NOT NULL,                  -- relay_name_claims.id of the proven name
    batch      text COLLATE "C" NOT NULL,        -- one press of "take out"
    ref        text COLLATE "C" NOT NULL,        -- c<id> or l<id>
    removed_at text COLLATE "C" NOT NULL,        -- the archive_removed_at it wrote
    undone_at  text COLLATE "C"
);
CREATE INDEX IF NOT EXISTS idx_archive_self_removals_claim ON archive_self_removals (claim_id, batch);
