-- phase: expand
-- The public chat archive (plan-public-chat-1218 piece 1): the per-person opt-out
-- list the archive layer checks in SQL, keyed by the author's Network subject: one
-- row hides every archived message of that person. The full-text indexes live in
-- 0097/0098, built CONCURRENTLY so they never block chat writes while building.
CREATE TABLE IF NOT EXISTS archive_opt_outs (
    subject_id text COLLATE "C" PRIMARY KEY,
    opted_out_at text COLLATE "C" DEFAULT ov_now()
);
