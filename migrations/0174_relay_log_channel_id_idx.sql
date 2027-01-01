-- phase: expand
-- no-transaction
-- Each batch of a channel's forgetting (server/ai/forget-room.js) reads the channel's next relay log lines by id.
-- CONCURRENTLY: reads and writes of the log go on while it builds.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_relay_log_channel_id ON relay_log (platform, external_channel, id);
