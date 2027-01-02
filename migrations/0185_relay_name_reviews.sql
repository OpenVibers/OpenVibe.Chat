-- phase: expand
-- A second proof is evidence for staff only. Never consumed as a name claim.
CREATE TABLE IF NOT EXISTS relay_name_reviews (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    subject_id text COLLATE "C" NOT NULL,
    platform text COLLATE "C" NOT NULL,
    name_key text COLLATE "C" NOT NULL,
    code_hash text COLLATE "C" NOT NULL,
    created_at text COLLATE "C" NOT NULL,
    expires_at text COLLATE "C" NOT NULL,
    proven_at text COLLATE "C",
    closed_at text COLLATE "C"
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_relay_name_reviews_open
    ON relay_name_reviews (subject_id, platform, name_key) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_relay_name_reviews_queue
    ON relay_name_reviews (proven_at, id) WHERE proven_at IS NOT NULL AND closed_at IS NULL;
