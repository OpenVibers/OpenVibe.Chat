-- phase: expand
-- One thread id across services (plan-connected-content-1219): a text or forum channel's room
-- carries its common.thread-reference@1 id, minted at creation by server/rooms/servers.js.
-- Existing channels keep NULL until a later backfill names them; voice/stage channels never do.
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS thread_id text COLLATE "C";
CREATE UNIQUE INDEX IF NOT EXISTS idx_rooms_thread_id ON rooms (thread_id) WHERE thread_id IS NOT NULL;
