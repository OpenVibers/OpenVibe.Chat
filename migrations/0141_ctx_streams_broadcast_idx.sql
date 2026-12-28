-- phase: expand
-- no-transaction
-- The parts of one broadcast in Chat's stream projection (ctx_streams.broadcast_id), read by the chain
-- query to find a part's events stored before its stamp. Built CONCURRENTLY in its own no-transaction
-- migration (one statement) so the 10-second stream sync is never blocked.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ctx_streams_broadcast ON ctx_streams (broadcast_id) WHERE broadcast_id IS NOT NULL;
