-- phase: expand
-- Rooms and stream rooms are threads too (plan-connected-content-1219 piece 1): rooms created outside a
-- server mint a shared common.thread-reference@1 id at creation (server/chat/thread-ref.js). Server channels
-- mint theirs in server/rooms/servers.js; their rows are left untouched here.
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS thread_id text COLLATE "C";
UPDATE rooms SET thread_id = 'thr_' || upper(substr(md5('chat-room-a-' || id) || md5('chat-room-b-' || id), 1, 26))
 WHERE thread_id IS NULL AND server_id IS NULL AND kind IN ('community', 'call', 'system', 'party', 'agent_stream');
CREATE UNIQUE INDEX IF NOT EXISTS idx_rooms_thread_id ON rooms (thread_id) WHERE thread_id IS NOT NULL;
