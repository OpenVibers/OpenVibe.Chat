-- phase: expand
-- no-transaction
-- The broadcast chain read (server/db/database.js getStreamEventsByBroadcast): stamped stream-event
-- rows by chain key in time order. Partial, so the many unstamped timeline rows add nothing. Built
-- CONCURRENTLY in its own no-transaction migration (one statement) so it never blocks event writes.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chat_tl_broadcast ON chat_timeline_events (broadcast_id, ts, id) WHERE broadcast_id IS NOT NULL;
