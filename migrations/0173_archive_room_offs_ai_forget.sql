-- phase: expand
-- A channel taken out of the public log leaves what the AI already learned from it (server/ai/forget-room.js): a worker
-- goes through the channel's relay log lines a batch per transaction, off the request. ai_after is the last relay_log.id
-- it has done, so it goes on where it stopped after a restart; ai_done_at is set once every line was done. An old process
-- never reads these columns.
ALTER TABLE archive_room_offs ADD COLUMN IF NOT EXISTS ai_after bigint NOT NULL DEFAULT 0;
ALTER TABLE archive_room_offs ADD COLUMN IF NOT EXISTS ai_done_at text COLLATE "C";
