-- phase: expand
-- Broadcast timeline events attach to the broadcast chain: Live's streams.broadcast_id groups resumed
-- stream parts into one broadcast (the first part's stream id). Chat projects it on ctx_streams, and
-- each stream-event row keeps the chain key it was recorded under in its own column, so history,
-- replay and events read every part of one broadcast through an index instead of scanning detail.
-- Numbered after main's 0138 (0133 channel send receipts, 0134-0138 the Global timeline): the migrator refuses a
-- duplicate number and one older than the last applied.
ALTER TABLE ctx_streams ADD COLUMN IF NOT EXISTS broadcast_id bigint;
ALTER TABLE chat_timeline_events ADD COLUMN IF NOT EXISTS broadcast_id bigint;
