-- phase: expand
-- A proven relay name turned Off leaves the Global and channel summaries (server/ai/relay-notes.js forgetShared): the claim's
-- notes_since when that was done ('' for none). On a claim whose notes are off, NULL or a value other than its notes_since now
-- means that Off was never taken out of them (saved before this column, or by a release without it): the boot catch-up
-- (relay-notes.catchUp) does it once.
ALTER TABLE relay_name_claims ADD COLUMN IF NOT EXISTS shared_forgotten_since text COLLATE "C";
