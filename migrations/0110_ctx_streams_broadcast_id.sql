-- phase: expand
-- Broadcast timeline events attach to the broadcast chain: Live's streams.broadcast_id groups resumed
-- stream parts into one broadcast. Chat projects it so recording a stream-event can stamp the chain key
-- and history/replay/events can request every part of the same broadcast.
ALTER TABLE ctx_streams ADD COLUMN IF NOT EXISTS broadcast_id bigint;
