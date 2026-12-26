-- phase: expand
-- Live says on every stream and slot row whether it is unlisted (Live #1887: a stream is unlisted when its slot is, or
-- when it was kept unlisted). Chat's copies keep it so the public places (the home's live count and stream chats, the
-- Global go-live cards) leave those streams out. 1 is unlisted; 0 and NULL (every row copied before this column, or
-- from a Live that does not send it yet) are listed.
ALTER TABLE ctx_streams ADD COLUMN IF NOT EXISTS unlisted bigint;
ALTER TABLE ctx_managed_streams ADD COLUMN IF NOT EXISTS unlisted bigint;
