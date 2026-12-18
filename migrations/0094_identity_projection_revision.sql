-- phase: expand
-- Network's monotonic revision for the name pair in this Live user projection.
ALTER TABLE ctx_users ADD COLUMN IF NOT EXISTS identity_revision INTEGER
    CHECK (identity_revision IS NULL OR identity_revision > 0);
