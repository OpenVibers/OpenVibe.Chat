-- phase: expand
-- A declined archive removal request may be asked again with a reason no moderator has declined for that message yet
-- (someone else's "it is mine" was declined, but the line has your address in it). The rules, as indexes:
--   one open request per message at a time, and each reason at most once per message (so at most four rows, and a
--   declined reason is never asked again). A removed message has no form, and request() refuses a new row for it.
-- idx_archive_removal_ref (one row per message, ever) stays for now: the release before this one inserts with
-- ON CONFLICT (ref), which needs that exact index. A later contract migration drops it once this has run for the N-1
-- window; until then a second reason meets that index and is answered "already reviewed", as before.
-- Every row today is unique on ref, so both indexes build over existing data.
CREATE UNIQUE INDEX IF NOT EXISTS idx_archive_removal_open_ref ON archive_removal_requests (ref) WHERE status = 'open';
CREATE UNIQUE INDEX IF NOT EXISTS idx_archive_removal_ref_reason ON archive_removal_requests (ref, reason);
